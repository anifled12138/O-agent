import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { HarnessServerApp } from '../src/app.js';
import { snapshot } from '../src/plugin-bundle-archive.js';
import { clientManifest } from '../src/plugins/builtin-wallpaper-extension.js';

let server: HarnessServerApp;
let dir: string;
const token = 'authoring-test-private';
const id = 'demo.clock';
const entry = 'export function activate(ctx) { ctx.host.toast("clock"); }';
const extension = 'manage_client_extension';
const ui = 'create_ui_plugin_bundle';
const scaffold = { action: 'scaffold', id, name: 'Clock',
  files: { 'client\\entry.mjs': entry, '.\\client\\style.css': '.clock {}' } };
const panel = { id: 'clock', title: 'Clock', slot: 'sidebar_nav', permissions: [],
  renderMode: 'sandbox_html', entry: '.\\ui\\index.html' };
const manifest = { id, name: 'Clock', description: 'Clock widget', version: '1.0.0', uiPanels: [panel] };
const files = { 'ui\\index.html': '<script type="module" src="main.js"></script>', '.\\ui\\main.js': 'export const n = 1' };
const root = () => server.pluginBundleManager.pluginsRootDir;

async function start() {
  server = new HarnessServerApp({ dataDir: dir, runtimeKind: 'local', runtimeId: 'authoring', runtimeName: 'Test',
    authToken: token, masterSecret: 'private-authoring-test-master-secret' });
  await server.init();
}
beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'v8-author-'));
  await start();
});
afterEach(async () => {
  vi.restoreAllMocks();
  await server.shutdown();
  await rm(dir, { recursive: true, force: true });
});

async function invoke(name: string, args: Record<string, unknown>) {
  const lease = server.kernel.acquireLease();
  try {
    return (await lease.invoke(name, args, {
      taskId: 'test', nodeId: 'node', toolCallId: 'call', runtimeId: 'authoring', workspaceDir: dir,
    })).output;
  } finally { await lease.release(); }
}

it('preflights Windows paths without creating .dev, then serves the exact entry after restart', async () => {
  expect(await invoke(extension, { ...scaffold, dryRun: true })).toEqual({
    ok: true, valid: true, warnings: [], normalizedFiles: ['client/entry.mjs', 'client/style.css', 'plugin.json'],
  });
  expect(await readdir(root())).toEqual([]);
  const result = await invoke(extension, scaffold);
  expect(await readFile(path.join(String(result.devDir), 'client/style.css'), 'utf8')).toBe('.clock {}');
  await server.shutdown();
  await start();
  const response = await server.app.request('/api/v2/client-extensions/' + id + '/ticket',
    { method: 'POST', headers: { Authorization: 'Bearer ' + token } });
  const ticket = await response.json() as { entryUrl: string };
  expect(ticket.entryUrl).toMatch(/\/client\/entry\.mjs$/);
  expect(await (await server.app.request(ticket.entryUrl)).text()).toBe(entry);
});

it('preflights and installs the same normalized UI including its manifest reference', async () => {
  const install = vi.spyOn(server.pluginBundleManager, 'importBundle');
  const remove = vi.spyOn(server.pluginBundleManager, 'deleteBundle');
  expect(await invoke(ui, { manifest, files, dryRun: true })).toEqual({
    ok: true, valid: true, warnings: [], normalizedFiles: ['ui/index.html', 'ui/main.js'],
  });
  expect(install).not.toHaveBeenCalled();
  expect(remove).not.toHaveBeenCalled();
  expect(await readdir(root())).toEqual([]);
  expect(server.store.plugins.versions(id)).toEqual([]);
  await invoke(ui, { manifest, files });
  const bundle = server.pluginBundleManager.getBundle(id)!;
  expect(bundle.lifecycleState).toBe('mounted');
  expect(bundle.uiPanels[0].entry).toBe('ui/index.html');
  expect((await snapshot(bundle.sourceDir))['ui/main.js']).toBe('export const n = 1');
});

it.each(['..\\escape.js', 'ui\\..\\escape.js', 'C:\\abs.js', 'C:relative.js', '/abs.js',
  '\\\\host\\share', 'bad\x00.js', '.\\C:\\file', 'ui\\NUL.txt'])('rejects unsafe path %j before writes', async key => {
  await expect(invoke(extension, { ...scaffold, files: { [key]: 'x' } })).rejects.toThrow(/files/);
  await expect(invoke(ui, { manifest, files: { ...files, [key]: 'x' } })).rejects.toThrow(/files/);
  expect(await readdir(root())).toEqual([]);
});

it('rejects separator, case and directory collisions without overwriting keys', async () => {
  for (const key of ['client\\a.js', '.\\CLIENT\\a.js', 'client']) {
    const clash = { 'client/a.js': 'first', [key]: 'second' };
    await expect(invoke(extension, { ...scaffold, files: clash })).rejects.toThrow(/duplicate|conflict/);
    await expect(invoke(ui, { manifest, files: clash })).rejects.toThrow(/duplicate|conflict/);
  }
  expect(await readdir(root())).toEqual([]);
});

it('reports bad JSON, missing fields, regions, actions and slots without writes', async () => {
  for (const name of [extension, ui]) {
    const out = await invoke(name, { ...(name === extension ? { action: 'scaffold', id } : {}),
      dryRun: true, files: { 'plugin.json': '{broken' } });
    expect(out).toMatchObject({ ok: false, valid: false, error: { field: 'plugin.json' } });
  }
  await expect(invoke(extension, { action: 'unknown' })).rejects.toThrow(/fork_dev.*scaffold.*publish_dev/);
  await expect(invoke(extension, { action: 'publish_dev', id,
    maintenance: { region: 'topbar-actions', className: 'clock', repair: 'observe' } }))
    .rejects.toThrow(/Only scaffold accepts maintenance/);
  await expect(invoke(extension, { ...scaffold, maintenance: { region: 'nowhere', className: 'clock', repair: 'observe' } }))
    .rejects.toThrow(/maintenance.region.*background.*topbar-actions/);
  await expect(invoke(ui, { manifest: { ...manifest, name: '' }, files })).rejects.toThrow(/manifest.name/);
  const bad = { ...manifest, uiPanels: [{ ...panel, slot: 'wrong' }] };
  await expect(invoke(ui, { manifest: bad, files })).rejects.toThrow(/uiPanels\[0\].slot.*sidebar_nav.*topbar_widget/);
  expect(await readdir(root())).toEqual([]);
});

it('rejects malformed JS and unsafe HTML in preview and on create, preserving the mounted archive', async () => {
  await invoke(ui, { manifest, files });
  const before = await snapshot(root());
  for (const patch of [{ 'ui\\index.html': '<iframe>' }, { '.\\ui\\main.js': 'export const = ;' }]) {
    const input = { manifest: { ...manifest, id: 'second.clock' }, files: { ...files, ...patch } };
    expect(await invoke(ui, { ...input, dryRun: true })).toMatchObject({ valid: false, ok: false });
    await expect(invoke(ui, input)).rejects.toThrow(/iframe|ui\/main.js/);
  }
  expect(await snapshot(root())).toEqual(before);
  expect(server.pluginBundleManager.getBundle(id)?.lifecycleState).toBe('mounted');
});

it('rejects broken ESM before scaffold and publish, preserving dev bytes and selected version', async () => {
  const bad = 'export function activate( {';
  await expect(invoke(extension, { ...scaffold, files: { 'client\\entry.mjs': bad } })).rejects.toThrow(/client\/entry.mjs/);
  expect(await readdir(root())).toEqual([]);
  const custom = clientManifest(id, 'Clock', '');
  custom.client!.entry = '.\\client\\entry.mjs';
  const dev = await invoke(extension, { ...scaffold, manifest: custom });
  const publish = { action: 'publish_dev', id };
  expect(await invoke(extension, { ...publish, dryRun: true })).toMatchObject({ valid: true });
  expect(server.store.plugins.versions(id)).toEqual([]);
  await invoke(extension, publish);
  await writeFile(path.join(String(dev.devDir), 'client/entry.mjs'), bad);
  const before = await snapshot(root());
  await expect(invoke(extension, publish)).rejects.toThrow(/client\/entry.mjs/);
  expect(await snapshot(root())).toEqual(before);
  expect(server.store.plugins.versions(id)).toHaveLength(1);
  expect(server.pluginBundleManager.getBundle(id)?.version).toBe('1.0.0');
});

it('preserves the authoring contract across plugin toggles and rejects invalid permissions, versions and tool syntax', async () => {
  await server.pluginCenter.togglePlugin('core:ui-plugin-host', false);
  expect(server.kernel.listActiveCapabilities().some(c => c.name === ui)).toBe(false);
  await server.pluginCenter.togglePlugin('core:ui-plugin-host', true);
  const badPanel = { ...panel, permissions: ['admin'] };
  const result = await invoke(ui, { manifest: { ...manifest, uiPanels: [badPanel] }, files, dryRun: true });
  expect(result).toMatchObject({ valid: false, error: { field: 'manifest.uiPanels[0].permissions',
    allowed: expect.arrayContaining(['notify_toast']) } });
  await expect(invoke(ui, { manifest: { ...manifest, version: 'latest' }, files })).rejects.toThrow(/manifest.version/);
  const tools = [{ name: 'parse_clock', description: 'Clock', entry: 'tools\\clock.js' }];
  await expect(invoke(ui, { manifest: { ...manifest, tools },
    files: { ...files, 'tools\\clock.js': 'input => (' } })).rejects.toThrow(/tools\/clock.js/);
  expect(await readdir(root())).toEqual([]);
});

it('normalizes direct portable client imports identically in preview and installed exports', async () => {
  const custom = clientManifest(id, 'Clock', '');
  custom.client!.entry = '.\\client\\entry.mjs';
  const pkg = { format: 'o-agent-plugin-bundle/v2' as const, manifest: custom,
    files: scaffold.files, exportedAt: new Date().toISOString() };
  const manager = server.pluginBundleManager;
  expect(manager.previewUpgrade(pkg).compatible).toBe(true);
  expect(await readdir(root())).toEqual([]);
  await manager.importBundle(pkg);
  const exported = await manager.exportBundle(id);
  expect(exported.manifest.client?.entry).toBe('client/entry.mjs');
  expect(exported.files['client/entry.mjs']).toBe(entry);
  expect(custom.client!.entry).toBe('.\\client\\entry.mjs');
});
