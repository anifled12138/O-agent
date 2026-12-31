import { once } from 'node:events';
import { createServer } from 'node:http';
import { resolve } from 'node:path';
import { getRequestListener } from '@hono/node-server';
import { chromium } from 'playwright-core';
import { expect, it } from 'vitest';
import { HarnessServerApp } from '../../server/src/app.js';

it.runIf(process.env.HARNESS_BROWSER_UI === '1')('shows task suggestions only with zero saved sessions', async () => {
  const server = new HarnessServerApp({
    dataDir: ':memory:', runtimeId: 'welcome', runtimeName: 'Welcome', runtimeKind: 'local',
    masterSecret: 'test', webDistDir: resolve('apps/web/dist'),
  });
  await server.init();
  const listener = createServer(getRequestListener(server.app.fetch));
  listener.listen(0, '127.0.0.1');
  await once(listener, 'listening');
  const browser = await chromium.launch({ executablePath: process.env.HARNESS_BROWSER_PATH, chromiumSandbox: true });
  try {
    const addr = listener.address();
    if (!addr || typeof addr === 'string') throw Error('Missing port');
    const host = 'http://127.0.0.1:' + addr.port;
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    const create = (path: string, data: object) => page.request.post(host + '/api/v2/' + path, { data });
    await create('providers', {
      id: 'demo', kind: 'openai', name: 'demo', baseUrl: host + '/v1', apiKey: 'fake', model: 'demo',
      models: [{ id: 'demo', enabled: true }],
    });
    const heading = page.getByRole('heading', { name: '开始新任务' });
    const suggestions = page.getByText(/^(梳理架构|开发自测|自举工具)$/);
    await page.goto(host);
    await heading.waitFor();
    expect(await suggestions.count()).toBe(3);
    const { session } = await (await create('sessions', { title: 'Existing conversation' })).json();
    server.store.saveMessage({
      id: 'long-answer', sessionId: session.id, role: 'assistant', toolCalls: [],
      content: 'Long enough to scroll.\n\n'.repeat(80), createdAt: new Date().toISOString(),
    });
    await page.reload();
    await page.getByText('Existing conversation', { exact: true }).first().click();
    const message = page.locator('[data-oa-region="chat-message"]');
    const composer = page.locator('[data-oa-region="composer"]');
    await message.waitFor();
    const sidebar = page.locator('[data-oa-region="sidebar"]');
    const topbar = page.locator('[data-oa-region="topbar"]');
    const fontSize = (el: Element) => getComputedStyle(el).fontSize;
    expect(await sidebar.getByText('会话', { exact: true }).evaluate(fontSize)).toBe(
      await sidebar.getByText(session.title, { exact: true }).evaluate(fontSize),
    );
    expect(await topbar.evaluate(el => getComputedStyle(el).borderBottomWidth)).toBe('0px');
    if (process.env.HARNESS_WALLPAPER_CSS) await page.addStyleTag({ path: process.env.HARNESS_WALLPAPER_CSS });
    await page.addStyleTag({ content: '* { transition: none !important }' });
    for (const theme of ['light', 'dark']) {
      await page.evaluate(mode => {
        document.documentElement.classList.toggle('dark', mode === 'dark');
        document.documentElement.classList.add('oa-wp2-on');
      }, theme);
      const background = (el: Element) => getComputedStyle(el).backgroundColor;
      expect(await sidebar.evaluate(background)).toBe(await topbar.evaluate(background));
      const colors = await page.locator([
        '[aria-label="搜索"] svg', '[aria-label="切换侧边栏"] svg', '[title="快速上手引导"] svg',
        '[title="切换浅色或深色主题"] svg', '[aria-label="更多操作"] svg',
      ].join(',')).evaluateAll(icons => icons.map(icon => getComputedStyle(icon).color));
      expect(colors).toHaveLength(5);
      expect(new Set(colors).size).toBe(1);
    }
    for (const width of [1440, 960, 420]) {
      await page.setViewportSize({ width, height: 800 });
      await message.evaluate(async el => {
        el.scrollIntoView({ block: 'end' });
        const scroller = el.closest('.overflow-y-auto')!;
        scroller.scrollTop = scroller.scrollHeight;
        await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      });
      const history = (await message.boundingBox())!;
      const input = (await composer.boundingBox())!;
      expect(input.x).toBeCloseTo(history.x);
      expect(input.width).toBeCloseTo(history.width);
      expect(input.y - history.y - history.height).toBeCloseTo(8, 0);
      expect(800 - input.y - input.height).toBeCloseTo(5);
    }
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.getByRole('button', { name: '新任务', exact: true }).click();
    await message.waitFor({ state: 'detached' });
    expect(await heading.count()).toBe(0);
    expect(await suggestions.count()).toBe(0);
    expect(await page.getByText(/引用文件.*快捷指令/).count()).toBe(0);
    await page.locator('textarea:visible').first().fill('draft');
    await page.getByLabel('删除会话 Existing conversation').click();
    await heading.waitFor();
    expect(await suggestions.count()).toBe(3);
  } finally {
    await browser.close();
    listener.close();
    await server.shutdown();
  }
}, 45000);
