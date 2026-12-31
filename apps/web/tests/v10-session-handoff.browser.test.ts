import { once } from 'node:events';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { getRequestListener } from '@hono/node-server';
import { BudgetTracker, createInitialTaskState } from '@harness/runtime';
import { chromium } from 'playwright-core';
import { expect, it, onTestFinished } from 'vitest';
import { HarnessServerApp } from '../../server/src/app.js';

it.runIf(process.env.HARNESS_BROWSER_UI === '1')('opens a clean handoff and retains the digest across reload and restart', async () => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'v10-handoff-')));
  async function open() {
    const server = new HarnessServerApp({
      dataDir: join(root, 'data'), runtimeId: 'local', runtimeName: 'V10', runtimeKind: 'local',
      masterSecret: 'test', webDistDir: resolve('apps/web/dist'),
    });
    await server.init();
    return server;
  }
  let server = await open();
  const listener = createServer(getRequestListener(request => server.app.fetch(request)));
  listener.listen(0, '127.0.0.1');
  await once(listener, 'listening');
  const address = listener.address();
  if (!address || typeof address === 'string') throw new Error('Missing port');
  const host = 'http://127.0.0.1:' + address.port;
  const browser = await chromium.launch({ executablePath: process.env.HARNESS_BROWSER_PATH, chromiumSandbox: true });
  onTestFinished(async () => {
    await browser.close();
    await new Promise<void>((resolve, reject) => listener.close(error => error ? reject(error) : resolve()));
    await server.shutdown();
    rmSync(root, { recursive: true, force: true });
  });
  const page = await browser.newPage({ baseURL: host, viewport: { width: 1440, height: 1000 } });
  const post = async (route: string, data: object) =>
    (await page.request.post(route, { data, failOnStatusCode: true })).json();
  await post('/api/v2/providers', {
    id: 'demo', kind: 'openai', name: 'demo', baseUrl: host + '/v1', apiKey: 'fake',
    model: 'demo', models: [{ id: 'demo', enabled: true }],
  });
  const { session } = await post('/api/v2/sessions', { title: 'Release' });
  const { id: sessionId, workspaceDir } = session;
  const goal = 'Review the release';
  const evidence = '.o-artifacts/review output.log';
  const taskState = {
    ...createInitialTaskState(goal), forbidWriteConstraint: '别再改文件', unverifiedModifiedFiles: ['src/new.ts'],
    plan: [{ id: 'verify', title: 'Check results', status: 'in_progress' as const }],
  };
  const createdAt = taskState.updatedAt;
  server.store.saveMessage({ id: 'first', sessionId, role: 'user', content: 'Original transcript', toolCalls: [], createdAt });
  server.store.runtime.saveRun({ id: 'run', sessionId, status: 'completed', taskState, userPrompt: goal,
    ownerRuntimeId: 'local', ownerPid: process.pid, workspaceDir, createdAt, updatedAt: createdAt,
    budget: {}, usage: new BudgetTracker().usage });
  server.store.runtime.saveArtifact({ id: 'proof', runId: 'run', sessionId, kind: 'verification_log',
    name: 'log', relPath: evidence, bytes: 0, digest: 'test', createdAt });

  await page.goto('/');
  const sidebar = page.locator('[data-oa-region="sidebar"]');
  await sidebar.getByText(session.title, { exact: true }).click();
  const button = page.getByRole('button', { name: '无损交接', exact: true });
  const endpoint = '/api/v2/sessions/' + sessionId + '/handoff-fork';
  await page.route(endpoint, route => route.fulfill({ status: 409, json: { error: '交接冲突' } }), { times: 1 });
  await button.click();
  await page.getByText('交接冲突', { exact: true }).waitFor();
  const opened = page.waitForRequest(req => req.method() === 'GET' &&
    req.url() !== host + '/api/v2/sessions/' + sessionId &&
    /^\/api\/v2\/sessions\/[^/]+$/.test(new URL(req.url()).pathname));
  await button.click();
  const forkId = new URL((await opened).url()).pathname.split('/').pop()!;
  const fork = server.store.getSession(forkId)!;
  expect(fork.id).not.toBe(sessionId);
  expect(fork.title).toBe('Release (交接)');
  async function checkFork() {
    await sidebar.getByText(fork.title, { exact: true }).waitFor();
    await page.getByRole('button', { name: /上下文摘要.*展开/ }).click();
    const summary = await page.locator('pre').filter({ hasText: goal }).innerText();
    expect(summary).toBe(fork.compactedSummary);
    for (const fact of ['别再改文件', 'src/new.ts', evidence, 'Check results']) expect(summary).toContain(fact);
    expect(await button.count()).toBe(0);
    expect(await page.getByText('Original transcript').count()).toBe(0);
    expect(server.store.getSession(fork.id)?.compactedSummary).toBe(summary);
    expect(server.store.listMessages(fork.id)).toEqual([]);
  }
  await checkFork();
  await page.reload();
  await checkFork();
  await server.shutdown();
  server = await open();
  await page.reload();
  await checkFork();
});
