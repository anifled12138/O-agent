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
      models: ['demo', 'another', 'third', 'fourth'].map(id => ({ id, enabled: true })),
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
    const tip = page.locator('.oa-icon-tip.is-open');
    const copy = message.getByRole('button', { name: '复制', exact: true });
    const fork = message.getByRole('button', { name: '从此分叉' });
    await copy.hover();
    await tip.waitFor({ timeout: 3000 });
    expect(await tip.textContent()).toBe('复制');
    await fork.hover();
    expect(await tip.count()).toBe(1);
    expect(await tip.textContent()).toBe('从此分叉');
    expect(await fork.getAttribute('title')).toBeNull();
    await page.keyboard.press('Escape');
    expect(await tip.count()).toBe(0);
    await fork.focus();
    await page.keyboard.press('Shift+Tab');
    expect(await tip.textContent({ timeout: 3000 })).toBe('复制');
    await page.keyboard.press('Escape');
    await page.mouse.move(0, 0);
    await page.addStyleTag({ content: '* { transition: none !important }' });
    for (const theme of ['light', 'dark']) {
      await page.evaluate(mode => {
        document.documentElement.classList.toggle('dark', mode === 'dark');
        document.documentElement.classList.add('oa-wp2-on');
      }, theme);
      const background = (el: Element) => getComputedStyle(el).backgroundColor;
      expect(await sidebar.evaluate(background)).toBe(await topbar.evaluate(background));
      const colors = await page.locator([
        '[aria-label="搜索"] svg', '[aria-label="切换侧边栏"] svg', '[aria-label="快速上手引导"] svg',
        '[aria-label="切换浅色或深色主题"] svg', '[aria-label="更多操作"] svg',
      ].join(',')).evaluateAll(icons => icons.map(icon => getComputedStyle(icon).color));
      expect(colors).toHaveLength(5);
      expect(new Set(colors).size).toBe(1);
      const toggle = topbar.getByRole('button', { name: '切换侧边栏' });
      await toggle.hover();
      await tip.waitFor({ timeout: 3000 });
      expect(await tip.textContent()).toBe('切换侧边栏');
      expect((await tip.boundingBox())!.y).toBeGreaterThan((await toggle.boundingBox())!.y);
      await page.keyboard.press('Escape');
      await page.mouse.move(0, 0);
    }
    // The fade belongs to the shared scrollport. Individual cards must stay unmasked.
    const prose = message.locator('.prose-chat');
    await prose.evaluate(async el => {
      const scroller = el.closest('.overflow-y-auto')!;
      scroller.scrollTop = (scroller.scrollHeight - scroller.clientHeight) / 2;
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    });
    const edge = await prose.evaluate(el => {
      const css = getComputedStyle(el);
      return { shadow: css.boxShadow, cardMask: css.maskImage,
        mask: getComputedStyle(el.closest('.oa-chat-scrollport')!).maskImage };
    });
    expect(edge.shadow).toBe('none');
    expect(edge.mask).toContain('linear-gradient');
    expect(edge.cardMask).toBe('none');
    for (const width of [1440, 960, 420]) {
      if (width === 420) await topbar.getByRole('button', { name: '切换侧边栏' }).click();
      await page.setViewportSize({ width, height: 800 });
      await message.evaluate(async el => {
        el.scrollIntoView({ block: 'end' });
        const scroller = el.closest('.overflow-y-auto')!;
        scroller.scrollTop = scroller.scrollHeight;
        await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      });
      expect(await prose.evaluate(el => getComputedStyle(el).maskImage)).toBe('none');
      const history = (await message.boundingBox())!;
      const input = (await composer.boundingBox())!;
      expect(input.x).toBeCloseTo(history.x);
      expect(input.width).toBeCloseTo(history.width);
      expect(input.y - history.y - history.height).toBeCloseTo(8, 0);
      expect(800 - input.y - input.height).toBeCloseTo(5);
      if (width === 420) {
        const edgeButton = page.getByRole('button', { name: '发送消息', exact: true });
        await edgeButton.hover({ timeout: 4000 });
        await tip.waitFor({ timeout: 3000 });
        const bounds = (await tip.boundingBox())!;
        expect(bounds.x).toBeGreaterThanOrEqual(0);
        expect(bounds.x + bounds.width).toBeLessThanOrEqual(width);
        expect(bounds.y + bounds.height).toBeLessThan((await edgeButton.boundingBox())!.y);
        await page.keyboard.press('Escape');
      }
    }
    await page.setViewportSize({ width: 1440, height: 900 });
    await topbar.getByRole('button', { name: '切换侧边栏' }).click();
    const touch = await browser.newPage({ hasTouch: true, viewport: { width: 1024, height: 800 } });
    await touch.goto(host);
    const remove = touch.getByRole('button', { name: '删除会话 Existing conversation' });
    await remove.waitFor({ timeout: 5000 });
    expect(await remove.evaluate(el => getComputedStyle(el).opacity)).toBe('1');
    await touch.getByRole('button', { name: '切换侧边栏' }).tap();
    expect(await touch.locator('.oa-icon-tip.is-open').count()).toBe(0);
    await touch.close();
    // A cancelled answer must not hide the work before a steering message.
    await page.route('**/api/v2/sessions/' + session.id, async route => {
      if (route.request().method() !== 'GET') return route.continue();
      const response = await route.fetch();
      const detail = await response.json();
      const base = { sessionId: session.id, createdAt: new Date().toISOString(), role: 'user', toolCalls: [] };
      await route.fulfill({ response, json: { ...detail, messages: [
        { ...base, id: 'ask', content: '检查壁纸' },
        { ...base, id: 'extra', content: '再检查切换' },
        { ...base, role: 'assistant', id: 'reply', content: '面板已验证\n\n_（已由用户手动停止生成）_',
          steeringCuts: [{ id: 'extra', text: 5, reasoning: 0, tools: 1 }],
          toolCalls: [0, 1].map(i => ({ id: String(i), name: 'read_file', args: {}, status: 'done',
            position: { text: 5, reasoning: 0 } })) },
      ] } });
    });
    await page.reload();
    await page.getByText('已停止生成', { exact: true }).waitFor({ timeout: 6000 });
    const cards = page.locator('[data-message-id]');
    expect(await cards.allTextContents()).toEqual([
      expect.stringContaining('检查壁纸'), expect.stringContaining('面板已验证'),
      expect.stringContaining('再检查切换'), expect.stringContaining('已停止生成'),
    ]);
    expect(await page.getByText('执行过程', { exact: true }).count()).toBe(2);
    await page.route('**/api/v2/sessions/' + session.id, async route => {
      if (route.request().method() !== 'GET') return route.continue();
      const response = await route.fetch();
      const detail = await response.json();
      const base = { sessionId: session.id, createdAt: new Date().toISOString(), role: 'user', toolCalls: [] };
      const error = { ...base, role: 'assistant', runStatus: 'interrupted', content: '任务已中断：HTTP 429 ProviderHttpError' };
      await route.fulfill({ response, json: { ...detail, session: { ...detail.session, status: 'interrupted' },
        lastPauseReason: 'HTTP 429 ProviderHttpError', messages: [
          { ...base, id: 'original', content: '继续' }, { ...error, id: 'err1' },
          { ...base, id: 'old', content: '请基于已有执行轨迹、工作区现状和检查点，从中断处继续完成剩余任务。' },
          { ...error, id: 'err2' },
        ] } });
    });
    await page.reload();
    const notice = page.getByRole('alert').filter({ hasText: '429' });
    await notice.waitFor({ timeout: 6000 });
    expect(await cards.count()).toBe(1);
    expect(await cards.first().innerText()).toContain('继续');
    expect(await page.getByText(/ProviderHttpError|请基于已有执行轨迹/).count()).toBe(0);
    const alertBox = (await notice.boundingBox())!;
    expect(alertBox.y + alertBox.height).toBeLessThanOrEqual((await composer.boundingBox())!.y);
    const close = notice.getByLabel('关闭提示');
    const proceed = (await notice.getByRole('button', { name: '继续' }).boundingBox())!;
    const gap = (await close.boundingBox())!.x - proceed.x - proceed.width;
    expect(gap).toBeGreaterThanOrEqual(0);
    expect(gap).toBeLessThan(16);
    const picker = page.getByLabel('选择模型与思考强度');
    await picker.click();
    const menu = page.getByLabel('模型与思考强度设置');
    await menu.waitFor();
    expect(await menu.evaluate((el, box) => {
      const bounds = el.getBoundingClientRect();
      const top = Math.max(bounds.top, box.y);
      const bottom = Math.min(bounds.bottom, box.y + box.height);
      return bottom > top && el.contains(document.elementFromPoint(bounds.x + bounds.width / 2, (top + bottom) / 2));
    }, alertBox)).toBe(true);
    const adaptive = menu.getByRole('button', { name: '智能', exact: true });
    if (!await adaptive.count()) await menu.getByRole('button').filter({ hasText: 'demo' }).first().click();
    const saved = page.waitForResponse(r => r.url().endsWith('/settings/composer-defaults') &&
      r.request().method() === 'PUT' && r.request().postDataJSON()?.effort === 'adaptive');
    await adaptive.click();
    expect((await (await saved).json()).effort).toBe('adaptive');
    await page.reload();
    await picker.getByText('智能', { exact: true }).waitFor({ timeout: 5000 });
    await close.click();
    expect(await notice.count()).toBe(0);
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
