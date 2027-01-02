import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { mkdtemp, readFile, rm, writeFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { existsSync } from 'node:fs';
import { chromium } from 'playwright-core';
import { tmpdir } from 'node:os';
import { HarnessServerApp } from '../src/app.js';
import { clientManifest } from '../src/plugins/builtin-wallpaper-extension.js';
import { findProjects } from '../src/project-references.js';
import { digest, snapshot } from '../src/plugin-bundle-archive.js';
import type { ClientExtensionListResponse, ClientExtensionTicketResponse, ClientExtensionView } from '@harness/protocol';

let server: HarnessServerApp;
let dir: string;
const token = 'test-private-client-extensions';
const root = '/api/v2/client-extensions';
const id = 'oa.wallpaper';
const wp = '/' + id;
async function start(runtimeKind: 'local' | 'cloud' = 'local') {
  server = new HarnessServerApp({ dataDir: dir, runtimeKind, runtimeId: 'extensions-test', runtimeName: 'Test',
    authToken: token, masterSecret: 'test-master-secret-long-enough-0000' });
  await server.init();
}
beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'client-runtime-'));
  await start();
});
afterEach(async () => {
  vi.restoreAllMocks();
  await server.shutdown();
  await rm(dir, { recursive: true, force: true });
});
const api = (route: string, method = 'GET', data?: unknown) => server.app.request(root + route, {
  method, headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
  body: data === undefined ? undefined : JSON.stringify(data),
});
async function json<T = unknown>(route: string, method = 'GET', data?: unknown) {
  const response = await api(route, method, data);
  const body = await response.json();
  expect(response.status, JSON.stringify(body)).toBe(200);
  return body as T;
}
const ticket = (route = wp): Promise<ClientExtensionTicketResponse> => json(route + '/ticket', 'POST');
const list = (): Promise<ClientExtensionListResponse> => json('');
const current = async () => (await list()).extensions.find(v => v.id === id)!;
const dev = () => json<{ devDir: string; extension: ClientExtensionView }>(wp + '/fork-dev', 'POST');

it('rechecks the edited draft at completion without publishing it or running untrusted code', async () => {
  const { devDir } = await dev();
  await json(wp + '/dev', 'PUT', { devEnabled: false });
  const entry = path.join(devDir, 'client/entry.mjs');
  const source = await readFile(entry, 'utf8');
  const inspect = server.kernel.getService<(paths: string[]) => Array<{
    run(): Promise<{ passed: boolean; summary: string }>;
  }>>('ops.extensionChecks')!;
  expect(inspect([path.join(dir, 'other.js')])).toEqual([]);
  const checks = inspect([entry, entry]);
  expect(checks).toHaveLength(1);
  await writeFile(entry, 'export function (');
  expect(await checks[0].run()).toMatchObject({ passed: false, summary: expect.stringContaining('syntax') });
  await writeFile(entry, source);
  expect((await checks[0].run()).passed).toBe(true);
  expect((await current()).activeSource).toBe('builtin');
});

it('only diagnoses a current trusted wallpaper failure and accepts finite display states', async () => {
  const { revision, activeSource: source } = await current();
  const identity = { clientId: 'page', bootId: 'boot', generation: 1, source };
  const facts = { ...identity, revision, display: 'none', visibility: 'visible', opacity: '1' };
  const request = (overrides = {}) => api(wp + '/repair', 'POST', { ...facts, ...overrides });
  expect((await request()).status).toBe(409);
  await json(wp + '/report', 'POST', { ...identity, attemptedRevision: revision, phase: 'degraded' });
  expect((await request({ revision: 'old' })).status).toBe(409);
  expect((await request({ bootId: 'other' })).status).toBe(409);
  expect(await (await request({ display: 'arbitrary text' })).json()).toEqual({ property: null });
  expect(await (await request()).json()).toEqual({ property: null }); // no provider
  await json(wp + '/dev', 'PUT', { trusted: false });
  expect((await request()).status).toBe(409);
});

it('serves a private, revision-bound builtin module without API credentials and revokes grants', async () => {
  expect(await current()).toMatchObject({ activeSource: 'builtin', enabled: true, trusted: true, hasBuiltin: true });
  const t = await ticket();
  expect(t.entryUrl).toBe('/ext-client/' + t.ticket + '/' + t.moduleRevision + '/client/entry.mjs');
  const mod = await server.app.request(t.entryUrl);
  expect(mod.status).toBe(200);
  expect(mod.headers.get('content-type')).toBe('text/javascript; charset=utf-8');
  expect(mod.headers.get('cache-control')).toBe('private, max-age=3600');
  expect(mod.headers.get('x-content-type-options')).toBe('nosniff');
  const code = await mod.text();
  expect(code).toContain('export async function activate(ctx)');
  expect(code).not.toContain(token);
  expect((await server.app.request(t.styleUrl!)).headers.get('content-type')).toContain('text/css');
  for (const url of [t.entryUrl.replace(t.ticket, 'unknown'), t.entryUrl.replace(t.moduleRevision, t.styleRevision),
    t.entryUrl.replace('entry.mjs', '..%2Fplugin.json'), t.entryUrl.replace('client/entry.mjs', 'plugin.json')])
    expect((await server.app.request(url)).status).toBe(404);
  for (const key of ['enabled', 'trusted']) {
    const old = await ticket();
    await json(wp + '/dev', 'PUT', { [key]: false });
    expect((await api(wp + '/ticket', 'POST')).status).toBe(403);
    await json(wp + '/dev', 'PUT', { [key]: true });
    expect((await server.app.request(old.entryUrl)).status).toBe(404);
  }
});

it('watches helper edits and CSS independently, retaining immutable ticket bytes', async () => {
  const { devDir, extension } = await dev();
  expect(devDir).toBe(path.join(dir, 'plugins', '.dev', id));
  expect(extension.activeSource).toBe('dev');
  const helper = path.join(devDir, 'client/helper.mjs');
  await writeFile(helper, 'export default 1');
  await vi.waitFor(async () => expect((await current()).moduleRevision).not.toBe(extension.moduleRevision));
  const first = await ticket();
  const css = path.join(devDir, 'client/style.css');
  const original = await readFile(css, 'utf8');
  await writeFile(css, '.new{}');
  await vi.waitFor(async () => expect((await current()).styleRevision).not.toBe(first.styleRevision));
  const second = await ticket();
  expect(second.revision).not.toBe(first.revision);
  expect(second.moduleRevision).toBe(first.moduleRevision);
  expect(await (await server.app.request(first.styleUrl!)).text()).toBe(original);
  await writeFile(helper, 'export default 2');
  await vi.waitFor(async () => expect((await current()).moduleRevision).not.toBe(second.moduleRevision));
  const read = async (t: ClientExtensionTicketResponse) =>
    (await server.app.request(t.entryUrl.replace('entry.mjs', 'helper.mjs'))).text();
  expect(await read(first)).toBe('export default 1');
  expect(await read(await ticket())).toBe('export default 2');
});

it('publishes verified archives, preserves dev bytes and restores explicit installed trust after restart', async () => {
  const { devDir } = await dev();
  await writeFile(path.join(devDir, 'client/test.png'), Buffer.from([255, 0, 128]));
  const publish = () => json<{ version: string }>(wp + '/publish-dev', 'POST');
  expect((await publish()).version).toBe('1.0.0');
  expect((await publish()).version).toBe('1.0.1');
  expect(await current()).toMatchObject({ activeSource: 'installed', devEnabled: false, trusted: false, hasDev: true });
  expect((await api(wp + '/ticket', 'POST')).status).toBe(403);
  await json(wp + '/dev', 'PUT', { trusted: true });
  await server.shutdown();
  await writeFile(path.join(devDir, 'client/entry.mjs'), 'different');
  await start();
  expect(await current()).toMatchObject({ activeSource: 'installed', devEnabled: false, trusted: true, hasDev: true });
  const selected = server.pluginBundleManager.getBundle(id)!;
  expect(selected.version).toBe('1.0.1');
  const verify = server.kernel.getService<(id: string, version: string, revision: string) =>
    Promise<{ passed: boolean }>>('ops.verifyRelease')!;
  const { revision } = await current();
  expect((await verify(id, selected.version, revision)).passed).toBe(false);
  await json(wp + '/report', 'POST', { clientId: 'renderer', bootId: 'fresh', generation: 1,
    phase: 'active', source: 'installed', attemptedRevision: revision, appliedRevision: revision });
  expect((await verify(id, selected.version, revision)).passed).toBe(true);
  expect(await findProjects(server.store, server.kernel.runtimeId, '壁纸', server.kernel))
    .toContainEqual(expect.objectContaining({ pluginId: id, directory: devDir, revision, state: 'mounted' }));
  expect((await verify(id, '1.0.0', revision)).passed).toBe(false);
  expect(digest(await snapshot(selected.sourceDir))).toBe(server.store.plugins.version(id, selected.version).digestSha256);
  const t = await ticket();
  expect(await (await server.app.request(t.entryUrl)).text()).toContain('activate(ctx)');
  expect(Buffer.from(await (await server.app.request(t.entryUrl.replace('entry.mjs', 'test.png'))).arrayBuffer()))
    .toEqual(Buffer.from([255, 0, 128]));
  await json(wp + '/dev', 'DELETE');
  expect((await current()).hasDev).toBe(false);
  await expect(stat(devDir)).rejects.toMatchObject({ code: 'ENOENT' });
});

it('rejects stale generations independently for each boot and retains failure details', async () => {
  const report = { clientId: 'browser', bootId: 'boot', generation: 2, source: 'builtin', phase: 'degraded',
    attemptedRevision: 'new', appliedRevision: 'previous', lastError: { message: 'activation failed' } };
  const send = (patch = {}) => api(wp + '/report', 'POST', { ...report, ...patch });
  expect((await send()).status).toBe(200);
  expect((await send({ generation: 1 })).status).toBe(409);
  expect((await send({ phase: 'made-up' })).status).toBe(400);
  expect((await send({ generation: 1, bootId: 'new' })).status).toBe(200);
  expect((await current()).reports[0]).toMatchObject({ ...report, online: true, reportedAt: expect.any(String) });
});

it('streams an immediate snapshot, changes, disabling and removal', async () => {
  const reader = (await api('/events')).body!.getReader();
  const event = async () => JSON.parse(new TextDecoder().decode((await reader.read()).value).replace(/^data: /, ''));
  const initial = await event();
  expect(initial.type).toBe('snapshot');
  expect(initial.extensions[0].id).toBe(id);
  await json('/scaffold', 'POST', { id: 'test.dev', name: 'Dev' });
  expect(await event()).toMatchObject({ type: 'changed', seq: initial.seq + 1, extension: { trusted: true } });
  await json('/test.dev/dev', 'PUT', { enabled: false });
  expect((await event()).type).toBe('disabled');
  await json('/test.dev/dev', 'DELETE');
  expect((await event()).type).toBe('removed');
  await reader.cancel();
});

it('requires explicit cloud dev trust and restores builtin on deletion', async () => {
  await server.shutdown();
  await start('cloud');
  expect((await dev()).extension.trusted).toBe(false);
  expect((await api(wp + '/ticket', 'POST')).status).toBe(403);
  await json(wp + '/dev', 'PUT', { trusted: true });
  const granted = await ticket();
  await json(wp + '/dev', 'DELETE');
  expect((await server.app.request(granted.entryUrl)).status).toBe(404);
  expect((await current()).activeSource).toBe('builtin');
});

it('rolls back fork and publish on a failed settings read-back', async () => {
  const fail = () => vi.spyOn(server.store, 'setSetting').mockImplementationOnce(() => undefined);
  fail();
  expect((await api(wp + '/fork-dev', 'POST')).status).toBe(400);
  await expect(stat(path.join(dir, 'plugins/.dev', id))).rejects.toMatchObject({ code: 'ENOENT' });
  await dev();
  vi.restoreAllMocks();
  const set = server.store.setSetting.bind(server.store);
  vi.spyOn(server.store, 'setSetting').mockImplementation((k, value) => {
    if (k !== 'client_extensions_state') set(k, value);
  });
  expect((await api(wp + '/publish-dev', 'POST')).status).toBe(400);
  expect(server.pluginBundleManager.getBundle(id)).toBeUndefined();
  expect((await current()).activeSource).toBe('dev');
});

it('validates client paths before archiving and reserves .dev', async () => {
  for (const entry of ['../bad.mjs', '/absolute', 'client\\bad.mjs', 'client/../bad.mjs']) {
    const manifest = clientManifest('invalid.path', 'Invalid', '');
    manifest.client!.entry = entry;
    await expect(server.pluginBundleManager.importBundle({ manifest, format: 'o-agent-plugin-bundle/v2',
      files: {}, exportedAt: new Date().toISOString() })).rejects.toThrow();
  }
  expect((await api('/scaffold', 'POST', { id: '../escape', name: 'test' })).status).toBe(400);
});

it('does not transfer an installed grant to an upgrade or a local dev grant to cloud', async () => {
  const manager = server.pluginBundleManager;
  const install = (version: string) => manager.importBundle({
    format: 'o-agent-plugin-bundle/v2', exportedAt: new Date().toISOString(),
    manifest: { ...clientManifest(id, 'Installed', ''), version },
    files: { 'client/entry.mjs': 'export const version = ' + JSON.stringify(version), 'client/style.css': '' },
  });
  await install('2.0.0');
  expect(await current()).toMatchObject({ activeSource: 'installed', trusted: false });
  await json(wp + '/dev', 'PUT', { trusted: true });
  const before = await ticket();
  await install('2.0.1');
  expect((await current()).trusted).toBe(false);
  expect((await server.app.request(before.entryUrl)).status).toBe(404);
  await dev();
  expect((await current()).trusted).toBe(true);
  await server.shutdown();
  await start('cloud');
  expect(await current()).toMatchObject({ trusted: false, activeSource: 'dev' });
});

const browserPath = [process.env.HARNESS_BROWSER_PATH, 'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', '/usr/bin/google-chrome', '/usr/bin/chromium']
  .find(p => p && existsSync(p));

it.runIf(browserPath)('activates the ticketed wallpaper in Chromium and persists slash-command changes', async () => {
  const t = await ticket();
  const file = path.join(dir, 'wallpaper.png');
  await writeFile(file, Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64'));
  const browser = await chromium.launch({ executablePath: browserPath, headless: true, chromiumSandbox: true });
  try {
    const page = await browser.newPage();
    await page.route('http://workbench.test/**', async route => {
      const req = route.request();
      const url = new URL(req.url());
      if (url.pathname === '/') return route.fulfill({ contentType: 'text/html', body: '<main></main>' });
      const res = await server.app.request(url.pathname + url.search, { method: req.method(),
        headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
        body: req.postData() ?? undefined });
      await route.fulfill({ status: res.status, headers: Object.fromEntries(res.headers),
        body: Buffer.from(await res.arrayBuffer()) });
    });
    await page.goto('http://workbench.test/');
    await page.evaluate(`(async () => {
      const { activate } = await import(${JSON.stringify(t.entryUrl)});
      const signal = new AbortController().signal;
      const apiFetch = async (url, init) => (await fetch(url, init)).json();
      await apiFetch('/api/v2/settings/appearance', { method: 'PUT',
        body: JSON.stringify({ wallpaperEnabled: true, wallpaperPath: ${JSON.stringify(file)} }) });
      await activate({ signal, source: 'builtin', host: { apiFetch, toast: console.log, capabilities: {} },
        mount: (_, el) => { document.body.append(el); return () => el.remove(); },
        onDispose() {}, addStyle() {}, setTokens: t => { window.tokens = t; return () => {}; },
        addRootClass: cls => { document.documentElement.classList.add(cls); return () => document.documentElement.classList.remove(cls); },
        registerSettingsTab: tab => tab.render(document.querySelector('main'), signal),
        registerSlashCommand: cmd => { window.slash = cmd; }
      });
    })()`);
    await page.evaluate("document.querySelector('.oa-wp-layer img').decode()");
    expect(await page.locator('html.oa-has-wallpaper').count()).toBe(1);
    expect(await page.getByText('自定义此扩展').count()).toBe(1);
    await page.evaluate('window.slash.run()');
    expect(await page.locator('.oa-wp-layer img').count()).toBe(0);
    expect(server.store.getSetting('workbench_appearance', {})).toMatchObject({ wallpaperEnabled: false });
  } finally { await browser.close(); }
});

it('keeps a standalone project discoverable but inactive after exiting dev mode', async () => {
  await json('/scaffold', 'POST', { id: 'demo.local', name: 'Standalone' });
  const off = await json<{ extension: ClientExtensionView }>('/demo.local/dev', 'PUT', { devEnabled: false });
  expect(off.extension).toMatchObject({ hasDev: true, enabled: false, devEnabled: false });
  expect((await api('/demo.local/ticket', 'POST')).status).toBe(403);
  await json('/demo.local/dev', 'PUT', { devEnabled: true });
  expect((await ticket('/demo.local')).source).toBe('dev');
});
it('scopes model consent to the extension code and uses only the session model without writing messages', async () => {
  const manifest = clientManifest('test.title', 'Title', '');
  manifest.client!.modelPurpose = '标题';
  const path = '/test.title';
  const { extension } = await json<{ extension: ClientExtensionView }>('/scaffold', 'POST',
    { id: manifest.id, manifest, entryCode: 'export function activate() {}', styleCss: '' });
  const created = await server.app.request('/api/v2/sessions', { method: 'POST',
    headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    body: JSON.stringify({ title: 'Original' }) });
  const { session } = await created.json() as { session: { id: string } };
  const identity = { source: extension.activeSource, moduleRevision: extension.moduleRevision };
  const messages = [{ role: 'user', content: '生成标题' }];
  const request = { ...identity, sessionId: session.id, messages };
  const call = (extra = {}) => api(path + '/complete', 'POST', { ...request, ...extra });
  const grant = (allow: boolean) => json(path + '/model-access', 'PUT', { ...identity, allow });
  expect((await call()).status).toBe(403);
  await grant(true);
  await server.shutdown();
  await start();
  const complete = vi.fn().mockResolvedValue({ content: '标题', reasoning: 'private', finishReason: 'stop', toolCalls: [] });
  const resolve = vi.spyOn(server as unknown as { resolveModelClient(): unknown }, 'resolveModelClient')
    .mockReturnValue({ complete });
  expect((await call({ baseUrl: 'https://invalid.example' })).status).toBe(400);
  expect((await call({ moduleRevision: 'old' })).status).toBe(403);
  expect(await (await call()).json()).toEqual({ content: '标题' });
  const saved = server.store.getSession(session.id)!;
  expect(resolve).toHaveBeenCalledWith(saved.providerId, saved.model, undefined);
  expect(complete).toHaveBeenCalledExactlyOnceWith({ messages, signal: expect.any(AbortSignal) });
  expect(saved.title).toBe('Original');
  expect(server.store.listMessages(session.id)).toEqual([]);
  complete.mockRejectedValueOnce(Error('private provider details'));
  expect(await (await call()).text()).not.toContain('private');
  await grant(false);
  expect((await call()).status).toBe(403);
  expect(complete).toHaveBeenCalledTimes(2);
});

it('discovers new pure tools, binds both ends of the grant and refuses upgraded or disabled providers', async () => {
  const manager = server.pluginBundleManager;
  const draft = { id: 'test.math', name: 'scale_value', description: 'Scale', sampleInput: { x: 3 },
    sourceCode: 'input => ({ value: input.x * 2 })' };
  const key = 'bundle.test.math.scale_value';
  const manifest = clientManifest('test.consumer', 'Consumer', '');
  manifest.client!.capabilityRequests = { [key]: 'Scale a number' };
  const path = '/test.consumer';
  const { extension } = await json<{ extension: ClientExtensionView }>('/scaffold', 'POST',
    { id: manifest.id, manifest, entryCode: 'export function activate() {}', styleCss: '' });
  const identity = { source: extension.activeSource, moduleRevision: extension.moduleRevision };
  const invoke = (capability = key) => api(path + '/invoke', 'POST', { ...identity, capability, input: { x: 7 } });
  expect((await invoke()).status).toBe(409);
  await manager.publishDraft('create', draft);
  const catalog = async () => (await json<{ capabilities: { id: string; revision: string }[] }>('/capabilities')).capabilities;
  const entries = await catalog();
  expect(entries.map(x => x.id)).toContain(key);
  const lease = server.kernel.acquireLease();
  try {
    const agent = await lease.invoke('manage_client_extension', { action: 'catalog' },
      { taskId: 'catalog', nodeId: 'test', toolCallId: 'call', runtimeId: 'test', workspaceDir: dir });
    expect(agent.output).toEqual({ capabilities: entries });
  } finally { await lease.release(); }
  expect(JSON.stringify(entries)).not.toContain('sourceCode');
  const grant = { ...identity, capability: key, revision: entries.find(x => x.id === key)!.revision, allow: true };
  expect((await invoke()).status).toBe(403);
  expect((await invoke('run_command')).status).toBe(403);
  vi.spyOn(server.store, 'setSetting').mockImplementationOnce(() => undefined);
  expect((await api(path + '/access', 'PUT', grant)).status).toBe(400);
  expect((await invoke()).status).toBe(403);
  vi.restoreAllMocks();
  await json(path + '/access', 'PUT', grant);
  expect(await (await invoke()).json()).toEqual({ value: 14 });
  await server.shutdown();
  await start();
  expect(await (await invoke()).json()).toEqual({ value: 14 });
  await server.pluginBundleManager.publishDraft('update', { ...draft, sourceCode: 'input => ({ value: input.x * 3 })' });
  expect((await invoke()).status).toBe(403);
  expect((await api(path + '/access', 'PUT', grant)).status).toBe(400);
  const updated = { ...grant, revision: (await catalog()).find(x => x.id === key)!.revision };
  await json(path + '/access', 'PUT', updated);
  expect(await (await invoke()).json()).toEqual({ value: 21 });
  await json(path + '/access', 'PUT', { ...updated, allow: false });
  expect((await invoke()).status).toBe(403);
  await json(path + '/access', 'PUT', updated);
  await server.pluginBundleManager.toggleBundle('test.math', false);
  expect((await invoke()).status).toBe(409);
  expect((await catalog()).map(x => x.id)).not.toContain(key);
  await json(path + '/access', 'PUT', { ...identity, capability: key, allow: false });
  await server.pluginBundleManager.toggleBundle('test.math', true);
  expect((await invoke()).status).toBe(403);
});

it('exposes only explicitly published native operations and withdraws them with their owner', async () => {
  const { provideExtensionOperation } = await import('../src/plugins/extension-capabilities.js');
  const scope = server.kernel.rootScope.fork('test-native');
  const capability = 'demo.wordCount';
  const manifest = clientManifest('test.native', 'Native consumer', '');
  manifest.client!.capabilityRequests = { [capability]: 'Count words' };
  const { extension } = await json<{ extension: ClientExtensionView }>('/scaffold', 'POST',
    { id: manifest.id, manifest, entryCode: 'export function activate() {}', styleCss: '' });
  const identity = { source: extension.activeSource, moduleRevision: extension.moduleRevision, capability };
  const invoke = (input: unknown) => api('/test.native/invoke', 'POST', { ...identity, input });
  server.kernel.provideService(scope, 'demo.private', { value: 'not for clients' });
  const handler = vi.fn(async (input: Record<string, unknown>) => ({ words: String(input.text).split(' ').length }));
  provideExtensionOperation(server.kernel, scope, {
    info: { id: capability, revision: 'one', description: 'Count words', inputSchema: {
      type: 'object', properties: { text: { type: 'string' } }, required: ['text'], additionalProperties: false,
    } },
    invoke: handler,
  });
  const catalog = await json<{ capabilities: { id: string }[] }>('/capabilities');
  expect(catalog.capabilities.map(c => c.id)).not.toContain('demo.private');
  expect((await invoke({ text: 'hello' })).status).toBe(403);
  await json('/test.native/access', 'PUT', { ...identity, allow: true, revision: 'one' });
  expect((await invoke({ text: 2 })).status).toBe(400);
  expect(await (await invoke({ text: 'two words' })).json()).toEqual({ words: 2 });
  await scope.dispose();
  expect((await invoke({ text: 'one' })).status).toBe(409);
  expect(handler).toHaveBeenCalledTimes(1);
});

async function fixtureSession(title: string) {
  const created = await server.app.request('/api/v2/sessions', { method: 'POST',
    headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    body: JSON.stringify({ title }) });
  return (await created.json() as { session: { id: string } }).session.id;
}

it('runs the real title workflow without a renderer, observes user edits and never duplicates on restart', async () => {
  const files = await snapshot(path.resolve('examples/client-extensions/oa.auto-title'));
  const id = 'oa.auto-title';
  const { extension } = await json<{extension:ClientExtensionView}>('/scaffold','POST',{ id,files });
  const identity = {source:extension.activeSource,moduleRevision:extension.moduleRevision};
  const prompt = '帮我给导出表格修复乱码' + '，保留完整上下文'.repeat(100) + '，最后要求保留原始列名';
  const sessionId = await fixtureSession(prompt);
  server.store.saveMessage({id:'test-msg',sessionId,role:'user',content:prompt,createdAt:new Date().toISOString(),toolCalls:[]});
  for (const item of extension.access!) await json('/'+id+'/access','PUT',{ ...identity,allow:true,
    capability:item.id,revision:item.revision,policy:{scope:'session',sessionId} });
  const complete = vi.fn().mockResolvedValue({content:'修复：解决表格导出时中文乱码问题',finishReason:'stop',toolCalls:[]});
  vi.spyOn(server as unknown as { resolveModelClient():unknown },'resolveModelClient').mockReturnValue({complete});
  const trigger = () => server.kernel.events.append({taskId:sessionId,kind:'task.completed',payload:{}});
  const jobs = async () => (await json<{jobs:{status:string; detail?:string}[]}>('/'+id+'/activity')).jobs;
  trigger();
  await vi.waitFor(async () => expect((await jobs())[0]).toMatchObject({status:'completed'}),{timeout:10000});
  expect(server.store.getSession(sessionId)?.title).toContain('解决表格导出');
  expect(server.store.getSession(sessionId)?.title).not.toContain(String.fromCodePoint(0x00b7));
  expect(complete).toHaveBeenCalledTimes(1);
  expect(complete.mock.calls[0][0].messages[1].content).toContain(prompt);
  server.store.saveSession({...server.store.getSession(sessionId)!,title:'个人标题'});
  trigger();
  await vi.waitFor(async () => expect((await jobs())[0].status).toBe('skipped'),{timeout:10000});
  expect(complete).toHaveBeenCalledTimes(1);
  await server.shutdown();
  await start();
  await list();
  expect((await jobs()).length).toBe(2);
  expect(server.store.getSession(sessionId)?.title).toBe('个人标题');
});

it('requires current workflow consent even when a pure mapping supplies the result', async () => {
  const manifest = clientManifest('test.pure-flow', 'Pure workflow', '');
  manifest.client!.capabilityRequests = { 'session.read': 'Read the selected session' };
  manifest.client!.workflows = [{ id: 'local', on: 'task.completed',
    steps: [{ use: 'session.read', map: 'input => ({value:{text:"local result"}})' }],
    save: 'input => ({text:input.results[0].text})' }];
  const { extension } = await json<{ extension: ClientExtensionView }>('/scaffold', 'POST',
    { id: manifest.id, manifest, entryCode: 'export function activate() {}', styleCss: '' });
  const sessionId = await fixtureSession('Workflow consent');
  const identity = { source: extension.activeSource, moduleRevision: extension.moduleRevision };
  const run = () => json<{ id: string; status: string }>('/test.pure-flow/workflows/local', 'POST',
    { ...identity, sessionId });
  const denied = await run();
  expect(denied.status).toBe('waiting_approval');
  const db = server.store.getRawDb();
  expect(db.prepare('SELECT status FROM extension_jobs WHERE id=?').get(denied.id)?.status).toBe('waiting_approval');
  expect(db.prepare('SELECT value FROM extension_state WHERE session=?').get(sessionId)).toBeUndefined();
  await json('/test.pure-flow/access', 'PUT', { ...identity, capability: 'session.read', revision: 'v1',
    allow: true, policy: { scope: 'session', sessionId } });
  expect((await run()).status).toBe('completed');
  expect(JSON.parse(String(db.prepare('SELECT value FROM extension_state WHERE session=?').get(sessionId)?.value)))
    .toEqual({ text: 'local result' });
  db.prepare('DELETE FROM extension_state WHERE session=?').run(sessionId);
  db.exec(`CREATE TEMP TRIGGER fail_workflow_completion BEFORE UPDATE OF status ON extension_jobs
    WHEN NEW.status='completed' BEGIN SELECT RAISE(ABORT, 'injected completion failure'); END`);
  try {
    const failed = await run();
    expect(failed.status).toBe('failed');
    expect(db.prepare('SELECT status FROM extension_jobs WHERE id=?').get(failed.id)?.status).toBe('failed');
    expect(db.prepare('SELECT value FROM extension_state WHERE session=?').get(sessionId)).toBeUndefined();
  } finally { db.exec('DROP TRIGGER fail_workflow_completion'); }
  await json('/test.pure-flow/access', 'PUT', { ...identity, capability: 'session.read', revision: 'v1', allow: false });
  expect((await run()).status).toBe('waiting_approval');
});

it('reserves calls atomically, enforces budget and scopes, and honors independent refusal', async () => {
  const manifest=clientManifest('test.limits','Limits','');
  manifest.client!.capabilityRequests={'session.read':'Read'};
  const {extension}=await json<{extension:ClientExtensionView}>('/scaffold','POST',
    {id:manifest.id,manifest,entryCode:'export function activate() {}',styleCss:''});
  const a=await fixtureSession('First'), b=await fixtureSession('Other');
  const base={source:extension.activeSource,moduleRevision:extension.moduleRevision,capability:'session.read'};
  const access=(policy:unknown)=>api('/test.limits/access','PUT',{...base,revision:'v1',allow:true,policy});
  const invoke=(sessionId:string)=>api('/test.limits/invoke','POST',{...base,input:{sessionId}});
  server.config.confirmExtensionAccess=async()=>false;
  expect((await access({scope:'version'})).status).toBe(400);
  expect((await invoke(a)).status).toBe(403);
  server.config.confirmExtensionAccess=async()=>true;
  expect((await access({scope:'once'})).status).toBe(200);
  expect((await Promise.all([invoke(a),invoke(a)])).map(r=>r.status).sort()).toEqual([200,403]);
  expect((await access({scope:'workspace',sessionId:a})).status).toBe(200);
  expect((await invoke(b)).status).toBe(403);
  expect((await invoke(a)).status).toBe(200);
  expect((await access({scope:'session',sessionId:a,budgetMicros:5,costPerCallMicros:3})).status).toBe(200);
  expect((await invoke(b)).status).toBe(403);
  expect((await invoke(a)).status).toBe(200);
  await server.shutdown();
  await start();
  expect((await invoke(a)).status).toBe(403);
  const activity=await json<{calls:{charged:number}[]}>('/test.limits/activity');
  expect(activity.calls.reduce((n,x)=>n+x.charged,0)).toBe(3);
});
