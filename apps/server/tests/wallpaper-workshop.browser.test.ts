import { once } from 'node:events';
import { createServer } from 'node:http';
import { cp, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { getRequestListener } from '@hono/node-server';
import { chromium } from 'playwright-core';
import { expect, it } from 'vitest';
import { HarnessServerApp } from '../src/app.js';

// Opt-in with a trusted local plugin and two real workshop directories. Never change the desktop profile.
const { HARNESS_WALLPAPER_PLUGIN: plugin, HARNESS_WALLPAPER_VIDEO: video,
  HARNESS_WALLPAPER_SCENE: scene } = process.env;
it.runIf(plugin && video && scene)('switches the same video and WebGL scene in the built workbench', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'oa-wallpaper-ui-'));
  const server = new HarnessServerApp({ dataDir, runtimeId: 'wp-test', runtimeName: 'WP', runtimeKind: 'local',
    masterSecret: 'fixture', webDistDir: resolve('apps/web/dist') });
  const listener = createServer(getRequestListener(server.app.fetch));
  const browser = await chromium.launch({ executablePath: process.env.HARNESS_BROWSER_PATH, chromiumSandbox: true });
  try {
    const library = join(dataDir, 'media');
    const videoFile = (await readdir(video!)).find(file => file.endsWith('.mp4'))!;
    const sceneTitle = JSON.parse(await readFile(join(scene!, 'project.json'), 'utf8')).title;
    for (const [dir, id, file] of [[scene!, '1000001', 'preview.jpg'], [video!, '1000002', videoFile]]) {
      await mkdir(join(library, id), { recursive: true });
      for (const name of [file, 'project.json']) await cp(join(dir, name), join(library, id, name));
    }
    const uuid = '12345678-1234-1234-1234-123456789abc';
    await writeFile(join(library, '1000002/project.json'), JSON.stringify({ type: 'video', title: uuid }));
    await mkdir(join(library, '1000003'));
    await cp(join(scene!, 'preview.jpg'), join(library, '1000003/preview.jpg'));
    await writeFile(join(library, '1000003/project.json'), JSON.stringify({ type: 'web', title: '测试时钟', file: 'index.html' }));
    await cp(plugin!, join(dataDir, 'plugins/.dev/oa.wallpaper'), { recursive: true });
    await server.init();
    const send = async (path: string, body: unknown, method = 'PUT') => {
      const res = await server.app.request('/api/v2/' + path, {
        method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
      });
      expect(res.status, await res.text()).toBe(200);
    };
    await send('client-extensions/oa.wallpaper/dev', { enabled: true, trusted: true, devEnabled: true });
    await send('settings/appearance', { wallpaperEnabled: true, wallpaperMuted: true,
      wallpaperLibraryDir: library, wallpaperPath: join(library, '1000002', videoFile) });
    await send('sessions', { title: 'Wallpaper test' }, 'POST');
    listener.listen(0, '127.0.0.1');
    await once(listener, 'listening');
    const address = listener.address();
    if (!address || typeof address === 'string') throw Error('Missing local port');
    const page = await browser.newPage({ viewport: { width: 1600, height: 980 } });
    const errors: string[] = [];
    page.on('pageerror', err => errors.push(err.message));
    page.setDefaultTimeout(8000);
    let holdScene = false;
    let release!: () => void;
    const delayed = new Promise<void>(resolve => { release = resolve; });
    await page.route('http://127.0.0.1:8792/**', async route => {
      const path = new URL(route.request().url()).pathname;
      if (path === '/1000003/index.html') return route.fulfill({ contentType: 'text/html', body: '<main>12:00</main>' });
      // Project titles must work even when the local relay serves only scene packages.
      if (path !== '/1000001/scene.pkg') return route.fulfill({ status: 404 });
      if (holdScene) await delayed;
      await route.fulfill({ path: join(scene!, 'scene.pkg'), headers: { 'Access-Control-Allow-Origin': '*' } });
    });
    await page.goto('http://127.0.0.1:' + address.port);
    const button = page.locator('.oa-wp2-fab');
    const panel = page.locator('.oa-wp2-panel:visible');
    const playing = () => page.waitForFunction(`(() => {
      const el = document.querySelector('.oa-wp2-layer video');
      return el && el.readyState >= 2 && el.currentTime > 0 && !el.paused;
    })()`);
    await playing();
    await button.click();
    await panel.getByText(sceneTitle, { exact: true }).first().waitFor();
    await page.mouse.click(8, 500);
    await panel.waitFor({ state: 'hidden' });
    await button.click();
    const sceneTile = panel.locator('.oa-wp2-scenetile');
    const videoTile = panel.locator('.oa-wp2-tile').filter({ hasText: '视频壁纸 1000002' });
    expect(await panel.innerText()).not.toContain(uuid);
    await panel.getByText('测试时钟', { exact: true }).click();
    await page.frameLocator('.oa-wp2-webframe').getByText('12:00').waitFor();
    await videoTile.click();
    await playing();
    expect(await page.locator('.oa-wp2-webframe').count()).toBe(0);
    await sceneTile.click();
    await page.locator('.oa-wp2-scenehost canvas').waitFor();
    await panel.getByText(/WebGL 实时渲染/).first().waitFor();
    expect(await page.locator('.oa-wp2-layer video').count()).toBe(0);
    await videoTile.click();
    await playing();
    holdScene = true;
    const pending = page.waitForRequest('**/1000001/scene.pkg');
    await sceneTile.click();
    try {
      await pending;
      await videoTile.click();
      await playing();
    } finally { release(); }
    // The workbench keeps an SSE connection open. Wait for this request only.
    const response = await (await pending).response();
    if (response) await response.finished();
    await page.evaluate('new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)))');
    await playing();
    expect(await page.locator('.oa-wp2-scenehost').count()).toBe(0);
    await page.mouse.click(8, 500);
    await page.getByText('Wallpaper test', { exact: true }).first().click();
    await page.getByRole('button', { name: '文件变更', exact: true }).click();
    await page.locator('.oa-drawer-surface').waitFor();
    const colors = await page.evaluate<string[]>("Array.from(document.querySelectorAll('.oa-sidebar-surface'),e=>getComputedStyle(e).backgroundColor)");
    expect(colors).toEqual([expect.stringContaining('rgba'), colors[0]]);
    expect(errors).toEqual([]);
  } finally {
    await browser.close();
    listener.close();
    await server.shutdown();
    await rm(dataDir, { recursive: true, force: true });
  }
}, 60000);
