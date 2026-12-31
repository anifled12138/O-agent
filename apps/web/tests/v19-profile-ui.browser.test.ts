import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { getRequestListener } from '@hono/node-server';
import { chromium } from 'playwright-core';
import { describe, expect, it, onTestFinished } from 'vitest';
import { HarnessServerApp } from '../../server/src/app.js';
import type { DeclarativeOAgentProfile } from '../../server/src/profile.js';

describe.skipIf(!process.env.HARNESS_BROWSER_UI)('Portable profiles in Backup & Migration', () => {
  it.each(['light', 'dark'])('shows every skipped entry and persists valid entries in %s mode', async theme => {
    const dataDir = await mkdtemp(resolve(tmpdir(), 'v19-profile-ui-'));
    onTestFinished(() => rm(dataDir, { recursive: true, force: true }));
    const config = {
      dataDir, runtimeId: 'profile', runtimeName: 'Profile', runtimeKind: 'local' as const,
      masterSecret: 'test', webDistDir: resolve('apps/web/dist'),
    };
    let server = new HarnessServerApp(config);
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
    await page.goto('/');
    await page.locator('[data-oa-region="sidebar"]').getByRole('button', { name: '设置', exact: true }).click();
    await page.getByRole('button', { name: '备份', exact: true }).click();
    const card = page.getByRole('region', { name: '可移植配置包 (Profile)' });
    await card.waitFor();
    expect(await page.evaluate(() => document.documentElement.classList.contains('dark'))).toBe(theme === 'dark');

    const note = { title: 'Deploy Checklist', tags: ['deployment'], content: 'Check logs', enabled: true };
    const job = { name: 'Daily review', cronExpression: '@daily', prompt: 'Review logs', enabled: true };
    const profile: DeclarativeOAgentProfile = {
      profileVersion: 2, exportedAt: new Date().toISOString(), sourceRuntimeName: 'Source',
      plugins: { enabledMap: {} }, mcpServers: [], customTools: [],
      notes: [note, { ...note, content: 'Duplicate' }],
      automations: [job, { ...job, name: 'Invalid schedule', cronExpression: 'invalid' }],
    };
    const path = resolve(dataDir, 'profile.json');
    const input = card.getByTestId('profile-import-input');
    await writeFile(path, '{');
    await input.setInputFiles(path);
    await page.getByText('导入失败，文件不是有效的 JSON', { exact: true }).waitFor();
    expect(await input.inputValue()).toBe('');

    await writeFile(path, JSON.stringify(profile));
    const chooser = page.waitForEvent('filechooser');
    await card.getByRole('button', { name: '导入配置 JSON' }).click();
    const picker = (await chooser).element();
    expect(await picker.getAttribute('data-testid')).toBe('profile-import-input');
    await picker.setInputFiles(path);
    await card.getByText('已导入：笔记 1 / 定时任务 1 / 工具 0 / 插件 0', { exact: true }).waitFor();
    expect(await input.inputValue()).toBe('');
    expect(await card.locator('summary').innerText()).toBe('已跳过 2 项');
    expect(await card.locator('li:visible').allInnerTexts()).toEqual([
      'note / Deploy Checklist：Duplicate note title.',
      'automation / Invalid schedule：Invalid cron expression.',
    ]);
    expect(await card.textContent()).not.toContain(String.fromCodePoint(183));

    const download = page.waitForEvent('download');
    await card.getByRole('button', { name: '导出配置 JSON' }).click();
    const file = await download;
    expect(file.suggestedFilename()).toBe('o-agent-profile-v2.json');
    const json = await readFile(await file.path(), 'utf8');
    expect(JSON.parse(json)).toMatchObject({ profileVersion: 2, notes: [note], automations: [job] });
    expect(json).toBe(JSON.stringify(JSON.parse(json), null, 2));

    await page.close();
    await server.shutdown();
    server = new HarnessServerApp(config);
    await server.init();
    expect(server.store.listNotes()).toMatchObject([note]);
    expect(server.store.listScheduledJobs()).toMatchObject([job]);
  });
});
