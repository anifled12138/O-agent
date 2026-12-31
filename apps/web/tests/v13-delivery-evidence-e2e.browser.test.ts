import { once } from 'node:events';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInitialBudgetUsage } from '@harness/runtime';
import { getRequestListener } from '@hono/node-server';
import { chromium } from 'playwright-core';
import { describe, expect, it, onTestFinished } from 'vitest';
import { HarnessServerApp } from '../../server/src/app.js';

describe.skipIf(!process.env.HARNESS_BROWSER_UI)('durable delivery evidence', () => {
  it('expands the persisted partial report after reload and a full server restart', async () => {
    const dataDir = realpathSync.native(mkdtempSync(join(tmpdir(), 'v13-browser-')));
    async function start(port: number) {
      const server = new HarnessServerApp({
        dataDir, runtimeId: 'local', runtimeName: 'V13', runtimeKind: 'local',
        masterSecret: 'test', webDistDir: resolve('apps/web/dist'),
      });
      await server.init();
      const listener = createServer(getRequestListener(request => server.app.fetch(request)));
      listener.listen(port, '127.0.0.1');
      await once(listener, 'listening');
      const address = listener.address();
      if (!address || typeof address === 'string') throw new Error('Missing port');
      async function stop() {
        await new Promise<void>((resolve, reject) => {
          listener.close(error => error ? reject(error) : resolve());
          listener.closeAllConnections();
        });
        await server.shutdown();
      }
      return { server, port: address.port, stop };
    }

    let running = await start(0);
    const host = 'http://127.0.0.1:' + running.port;
    const browser = await chromium.launch({ executablePath: process.env.HARNESS_BROWSER_PATH, chromiumSandbox: true });
    onTestFinished(async () => {
      await browser.close();
      await running.stop();
      rmSync(dataDir, { recursive: true, force: true });
    });
    const page = await browser.newPage({ baseURL: host, viewport: { width: 1440, height: 1000 } });
    const post = async (route: string, data: object) =>
      (await page.request.post(route, { data, failOnStatusCode: true })).json();
    await post('/api/v2/providers', {
      id: 'demo', kind: 'openai', name: 'demo', baseUrl: host + '/v1', apiKey: 'fake',
      model: 'demo', models: [{ id: 'demo', enabled: true }],
    });
    const { session } = await post('/api/v2/sessions', { title: 'Delivery review' });
    const { id: sessionId, workspaceDir, createdAt } = session;
    const { store } = running.server;
    const userPrompt = 'Edit the source';
    const reply = 'Updated the entry point';
    store.saveMessage({ id: 'prompt', sessionId, role: 'user', content: userPrompt, toolCalls: [], createdAt });
    store.saveMessage({ id: 'reply', sessionId, role: 'assistant', content: reply, toolCalls: [], createdAt });
    store.runtime.saveRun({
      id: 'run', sessionId, status: 'completed', finalMessageId: 'reply', userPrompt,
      ownerRuntimeId: 'local', ownerPid: process.pid, workspaceDir, createdAt, updatedAt: createdAt,
      budget: {}, usage: createInitialBudgetUsage(),
    });
    store.runtime.saveVerification({
      id: 'review', runId: 'run', sessionId, attempt: 1, status: 'unverifiable',
      checks: [], summary: 'Typecheck pending', createdAt,
      deliveryEvidence: {
        honestStatus: 'partially_verified',
        verifiedAssertions: [{ kind: 'file_exists', target: 'src/main.ts', ok: true }],
        unverifiedFiles: ['src/main.ts'], failedAssertions: [],
        suggestedVerificationCommands: [{
          kind: 'typecheck', command: 'npm run typecheck', sourceFile: 'package.json',
          reason: 'TypeScript source changed', safeReadOnly: true,
        }],
      },
    });

    async function openSessionAndCheckEvidence() {
      await page.locator('[data-oa-region="sidebar"]').getByText(session.title, { exact: true }).click();
      const card = page.locator('[data-oa-region="chat-message"][data-role="assistant"]')
        .filter({ has: page.getByText(reply, { exact: true }) });
      const pill = card.getByRole('button', { name: '部分验证', exact: true });
      const file = card.getByText('src/main.ts', { exact: true });
      const command = card.locator('code').filter({ hasText: /^npm run typecheck$/ });
      expect(await pill.getAttribute('aria-expanded')).toBe('false');
      expect(await file.isVisible()).toBe(false);
      await pill.click();
      expect(await pill.getAttribute('aria-expanded')).toBe('true');
      await file.waitFor();
      await command.waitFor();
    }

    await page.goto('/');
    await openSessionAndCheckEvidence();
    await page.reload();
    await openSessionAndCheckEvidence();
    await running.stop();
    running = await start(running.port);
    await page.reload();
    await openSessionAndCheckEvidence();
  });
});
