import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { getRequestListener } from '@hono/node-server';
import { chromium } from 'playwright-core';
import { describe, expect, it, onTestFinished } from 'vitest';
import { HarnessServerApp } from '../../server/src/app.js';

describe.skipIf(!process.env.HARNESS_BROWSER_UI)('RuntimeOps diagnostics', () => {
  it('shows live WAL size and promise counts across reloads in both themes', async () => {
    const dataDir = await mkdtemp(resolve(tmpdir(), 'v13-diagnostics-'));
    onTestFinished(() => rm(dataDir, { recursive: true, force: true }));
    const server = new HarnessServerApp({
      dataDir, runtimeId: 'doctor', runtimeName: 'Doctor', runtimeKind: 'local',
      masterSecret: 'test', webDistDir: resolve('apps/web/dist'),
    });
    await server.init();
    onTestFinished(() => server.shutdown());
    const db = server.store.getRawDb();
    expect(db.prepare('PRAGMA journal_mode').get()?.journal_mode).toBe('wal');
    const insert = db.prepare(`INSERT INTO goal_promises
      (id, session_id, goal_summary, check_kind, check_target, status, created_at, updated_at)
      VALUES (?, 'test', 'Check file', 'file_exists', 'README.md', ?, ?, ?)`);
    const now = new Date().toISOString();
    for (const [id, status] of ['active', 'healthy', 'healthy', 'degraded', 'degraded', 'degraded', 'cancelled'].entries()) {
      insert.run(String(id), status, now, now);
    }

    const listener = createServer(getRequestListener(request => server.app.fetch(request)));
    listener.listen(0, '127.0.0.1');
    await once(listener, 'listening');
    onTestFinished(() => new Promise<void>((resolve, reject) =>
      listener.close(error => error ? reject(error) : resolve())));
    const addr = listener.address();
    if (!addr || typeof addr === 'string') throw Error('Missing port');
    const browser = await chromium.launch({ executablePath: process.env.HARNESS_BROWSER_PATH, chromiumSandbox: true });
    onTestFinished(() => browser.close());
    const page = await browser.newPage({ baseURL: 'http://127.0.0.1:' + addr.port });
    const card = page.getByRole('region', { name: 'V5 运行态诊断' });
    async function check(dark: boolean) {
      await page.locator('[data-oa-region="sidebar"]').getByRole('button', { name: '设置', exact: true }).click();
      const response = page.waitForResponse(r => r.url().endsWith('/api/v2/ops/v5-diagnostics'));
      await page.getByRole('button', { name: '监控', exact: true }).click();
      const { storage } = await (await response).json();
      expect(storage.walActive).toBe(true);
      expect(storage.estimatedBytes).toBeGreaterThan(0);
      const size = await page.evaluate((bytes: number) => bytes.toLocaleString(), storage.estimatedBytes);
      await card.waitFor();
      expect(await page.evaluate(() => document.documentElement.classList.contains('dark'))).toBe(dark);
      const value = (label: string) => card.locator('dl > div').filter({ hasText: label }).locator('dd').innerText();
      expect(await value('数据库与日志模式')).toBe('WAL / ' + size + ' 字节');
      expect(await value('持续承诺')).toBe('活跃 1 / 健康 2 / 降级 3');
      expect(await card.textContent()).not.toContain(String.fromCodePoint(183));
    }

    await page.addInitScript(() => localStorage.setItem('o_agent_onboarding_seen_v2', '1'));
    await page.goto('/');
    await check(false);
    await page.reload();
    await check(false);
    await page.evaluate(() => localStorage.setItem('o_agent_theme', 'dark'));
    await page.reload();
    await check(true);
    await page.reload();
    await check(true);
  });
});
