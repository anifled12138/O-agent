import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { auditCapabilitySource } from '@harness/sandbox';
import { HarnessServerApp } from '../src/app.js';
import type { PluginLifecycleCoordinator } from '../src/plugin-registry/index.js';
import { renderUiOutput } from '../src/plugins/portable-ui-artifact.js';

let server: HarnessServerApp;
let dir: string;
const system = 'core:ui-artifacts';
const registry = () => server.kernel.services.require<PluginLifecycleCoordinator>('plugins.lifecycle');
async function start() {
  server = new HarnessServerApp({ dataDir: dir, runtimeId: 'v38', runtimeName: 'v38',
    runtimeKind: 'local', masterSecret: 'v38-test-secret', authToken: 'v38-test-token' });
  await server.init();
}
async function restart() { await server.shutdown(); await start(); }
beforeEach(async () => { dir = await fs.mkdtemp(path.join(os.tmpdir(), 'v38-')); await start(); });
afterEach(async () => {
  vi.restoreAllMocks();
  await server.shutdown();
  await fs.rm(dir, { recursive: true, force: true });
});
async function invoke(args: Record<string, unknown>) {
  const lease = server.kernel.acquireLease();
  try {
    return (await lease.invoke('render_ui', args, { taskId: 'test', nodeId: 'local', toolCallId: 'call',
      runtimeId: 'v38', workspaceDir: dir })).output;
  } finally { await lease.release(); }
}

it('uses independent system versions and source digests consistently, with a legacy fallback', () => {
  const item = registry().require(system);
  expect(item.version).toBe('1.0.0');
  expect(registry().history(system)[0]).toMatchObject({ version: '1.0.0', digestSha256: item.runtime.appliedDigest });
  expect(registry().history('core:web-fetch')[0].version).toBe('1.0.0');
  expect(registry().require('core:web-search').version).toBe(process.env.O_AGENT_ENGINE_VERSION ?? '2.3.0');
  server.pluginCenter.registerSpec({ id: 'test:portable', name: 'Portable', description: 'Independent',
    category: 'runtime', version: '3.2.1', defaultEnabled: false, tools: [],
    portableSource: { files: { 'source.js': '() => ({ value: 1 })' } },
    factory: () => ({ id: 'test:portable', name: 'Portable', setup() {} }) });
  expect(registry().require('test:portable').version).toBe('3.2.1');
  const first = registry().history('test:portable')[0];
  const source = registry().getPortableSource('test:portable')!;
  source.files['source.js'] = 'mutated';
  expect(registry().history('test:portable')[0]).toEqual(first);
  server.pluginCenter.registerSpec({ id: 'test:portable', name: 'Portable', description: 'Independent',
    category: 'runtime', version: '3.2.1', defaultEnabled: false, tools: [],
    portableSource: { files: { 'source.js': '() => ({ value: 2 })' } },
    factory: () => ({ id: 'test:portable', name: 'Portable', setup() {} }) });
  expect(registry().history('test:portable')[0].digestSha256).not.toBe(first.digestSha256);
  expect(() => server.pluginCenter.registerSpec({ id: 'test:invalid', name: 'Invalid', description: '',
    category: 'runtime', version: '01.0.0', defaultEnabled: false, tools: [],
    factory: () => ({ id: 'test:invalid', name: 'Invalid', setup() {} }) })).toThrow(/SemVer/);
});

it('forks real UI source and its exact contract without mounting a duplicate tool', async () => {
  const original = server.kernel.listActiveCapabilities().find(c => c.name === 'render_ui')!;
  const before = server.kernel.listActiveCapabilities().map(c => c.id);
  const { plugin } = await registry().executeOperation(system, { action: 'fork', sourceFiles: { 'origin.json': 'forged' } });
  const { rec, files } = await server.pluginBundleManager.checkedBundle(plugin.id);
  expect(server.kernel.listActiveCapabilities().map(c => c.id)).toEqual(before);
  expect(rec.manifest.tools).toHaveLength(1);
  expect(rec.manifest.tools![0]).toMatchObject({ name: original.name, description: original.description,
    inputSchema: original.inputSchema, effectClass: original.effectClass, permissions: original.permissions });
  expect(files['tools/render-ui.js']).toContain('uiArtifact');
  expect(JSON.parse(String(files['origin.json']))).toMatchObject({ id: system, version: '1.0.0' });
  expect(auditCapabilitySource(String(files['tools/render-ui.js']), 'L3_RELEASE').passed).toBe(true);
  await expect(registry().executeOperation(plugin.id, { action: 'enable' })).rejects.toThrow(/Duplicate capability/);
  expect(server.kernel.getPluginState(system)).toBe('mounted');
  expect(server.kernel.getPluginState(plugin.id)).toBe('unmounted');
});

it('executes edited source, persists overrides, diffs archives, rolls back and restores the native plugin', async () => {
  const { plugin } = await registry().executeOperation(system, { action: 'fork' });
  const pkg = await server.pluginBundleManager.exportBundle(plugin.id);
  const code = 'args => ({ ok: true, uiArtifact: { title: "Custom", html: String(args.html), height: 340 } })';
  await server.pluginBundleManager.publishDraft('update', { manifest: { ...pkg.manifest, version: '1.1.0' },
    files: { ...pkg.files, 'tools/render-ui.js': code } });
  const diff = await registry().diff(plugin.id, '1.0.0', '1.1.0');
  expect(diff.changedFiles).toContainEqual({ path: 'tools/render-ui.js', status: 'modified',
    before: pkg.files['tools/render-ui.js'], after: code });
  await registry().executeOperation(system, { action: 'override', overrideBundleId: plugin.id });
  const args = { title: 'Original', html: '<p>Real output</p>' };
  expect(await invoke(args)).toMatchObject({ uiArtifact: { title: 'Custom' } });
  expect(server.kernel.getPluginState(system)).toBe('unmounted');
  await restart();
  expect(registry().require(system)).toMatchObject({ appliedVersion: '1.1.0', overrideBundleId: plugin.id,
    lifecycle: 'enabled' });
  expect(await invoke(args)).toMatchObject({ uiArtifact: { title: 'Custom' } });
  expect(await registry().diff(plugin.id, '1.0.0', '1.1.0')).toEqual(diff);
  await registry().executeOperation(system, { action: 'rollback', targetVersion: '1.0.0' });
  expect(await invoke(args)).toEqual(renderUiOutput(args));
  await registry().executeOperation(system, { action: 'restore_system' });
  await restart();
  expect(registry().require(system)).toMatchObject({ version: '1.0.0', appliedVersion: '1.0.0', hasUserOverride: false });
  expect(server.kernel.listActiveCapabilities().find(c => c.name === 'render_ui')?.id).toBe('core.render_ui');
  expect(server.kernel.getPluginState(plugin.id)).toBe('unmounted');
});

it('compensates failed binding persistence and keeps permission escalation rollback gated', async () => {
  const { plugin } = await registry().executeOperation(system, { action: 'fork' });
  vi.spyOn(server.store.plugins, 'saveBinding').mockImplementationOnce(() => { throw Error('binding write failed'); });
  await expect(registry().executeOperation(system, { action: 'override', overrideBundleId: plugin.id }))
    .rejects.toThrow(/binding write failed/);
  expect(server.kernel.getPluginState(system)).toBe('mounted');
  expect(server.kernel.getPluginState(plugin.id)).toBe('unmounted');
  await restart();
  expect(registry().require(system).hasUserOverride).toBe(false);
  const pkg = await server.pluginBundleManager.exportBundle(plugin.id);
  await server.pluginBundleManager.publishDraft('update', { manifest: { ...pkg.manifest, version: '1.1.0',
    tools: pkg.manifest.tools!.map(t => ({ ...t, permissions: { ...t.permissions, fsReadPaths: [] } })) }, files: pkg.files });
  await registry().executeOperation(system, { action: 'override', overrideBundleId: plugin.id });
  await expect(registry().executeOperation(system, { action: 'rollback', targetVersion: '1.0.0' }))
    .rejects.toThrow(/permission approval/);
  expect((await server.pluginBundleManager.checkedBundle(plugin.id)).rec.manifest.version).toBe('1.1.0');
  expect(await invoke({ title: 'Retained', html: '<p>Retained</p>' })).toMatchObject({ uiArtifact: { title: 'Retained' } });
});

it('preserves wallpaper files without copying renderer trust and rejects nonexistent source revisions', async () => {
  await registry().refresh();
  const { plugin } = await registry().executeOperation('oa.wallpaper', { action: 'fork' });
  const pkg = await server.pluginBundleManager.exportBundle(plugin.id);
  expect(pkg.files['client/entry.mjs']).toContain('activate');
  expect(pkg.manifest.client).toBeUndefined();
  expect((await registry().diff('oa.wallpaper', '1.0.0', '1.0.0')).changedFiles).toEqual([]);
  await expect(registry().diff(system, 'missing', '1.0.0')).rejects.toThrow('Revision not found');
});

it('leaves no fork archive after a failed source audit and rejects weakened effect declarations', async () => {
  const ids = server.store.plugins.pluginIds();
  await expect(registry().executeOperation(system, { action: 'fork',
    sourceFiles: { 'tools/render-ui.js': '() => process.env' } })).rejects.toThrow();
  expect(server.store.plugins.pluginIds()).toEqual(ids);
  expect(server.kernel.getPluginState(system)).toBe('mounted');
  const { plugin } = await registry().executeOperation(system, { action: 'fork' });
  const pkg = await server.pluginBundleManager.exportBundle(plugin.id);
  await expect(server.pluginBundleManager.publishDraft('update', {
    manifest: { ...pkg.manifest, version: '1.1.0', tools: pkg.manifest.tools!.map(t => ({ ...t,
      effectClass: 'read_only', permissions: { ...t.permissions, fsWritePaths: ['.'] } })) }, files: pkg.files,
  })).rejects.toThrow(/effectClass/);
  expect((await server.pluginBundleManager.checkedBundle(plugin.id)).rec.manifest.version).toBe('1.0.0');
});
