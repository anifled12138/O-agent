import type { ClientExtensionListResponse, ClientExtensionReport } from '@harness/protocol';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { getRequestListener } from '@hono/node-server';
import { chromium } from 'playwright-core';
import { expect, it } from 'vitest';
import { HarnessServerApp } from '../../server/src/app.js';
import { localPackage, snapshot } from '../../server/src/plugin-bundle-archive.js';
import { wallpaper } from '../../server/src/plugins/builtin-wallpaper-extension.js';

it.runIf(process.env.HARNESS_BROWSER_UI === '1')('detects an invisible wallpaper after upgrade and verifies recovery in chat', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'oa-repair-'));
  const server = new HarnessServerApp({ dataDir: dir, runtimeId: 'wp', runtimeName: 'WP', runtimeKind: 'local',
    masterSecret: 'test-master-secret-long-enough-0000', webDistDir: resolve('apps/web/dist') });
  await server.init();
  const listener = createServer(getRequestListener(server.app.fetch));
  listener.listen(0, '127.0.0.1');
  await once(listener, 'listening');
  const browser = await chromium.launch({ executablePath: process.env.HARNESS_BROWSER_PATH, chromiumSandbox: true });
  try {
    const addr = listener.address();
    if (!addr || typeof addr === 'string') throw Error('Missing port');
    const origin = 'http://127.0.0.1:' + addr.port;
    const api = origin + '/api/v2/';
    const wp = api + 'client-extensions/oa.wallpaper';
    const page = await browser.newPage();
    page.setDefaultTimeout(9000);
    const provider = process.env.HARNESS_WP_LOCAL_MODEL;
    const baseUrl = provider || origin + '/v1';
    if (!baseUrl.startsWith('http://127.0.0.1:')) throw Error('Use a loopback test provider');
    expect((await page.request.post(api + 'providers', { data: { id: 'demo', kind: 'openai', name: 'demo',
      baseUrl, apiKey: 'fake', model: 'demo', models: [{ id: 'demo', enabled: true }] } })).ok()).toBe(true);
    const file = join(dir, 'wallpaper.png');
    await writeFile(file, Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64'));
    expect((await page.request.put(api + 'settings/appearance', { data: { wallpaperEnabled: true, wallpaperPath: file } })).ok()).toBe(true);
    const source = process.env.HARNESS_WP_BUNDLE;
    const raw = source ? await snapshot(source) : wallpaper.files;
    const manifest = JSON.parse(String(raw['plugin.json']));
    const layer = source ? '.oa-wp2-layer' : '.oa-wp-layer';
    const image = page.locator(layer + ' > img');
    const install = async (version: string, css: string) => {
      await server.pluginBundleManager.importBundle(localPackage({ ...manifest, version }, {
        ...raw, 'client/style.css': raw['client/style.css'] + css,
      }));
      const res = await page.request.put(wp + '/dev', { data: { devEnabled: false, enabled: true, trusted: true } });
      expect(res.ok(), await res.text()).toBe(true);
      return (await res.json()).extension.revision;
    };
    const reports: ClientExtensionReport[] = [];
    const stored = async (revision: string) => {
      const list: ClientExtensionListResponse = await (await page.request.get(api + 'client-extensions')).json();
      return list.extensions.find(e => e.id === 'oa.wallpaper')?.reports
        .filter(r => r.attemptedRevision === revision).at(-1);
    };
    page.on('request', req => { if (req.url() === wp + '/report') reports.push(req.postDataJSON()); });
    await install(manifest.version, '');
    await page.goto(origin);
    await image.waitFor();
    await page.locator('textarea:visible').first().fill('keep draft');
    const verifyPixels = async () => {
      const clip = { x: 930, y: 420, width: 70, height: 70 };
      const capture = () => page.screenshot({ clip, animations: 'disabled', caret: 'hide' });
      const on = await capture();
      const off = await page.screenshot({ clip, animations: 'disabled', caret: 'hide',
        style: layer + ' > img { visibility:hidden!important }' });
      expect(on.equals(off)).toBe(false);
      expect(on.equals(await capture())).toBe(true);
    };
    await verifyPixels();
    const css = layer + '{display:none!important;--new-feature:kept}';
    const rev = await install('99.0.1', css);
    const check = async (mode: string) => {
      await expect.poll(() => reports.find(r => r.attemptedRevision === rev && r.repair)?.repair,
        { timeout: 23000, message: 'Missing verified repair' }).toBe(mode + ':display');
      await image.waitFor();
      await verifyPixels();
      await expect.poll(() => stored(rev)).toMatchObject({
        phase: 'active', appliedRevision: rev, repair: mode + ':display',
      });
      expect(await image.evaluate(el => getComputedStyle(el).getPropertyValue('--new-feature'))).toBe('kept');
    };
    await check(provider ? 'model' : 'local');
    expect(reports.some(r => r.attemptedRevision === rev && r.phase === 'degraded')).toBe(true);
    expect(await page.locator('textarea:visible').first().inputValue()).toBe('keep draft');
    reports.length = 0;
    await page.reload();
    await check('cached');
    for (const [version, property, value] of [['99.0.2', 'opacity', '0'], ['99.0.3', 'visibility', 'hidden']]) {
      const updated = await install(version, layer + '{' + property + ':' + value + '!important}');
      await expect.poll(() => stored(updated), { timeout: 23000 }).toMatchObject({
        phase: 'active', repair: (provider ? 'model:' : 'local:') + property,
      });
      await verifyPixels();
    }
    const broken = await install('99.0.4', layer + '{display:none!important;width:0!important}');
    await expect.poll(() => reports.find(r => r.attemptedRevision === broken && r.lastError?.message.includes('已撤销'))?.phase,
      { timeout: 23000 }).toBe('degraded');
    expect(await page.locator(layer).evaluate(el => getComputedStyle(el).display)).toBe('none');
    const clean = await install('99.0.5', '\n/* fixed upstream */');
    await expect.poll(() => stored(clean)).toMatchObject({ phase: 'active', appliedRevision: clean });
    expect((await stored(clean))?.repair).toBeUndefined();
    await image.waitFor();
    await verifyPixels();
  } finally {
    await browser.close();
    listener.close();
    await server.shutdown();
    await rm(dir, { recursive: true, force: true });
  }
}, 120000);
