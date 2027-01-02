import { once } from 'node:events';
import { createServer } from 'node:http';
import { resolve } from 'node:path';
import type { DeliveryEvidence } from '@harness/runtime';
import { getRequestListener } from '@hono/node-server';
import { chromium } from 'playwright-core';
import { expect, it, onTestFinished } from 'vitest';
import { HarnessServerApp } from '../../server/src/app.js';

const partial: DeliveryEvidence = {
  honestStatus: 'partially_verified',
  verifiedAssertions: [{ kind: 'file_exists', target: 'src/main.ts', ok: true }],
  unverifiedFiles: ['src/main.ts'],
  failedAssertions: [],
  suggestedVerificationCommands: [{
    kind: 'typecheck', command: 'npm run typecheck', sourceFile: 'package.json',
    reason: 'TypeScript source changed', safeReadOnly: true,
  }],
};
const verified: DeliveryEvidence = {
  honestStatus: 'verified',
  verifiedAssertions: [{ kind: 'command_passed', target: 'npm test', ok: true }],
  unverifiedFiles: [], failedAssertions: [],
};
const failed: DeliveryEvidence = {
  honestStatus: 'failed', verifiedAssertions: [], unverifiedFiles: [],
  failedAssertions: [{ kind: 'json_valid', target: 'config.json', detail: 'Unexpected end of JSON input' }],
};

it.runIf(process.env.HARNESS_BROWSER_UI === '1')('discloses delivery evidence only on supported assistant messages in both themes', async () => {
  const server = new HarnessServerApp({
    dataDir: ':memory:', runtimeId: 'v12', runtimeName: 'V12', runtimeKind: 'local',
    masterSecret: 'test', webDistDir: resolve('apps/web/dist'),
  });
  await server.init();
  const listener = createServer(getRequestListener(request => server.app.fetch(request)));
  listener.listen(0, '127.0.0.1');
  await once(listener, 'listening');
  const addr = listener.address();
  if (!addr || typeof addr === 'string') throw Error('Missing port');
  const host = 'http://127.0.0.1:' + addr.port;
  const browser = await chromium.launch({ executablePath: process.env.HARNESS_BROWSER_PATH, chromiumSandbox: true });
  onTestFinished(async () => {
    await browser.close();
    await new Promise<void>((resolve, reject) => listener.close(error => error ? reject(error) : resolve()));
    await server.shutdown();
  });
  const page = await browser.newPage({ baseURL: host, viewport: { width: 1440, height: 1000 } });
  const post = async (route: string, data: object) =>
    (await page.request.post(route, { data, failOnStatusCode: true })).json();
  await post('/api/v2/providers', {
    id: 'demo', kind: 'openai', name: 'demo', baseUrl: host + '/v1', apiKey: 'fake',
    model: 'demo', models: [{ id: 'demo', enabled: true }],
  });
  const { session } = await post('/api/v2/sessions', { title: 'Delivery review' });
  const payloads = new Map<string, object>([
    ['Plain reply', {}],
    ['Invalid report', { verification: { deliveryEvidence: { ...verified, verifiedAssertions: [null] } } }],
    ['Edited source', { verification: { deliveryEvidence: partial } }],
    ['Ran tests', { metadata: { deliveryEvidence: verified } }],
    ['Invalid JSON', { verification: { deliveryEvidence: failed } }],
  ]);
  for (const id of payloads.keys()) {
    server.store.saveMessage({
      id, sessionId: session.id, role: 'assistant', content: id, toolCalls: [], createdAt: new Date().toISOString(),
    });
  }
  // StoredMessage currently drops verification and metadata. Supply only those
  // fields at the session API boundary, leaving the actual history and UI intact.
  await page.route('/api/v2/sessions/' + session.id, async route => {
    const response = await route.fetch();
    const json = await response.json();
    for (const message of json.messages) Object.assign(message, payloads.get(message.id));
    await route.fulfill({ response, json });
  });
  const card = (content: string) => page.locator('[data-oa-region="chat-message"][data-role="assistant"]')
    .filter({ has: page.getByText(content, { exact: true }) });
  const region = '[data-oa-region="delivery-evidence"]';
  await page.goto('/');
  for (const theme of ['light', 'dark']) {
    await page.evaluate(value => localStorage.setItem('o_agent_theme', value), theme);
    if (theme === 'dark') await page.setViewportSize({ width: 960, height: 800 });
    await page.reload();
    await page.locator('[data-oa-region="sidebar"]').getByText(session.title, { exact: true }).click();
    for (const content of ['Plain reply', 'Invalid report']) {
      await card(content).waitFor();
      expect(await card(content).locator(region).count()).toBe(0);
    }
    const success = card('Ran tests').getByRole('button', { name: '已验证', exact: true });
    await success.waitFor();
    expect(await success.getAttribute('aria-expanded')).toBe('false');
    // Verified is an action icon in the same row as Copy. Its neutral surface
    // appears on hover only, unlike the persistent warning pills below.
    const copy = card('Ran tests').getByRole('button', { name: '复制', exact: true });
    const idle = await copy.evaluate(el => getComputedStyle(el).backgroundColor);
    expect(await success.evaluate(el => getComputedStyle(el).backgroundColor)).toBe(idle);
    await success.hover();
    await success.evaluate(el => Promise.all(el.getAnimations().map(a => a.finished)));
    const style = await success.evaluate((el, dark) => {
      const sample = document.createElement('span');
      sample.style.color = dark ? 'var(--color-zinc-100)' : 'var(--color-zinc-800)';
      sample.style.backgroundColor = dark ? 'var(--color-zinc-800)' : 'var(--color-zinc-100)';
      document.body.append(sample);
      const { color, backgroundColor } = getComputedStyle(sample);
      sample.remove();
      const actual = getComputedStyle(el);
      return {
        neutral: actual.color === color && actual.backgroundColor === backgroundColor,
        fits: el.scrollWidth <= el.clientWidth && el.getBoundingClientRect().right <= innerWidth,
      };
    }, theme === 'dark');
    expect(style).toEqual({ neutral: true, fits: true });
    await success.click();
    await card('Ran tests').getByText('命令通过：npm test').waitFor();
    const source = card('Edited source');
    const pill = source.getByRole('button', { name: '部分验证', exact: true });
    const file = source.getByText('src/main.ts', { exact: true });
    const command = source.locator('code').filter({ hasText: /^npm run typecheck$/ });
    expect(await pill.getAttribute('aria-expanded')).toBe('false');
    expect(await file.isVisible()).toBe(false);
    await pill.click();
    expect(await pill.getAttribute('aria-expanded')).toBe('true');
    await file.waitFor();
    await command.waitFor();
    expect(await source.innerText()).toContain('已验证 1 项');
    await card('Invalid JSON').getByRole('button', { name: '验收未通过' }).click();
    await card('Invalid JSON').getByText('config.json：Unexpected end of JSON input').waitFor();
    expect(await page.locator('body').innerText()).not.toContain('\u00b7');
    await pill.click();
    await file.waitFor({ state: 'hidden' });
  }
});
