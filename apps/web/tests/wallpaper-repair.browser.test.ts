import type { ClientExtensionListResponse, ClientExtensionReport } from '@harness/protocol';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { getRequestListener } from '@hono/node-server';
import { chromium, type Page } from 'playwright-core';
import { expect, it } from 'vitest';
import { HarnessServerApp } from '../../server/src/app.js';
import { localPackage, snapshot } from '../../server/src/plugin-bundle-archive.js';
import { wallpaper } from '../../server/src/plugins/builtin-wallpaper-extension.js';

const browserTest = it.runIf(process.env.HARNESS_BROWSER_UI === '1');
async function inWorkbench(run: (page: Page, origin: string, dir: string, server: HarnessServerApp) => Promise<void>) {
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
    const page = await browser.newPage();
    page.setDefaultTimeout(9000);
    const provider = process.env.HARNESS_WP_LOCAL_MODEL;
    const baseUrl = provider || origin + '/v1';
    if (!baseUrl.startsWith('http://127.0.0.1:')) throw Error('Use a loopback test provider');
    expect((await page.request.post(api + 'providers', { data: { id: 'demo', kind: 'openai', name: 'demo',
      baseUrl, apiKey: 'fake', model: 'demo', models: [{ id: 'demo', enabled: true }] } })).ok()).toBe(true);
    await run(page, origin, dir, server);
  } finally {
    await browser.close();
    listener.close();
    await server.shutdown();
    await rm(dir, { recursive: true, force: true });
  }
}

browserTest('attributes click failures after activation and blocks publication until a clean revision', () =>
  inWorkbench(async (page, origin) => {
    const base = origin + '/api/v2/client-extensions';
    const id = 'example.click';
    const entryCode = `export function activate(ctx) {
      const button = document.createElement('button');
      button.textContent = 'Click probe';
      button.onclick = () => missingClickHandler();
      ctx.mount('topbar-actions', button, {position:'after'});
    }`;
    const result = await page.request.post(base + '/scaffold', { data: { id, name: 'Click probe', entryCode } });
    expect(result.ok(), await result.text()).toBe(true);
    const { devDir } = await result.json();
    const report = async () => {
      const list: ClientExtensionListResponse = await (await page.request.get(base)).json();
      const ext = list.extensions.find(e => e.id === id)!;
      return ext.reports.find(r => r.attemptedRevision === ext.revision && r.source === 'dev');
    };
    await page.goto(origin);
    await expect.poll(report).toMatchObject({ phase: 'active' });
    await page.getByRole('button', { name: 'Click probe', exact: true }).click();
    await expect.poll(report).toMatchObject({ phase: 'degraded',
      lastError: { message: expect.stringMatching(/^ReferenceError in client\/entry\.mjs L/) } });
    const publish = () => page.request.post(base + '/' + id + '/publish-dev');
    expect((await publish()).status()).toBe(400);
    await writeFile(join(devDir, 'client/entry.mjs'), entryCode.replace('missingClickHandler()', 'button.focus()'));
    await expect.poll(report).toMatchObject({ phase: 'active' });
    expect((await publish()).status()).toBe(200);
  }), 30000);

browserTest('checks an AI-created topbar extension through reload, failure and publication', () =>
  inWorkbench(async (page, origin) => {
    const base = origin + '/api/v2/client-extensions';
    const id = 'example.build-status';
    const url = base + '/' + id;
    const maintenance = { region: 'topbar-actions', className: 'example-build', requireText: true, repair: 'visibility' };
    const data = { id, name: 'Build status', maintenance, entryCode: `
      export function activate(ctx) {
        const label = document.createElement('span');
        label.className = 'example-build';
        label.textContent = 'Build ready';
        ctx.mount('topbar-actions', label, {position:'after'});
      }`, styleCss: '.example-build { display:block }' };
    const result = await page.request.post(base + '/scaffold', { data });
    expect(result.ok(), await result.text()).toBe(true);
    const { devDir } = await result.json();
    const css = join(devDir, 'client/style.css');
    const status = async () => {
      const list: ClientExtensionListResponse = await (await page.request.get(base)).json();
      const ext = list.extensions.find(e => e.id === id)!;
      return ext.reports.filter(r => r.attemptedRevision === ext.revision && r.source === ext.activeSource).at(-1);
    };
    const publish = () => page.request.post(url + '/publish-dev');
    await page.goto(origin);
    const label = page.getByText('Build ready', { exact: true });
    await label.waitFor();
    await expect.poll(status).toMatchObject({ phase: 'active' });
    const broken = '.example-build { display:none; color:rgb(31, 151, 32) }';
    await writeFile(css, broken);
    await expect.poll(status, { timeout: 23000 }).toMatchObject({ phase: 'active',
      repair: (process.env.HARNESS_WP_LOCAL_MODEL ? 'model:' : 'local:') + 'display' });
    expect(await label.isVisible()).toBe(true);
    expect(await label.evaluate(el => getComputedStyle(el).color)).toBe('rgb(31, 151, 32)');
    expect(await readFile(css, 'utf8')).toBe(broken);
    expect((await publish()).status()).toBe(400);
    await page.reload();
    await expect.poll(status).toMatchObject({ repair: 'cached:display' });
    await writeFile(css, '.example-build { display:none } .example-build { opacity:0 }');
    await expect.poll(status, { timeout: 23000 }).toMatchObject({ phase: 'degraded',
      lastError: { message: expect.stringMatching(/撤销|保留原样/) } });
    expect(await label.evaluate(el => getComputedStyle(el).display)).toBe('none');
    // Simulate the plugin clearing its label between CSSOM mutation and the
    // next paint. The host must restore the rule and cannot certify this build.
    await page.evaluate(() => {
      const original = CSSStyleDeclaration.prototype.removeProperty;
      CSSStyleDeclaration.prototype.removeProperty = function (property) {
        const old = original.call(this, property);
        if (property === 'visibility' && this.parentRule instanceof CSSStyleRule &&
            this.parentRule.selectorText === '.example-build') {
          CSSStyleDeclaration.prototype.removeProperty = original;
          document.querySelector('.example-build')!.textContent = '';
        }
        return old;
      };
    });
    await writeFile(css, '.example-build { visibility:hidden!important }');
    await expect.poll(status, { timeout: 23000 }).toMatchObject({ phase: 'degraded',
      lastError: { message: expect.stringContaining('目标已变化') } });
    const target = page.locator('.example-build');
    expect(await target.evaluate(el => getComputedStyle(el).visibility)).toBe('hidden');
    expect((await publish()).status()).toBe(400);
    await target.evaluate(el => { el.textContent = 'Build ready'; });
    await writeFile(css, '.example-build { display:block; color:green }');
    await expect.poll(status).toMatchObject({ phase: 'active' });
    expect((await status())?.repair).toBeUndefined();
    const out = await publish();
    expect(out.ok(), await out.text()).toBe(true);
    expect((await out.json()).extension).toMatchObject({ trusted: false, client: { maintenance } });
    await label.waitFor({ state: 'detached' });
  }), 90000);

browserTest('detects an invisible wallpaper after upgrade and verifies recovery in chat', () =>
  inWorkbench(async (page, origin, dir, server) => {
    const api = origin + '/api/v2/';
    const wp = api + 'client-extensions/oa.wallpaper';
    const provider = process.env.HARNESS_WP_LOCAL_MODEL;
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
  }), 120000);
