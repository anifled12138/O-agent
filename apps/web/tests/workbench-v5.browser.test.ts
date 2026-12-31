import { once } from 'node:events';
import { createServer } from 'node:http';
import { resolve } from 'node:path';
import { getRequestListener } from '@hono/node-server';
import { chromium, type Page } from 'playwright-core';
import { expect, it, onTestFinished } from 'vitest';
import { HarnessServerApp } from '../../server/src/app.js';

const live = it.runIf(process.env.HARNESS_BROWSER_UI === '1');

async function workbench(steering?: string) {
  const server = new HarnessServerApp({
    dataDir: ':memory:', runtimeId: 'v5', runtimeName: 'V5', runtimeKind: 'local',
    masterSecret: 'test', webDistDir: resolve('apps/web/dist'),
  });
  await server.init();
  onTestFinished(() => server.shutdown());
  const listener = createServer(getRequestListener(server.app.fetch));
  listener.listen(0, '127.0.0.1');
  await once(listener, 'listening');
  onTestFinished(() => new Promise<void>((resolve, reject) =>
    listener.close(error => error ? reject(error) : resolve())));
  const addr = listener.address();
  if (!addr || typeof addr === 'string') throw Error('Missing port');
  const host = 'http://127.0.0.1:' + addr.port;
  const browser = await chromium.launch({ executablePath: process.env.HARNESS_BROWSER_PATH, chromiumSandbox: true });
  onTestFinished(() => browser.close());
  const page = await browser.newPage({ baseURL: host, viewport: { width: 1440, height: 900 } });
  await page.addInitScript(() => {
    Object.assign(globalThis, { oDesktop: { isDesktop: true, platform: 'win32' } });
  });
  const post = async (route: string, data: object) =>
    (await page.request.post(route, { data, failOnStatusCode: true })).json();
  await post('/api/v2/providers', {
    id: 'demo', kind: 'openai', name: 'demo', baseUrl: host + '/v1', apiKey: 'fake',
    model: 'demo', models: [{ id: 'demo', enabled: true }],
  });
  const { session } = await post('/api/v2/sessions', { title: 'V5 workbench' });
  const route = '/api/v2/sessions/' + session.id;
  const pending = async () => (await (await page.request.get(route, { failOnStatusCode: true })).json()).pendingSteering;
  if (steering) await post(route + '/steer', { content: steering, mode: 'steer' });
  await page.goto('/');
  await page.locator('[data-oa-region="sidebar"]').getByText(session.title, { exact: true }).click();
  await page.getByLabel('更多操作').waitFor();
  return { page, pending };
}

async function openAction(page: Page, name: string) {
  await page.getByLabel('更多操作').click();
  await page.getByRole('menuitem').filter({ hasText: name }).click();
}

live('clears the Windows caption controls on all three desktop overlays', async () => {
  const { page } = await workbench();
  // Windows titleBarOverlay geometry from desktopSafeArea.
  const top = 48, captionWidth = 140;
  async function checkSurface(name: string) {
    const surface = page.locator(`[data-oa-overlay-surface="${name}"]`);
    await surface.waitFor();
    for (const element of [surface, surface.locator(':scope > div').first()]) {
      expect((await element.boundingBox())!.y, name).toBeGreaterThanOrEqual(top);
    }
    return surface;
  }
  await openAction(page, '执行轨迹');
  const timeline = await checkSurface('trajectory-timeline');
  const close = timeline.getByLabel('关闭执行轨迹');
  const box = (await close.boundingBox())!;
  expect(box.y >= top || box.x + box.width <= page.viewportSize()!.width - captionWidth).toBe(true);
  await close.click();
  await timeline.waitFor({ state: 'detached' });
  await page.keyboard.press('Control+k');
  const palette = await checkSurface('command-palette');
  await page.keyboard.press('Escape');
  await palette.waitFor({ state: 'detached' });
  await page.getByTitle('快速上手引导').click();
  await checkSurface('onboarding');
});

live('switches a single drawer header from tasks through details to changes', async () => {
  const { page } = await workbench();
  await openAction(page, '后台任务');
  const header = page.getByLabel('切换右侧面板');
  const drawer = page.locator('aside').filter({ has: header });
  async function checkHeader(title: string) {
    await header.getByText(title, { exact: true }).waitFor();
    expect(await drawer.getByText(title, { exact: true }).count()).toBe(1);
  }
  await checkHeader('后台任务');
  await header.click();
  await page.getByRole('menuitem', { name: '任务详情' }).click();
  await checkHeader('任务详情');
  await drawer.getByText('自主学习记录', { exact: true }).waitFor();
  expect(await drawer.getByText('验收契约').count()).toBe(0);
  await header.click();
  await page.getByRole('menuitem', { name: '文件变更' }).click();
  await checkHeader('文件变更');
});

live('distinguishes system plugin details from custom versions', async () => {
  const { page } = await workbench();
  await page.locator('[data-oa-region="sidebar"]').getByRole('button', { name: /^扩展/ }).click();
  await page.getByRole('button', { name: '自定义插件与版本' }).waitFor();
  await page.getByRole('button', { name: /^系统插件/ }).click();
  const list = page.locator('aside').filter({ has: page.getByPlaceholder('搜索系统插件或工具名...') });
  await list.getByRole('button').filter({ hasText: 'run_command' }).click();
  await page.locator('h2 ~ span').filter({ hasText: /^系统插件$/ }).waitFor();
  await page.getByRole('button', { name: '派生自定义副本' }).waitFor();
});

live('persists queue mode and text changes and withdraws the pending item', async () => {
  const content = 'Review the workspace';
  const { page, pending } = await workbench(content);
  const queue = page.locator('[data-oa-region="composer-steering-queue"]');
  await queue.getByText(content, { exact: true }).waitFor();
  const [item] = await pending();
  expect(item).toMatchObject({ content, mode: 'steer' });
  await queue.getByRole('button', { name: '插话', exact: true }).click();
  await queue.getByRole('button', { name: '排队', exact: true }).waitFor();
  await queue.getByLabel('编辑队列消息').click();
  const edited = 'Review the command logs';
  await queue.getByRole('textbox').fill(edited);
  await queue.getByLabel('保存修改').click();
  await queue.getByText(edited, { exact: true }).waitFor();
  expect(await pending()).toMatchObject([{ id: item.id, mode: 'follow_up', content: edited }]);
  await queue.getByLabel('撤回队列消息').click();
  await queue.waitFor({ state: 'detached' });
  expect(await pending()).toEqual([]);
});
