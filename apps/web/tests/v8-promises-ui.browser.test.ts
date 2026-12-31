import { once } from 'node:events';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { getRequestListener } from '@hono/node-server';
import { chromium } from 'playwright-core';
import { expect, it, onTestFinished } from 'vitest';
import { HarnessServerApp } from '../../server/src/app.js';

it.runIf(process.env.HARNESS_BROWSER_UI === '1')('verifies promise cancellation across a restart and reload', async () => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'promises-ui-')));
  const createApp = () => new HarnessServerApp({
    dataDir: join(root, 'data'), runtimeId: 'local', runtimeName: 'Promises', runtimeKind: 'local',
    masterSecret: 'test', webDistDir: resolve('apps/web/dist'),
  });
  let server = createApp();
  await server.init();
  const listener = createServer(getRequestListener(request => server.app.fetch(request)));
  onTestFinished(async () => {
    await new Promise<void>((resolve, reject) => listener.close(error => error ? reject(error) : resolve()));
    await server.shutdown();
    rmSync(root, { recursive: true, force: true });
  });
  listener.listen(0, '127.0.0.1');
  await once(listener, 'listening');
  const addr = listener.address();
  if (!addr || typeof addr === 'string') throw Error('Missing port');
  const browser = await chromium.launch({ executablePath: process.env.HARNESS_BROWSER_PATH, chromiumSandbox: true });
  onTestFinished(() => browser.close());
  const baseURL = 'http://127.0.0.1:' + addr.port;
  const page = await browser.newPage({ baseURL, viewport: { width: 1440, height: 1000 } });
  await page.request.post('/api/v2/providers', { failOnStatusCode: true, data: {
    id: 'demo', kind: 'openai', name: 'demo', baseUrl: baseURL + '/v1', apiKey: 'fake',
    model: 'demo', models: [{ id: 'demo', enabled: true }],
  } });
  const { session } = await (await page.request.post('/api/v2/sessions', {
    failOnStatusCode: true, data: { title: 'Promises', workspaceDir: join(root, 'workspace') },
  })).json();
  writeFileSync(join(session.workspaceDir, 'notes.md'), 'notes');
  const seed = (goalSummary: string, checkTarget: string, status: 'healthy' | 'degraded', result: string) => {
    const row = server.store.ops.registerPromise({
      sessionId: session.id, goalSummary, checkKind: 'file_exists', checkTarget, expectedValue: null, undoHint: null,
    });
    const checked = server.store.ops.recordPromiseCheck(row, status, result, 'test');
    if (!checked) throw Error('Missing promise check');
    return checked;
  };
  const healthy = seed('保留项目笔记', 'notes.md', 'healthy', 'notes.md: regular file exists');
  const diagnostic = 'report.md: ENOENT';
  const degraded = seed('保留日报', 'report.md', 'degraded', diagnostic);

  const openPanel = async () => {
    await page.locator('[data-oa-region="sidebar"]').getByRole('button', { name: '设置', exact: true }).click();
    await page.getByRole('button', { name: '定时', exact: true }).click();
  };
  const panel = page.getByRole('region', { name: '持续承诺' });
  const item = (goal: string) => panel.getByRole('listitem').filter({ has: page.getByText(goal, { exact: true }) });
  const notes = item(healthy.goalSummary);
  const report = item(degraded.goalSummary);
  const cancel = report.getByRole('button', { name: '取消承诺', exact: true });
  await page.goto('/');
  await openPanel();
  await notes.getByText('正常', { exact: true }).waitFor();
  await report.getByText('降级', { exact: true }).waitFor();
  await report.getByText(diagnostic, { exact: true }).waitFor();
  expect(await notes.locator('code').innerText()).toBe(healthy.checkTarget);
  expect(await report.locator('code').innerText()).toBe(degraded.checkTarget);
  expect(await report.locator('time').getAttribute('datetime')).toBe(degraded.lastCheckedAt);
  expect(await panel.innerText()).not.toContain('\u00b7');

  const path = '/api/v2/ops/promises/' + degraded.id + '/cancel';
  await page.route(path, route => route.fulfill({ status: 409, json: { error: 'Promise readback failed' } }), { times: 1 });
  await cancel.click();
  await panel.getByRole('alert').filter({ hasText: 'Promise readback failed' }).waitFor();
  expect(server.store.ops.getPromise(degraded.id)?.status).toBe('degraded');
  const readback = page.waitForResponse('/api/v2/ops/promises');
  await cancel.click();
  await readback;
  await report.waitFor({ state: 'detached' });
  expect(server.store.ops.getPromise(degraded.id)?.status).toBe('cancelled');

  await server.shutdown();
  server = createApp();
  await server.init();
  await page.reload();
  await openPanel();
  await notes.getByText('正常', { exact: true }).waitFor();
  expect(await report.count()).toBe(0);
  await panel.getByRole('button', { name: '显示已取消' }).click();
  await report.getByText('已取消', { exact: true }).waitFor();
  expect(await cancel.count()).toBe(0);
  expect(server.store.ops.getPromise(degraded.id)?.status).toBe('cancelled');
  expect(server.store.ops.getPromise(healthy.id)?.status).toBe('healthy');
});
