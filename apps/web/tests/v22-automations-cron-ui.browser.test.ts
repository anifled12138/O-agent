import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { getRequestListener } from '@hono/node-server';
import { chromium } from 'playwright-core';
import { describe, expect, it, onTestFinished } from 'vitest';
import { HarnessServerApp } from '../../server/src/app.js';

describe.skipIf(!process.env.HARNESS_BROWSER_UI)('Cron automation settings', () => {
  it.each(['light', 'dark'])('validates schedules and persists both expressions in %s mode', async theme => {
    const dataDir = await mkdtemp(resolve(tmpdir(), 'v22-cron-ui-'));
    onTestFinished(() => rm(dataDir, { recursive: true, force: true }));
    const config = {
      dataDir, runtimeId: 'cron', runtimeName: 'Cron', runtimeKind: 'local' as const,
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
    await page.getByRole('button', { name: '定时', exact: true }).click();
    const section = page.getByRole('region', { name: '定时任务' });
    const button = (name: string) => section.getByRole('button', { name, exact: true });
    await button('新建定时任务').click();
    expect(await page.evaluate(() => document.documentElement.classList.contains('dark'))).toBe(theme === 'dark');

    const cron = section.getByLabel('Cron 表达式');
    const save = button('保存并启用');
    await cron.fill('99 99 * * *');
    await section.getByTestId('cron-error').waitFor();
    expect(await save.isDisabled()).toBe(true);
    expect(server.store.listScheduledJobs()).toEqual([]);

    const weekday = { name: '工作日简报', cronExpression: '0 9 * * MON-FRI', prompt: '整理工作计划', enabled: true };
    const daily = { name: '每日归档', cronExpression: '@daily', prompt: '整理昨日记录', enabled: true };
    async function create(job: typeof weekday, summary: string) {
      expect(await cron.inputValue()).toBe(job.cronExpression);
      expect(await section.getByTestId('cron-preview').innerText()).toBe(`执行周期：${summary}`);
      expect(await section.getByTestId('cron-error').count()).toBe(0);
      expect(await save.isEnabled()).toBe(true);
      expect(await section.textContent()).not.toContain('\u00B7');
      await section.getByLabel('任务名称').fill(job.name);
      await section.getByLabel('触发时发给助手的指令').fill(job.prompt);
      await save.click();
      await section.getByText(job.name, { exact: true }).waitFor();
      await section.getByText(job.cronExpression, { exact: true }).waitFor();
      await section.getByText(summary, { exact: true }).waitFor();
    }

    await button('工作日早 9 点').click();
    await create(weekday, '每周一至周五 09:00 执行');
    await button('已启用').click();
    await button('已暂停').waitFor();
    expect(server.store.listScheduledJobs()).toMatchObject([{ ...weekday, enabled: false }]);
    await button('已暂停').click();
    await button('已启用').waitFor();
    await button('新建定时任务').click();
    await button('每天零点').click();
    await create(daily, '每天 00:00 执行');
    expect(await section.textContent()).not.toContain('\u00B7');

    await page.close();
    await browser.close();
    await server.shutdown();
    server = new HarnessServerApp(config);
    await server.init();
    const jobs = server.store.listScheduledJobs();
    expect(jobs).toHaveLength(2);
    for (const expected of [weekday, daily]) {
      expect(jobs.find(job => job.name === expected.name)).toMatchObject(expected);
    }
  });
});
