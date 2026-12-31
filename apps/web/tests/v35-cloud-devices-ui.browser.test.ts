import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { getRequestListener } from '@hono/node-server';
import { chromium } from 'playwright-core';
import { describe, expect, it, onTestFinished } from 'vitest';
import { HarnessServerApp } from '../../server/src/app.js';

describe.skipIf(process.env.HARNESS_BROWSER_UI !== '1')('Cloud devices', () => {
  it.each(['light', 'dark'])('shows import warnings and audit chain validity in %s mode', async theme => {
    const dataDir = await mkdtemp(resolve(tmpdir(), 'v35-cloud-devices-'));
    onTestFinished(() => rm(dataDir, { recursive: true, force: true }));
    const server = new HarnessServerApp({
      dataDir, runtimeId: 'devices', runtimeName: 'Devices', runtimeKind: 'local',
      masterSecret: 'test', webDistDir: resolve('apps/web/dist'),
    });
    onTestFinished(() => server.shutdown());
    await server.init();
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
    await page.addInitScript(mode => {
      localStorage.setItem('o_agent_onboarding_seen_v2', '1');
      localStorage.setItem('o_agent_theme', mode);
    }, theme);
    let valid = false;
    await page.route('**/api/v2/events?limit=1', route => route.fulfill({ json: {
      chain: { totalEvents: 5, valid },
      stats: { totalTokens: 0, totalCachedPromptTokens: 0, cacheHitRate: 0, totalEvents: 5 },
    } }));
    await page.route('**/api/v2/profile/import', route => route.fulfill({ json: {
      appliedPlugins: 1, importedTools: 0, importedNotes: 0, importedAutomations: 0,
      warnings: ['tool_x skipped'],
    } }));
    await page.goto('/');
    await page.locator('[data-oa-region="sidebar"]').getByRole('button', { name: '设置', exact: true }).click();
    const devices = page.getByRole('button', { name: '设备', exact: true });
    await devices.click();
    expect(await page.evaluate(() => document.documentElement.classList.contains('dark'))).toBe(theme === 'dark');
    const status = page.getByTestId('audit-chain-status');
    await status.waitFor();
    expect(await status.innerText()).toBe('异常');
    expect(await status.getAttribute('class')).toContain('text-rose-600 dark:text-rose-400');
    expect(await status.getAttribute('class')).not.toContain('emerald');
    expect(await status.locator('svg.lucide-circle-alert').isVisible()).toBe(true);

    const input = page.getByLabel('导入 Profile', { exact: true });
    const file = { name: 'profile.json', mimeType: 'application/json', buffer: Buffer.from('{"profileVersion":2}') };
    await input.setInputFiles(file);
    const panel = page.getByTestId('cloud-profile-import-warnings');
    await panel.waitFor();
    expect(await panel.locator('li:visible').allInnerTexts()).toEqual(['tool_x skipped']);
    expect(await panel.getAttribute('class')).toContain('bg-amber-50');
    await page.getByText(/已导入 Profile.*有 1 条警告/).waitFor();
    await panel.getByRole('button', { name: '关闭' }).click();
    await panel.waitFor({ state: 'detached' });

    // Exercise the server's structured warnings as well as the string response.
    await page.unroute('**/api/v2/profile/import');
    const notes = ['First', 'Second'].map(title => ({ title, content: 'Test', tags: [], enabled: true }));
    await input.setInputFiles({
      ...file, buffer: Buffer.from(JSON.stringify({ profileVersion: 2, notes: [...notes, ...notes] })),
    });
    await panel.waitFor();
    expect(await panel.locator('li:visible').allInnerTexts()).toEqual([
      'note / First：Duplicate note title.',
      'note / Second：Duplicate note title.',
    ]);
    expect(server.store.listNotes().map(note => note.title).sort()).toEqual(['First', 'Second']);

    valid = true;
    await page.getByRole('button', { name: '备份', exact: true }).click();
    await devices.click();
    await status.waitFor();
    expect(await status.innerText()).toBe('校验通过');
    expect(await status.getAttribute('class')).toContain('text-emerald-600 dark:text-emerald-400');
    expect(await status.locator('svg.lucide-shield-check').isVisible()).toBe(true);
  });
});
