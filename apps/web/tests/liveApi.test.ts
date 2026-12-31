import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join, resolve } from 'node:path';
import { getRequestListener } from '@hono/node-server';
import { chromium } from 'playwright-core';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { HarnessServerApp } from '../../server/src/app';
import { approvalSettingsApi } from '../src/services/platformApi';
import { memoryApi } from '../src/services/workbenchApi';

let server: HarnessServerApp;
let dir: string;
const web = resolve('apps/web');
const authToken = 'web-integration-test';

async function start() {
  server = new HarnessServerApp({
    dataDir: dir, webDistDir: join(web, 'dist'), authToken, masterSecret: 'test',
    runtimeId: 'web-test', runtimeName: 'Test', runtimeKind: 'local',
  });
  await server.init();
}

beforeEach(async () => {
  dir = await mkdtemp(join(web, '.tmp-live-'));
  await start();
});

afterEach(async () => {
  vi.unstubAllGlobals();
  await server.shutdown();
  if (dir.startsWith(join(web, '.tmp-live-'))) await rm(dir, { recursive: true, maxRetries: 3 });
});

it('reads the settings back through both clients after a server restart', async () => {
  vi.stubGlobal('localStorage', { getItem: () => authToken });
  vi.stubGlobal('fetch', (url: string, init: RequestInit) => server.app.request(url, init));
  await approvalSettingsApi.update({ protectVaultFiles: false });
  await memoryApi.updatePrivacy({ autoLearnPaused: true });
  await server.shutdown();
  await start();
  expect(await approvalSettingsApi.get()).toMatchObject({ source: 'live', data: { protectVaultFiles: false } });
  expect(await memoryApi.getPrivacy()).toMatchObject({ source: 'live', data: { autoLearnPaused: true } });
});

it.runIf(process.env.HARNESS_BROWSER_UI === '1')('recovers a failed health read via the visible retry button', async () => {
  const listener = createServer(getRequestListener(server.app.fetch));
  const browser = await chromium.launch({ executablePath: process.env.HARNESS_BROWSER_PATH, chromiumSandbox: true });
  try {
    listener.listen(0, '127.0.0.1');
    await once(listener, 'listening');
    const address = listener.address();
    if (!address || typeof address === 'string') throw new Error('Missing HTTP listener');
    const page = await browser.newPage();
    const errors: string[] = [];
    page.on('pageerror', err => errors.push(err.message));
    page.setDefaultTimeout(6000);
    await page.addInitScript(() => localStorage.setItem('o_agent_onboarding_seen_v2', '1'));
    await page.goto('http://127.0.0.1:' + address.port);
    await page.getByPlaceholder('输入访问口令 (Token)').fill(authToken);
    await page.getByRole('button', { name: '解锁进入' }).click();
    await page.locator('[data-oa-region="sidebar"]').getByRole('button', { name: '设置', exact: true }).click();
    await page.route('**/api/v2/eval/health', route =>
      route.fulfill({ status: 503, json: { error: '节点离线' } }), { times: 1 });
    await page.getByRole('button', { name: '评测', exact: true }).click();
    const alert = page.getByRole('alert').filter({ hasText: '节点离线' });
    await alert.getByRole('button', { name: '重试' }).click();
    await page.getByText('SHA-256 审计链', { exact: true }).waitFor();
    expect(await alert.count()).toBe(0);
    expect(errors).toEqual([]);
  } finally {
    await browser.close();
    listener.close();
  }
});
