import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { HarnessServerApp } from '../src/app.js';
import type { PluginLifecycleCoordinator } from '../src/plugin-registry/index.js';

let server: HarnessServerApp;
let dir: string;
const base = '/api/v2/plugin-registry';
const id = 'custom.example';
const system = 'core:web-fetch';
const registry = () => server.kernel.services.require<PluginLifecycleCoordinator>('plugins.lifecycle');

async function start() {
  server = new HarnessServerApp({ dataDir: dir, runtimeId: 'test', runtimeName: 'registry',
    runtimeKind: 'local', masterSecret: 'test-only-plugin-registry', authToken: 'registry-test' });
  await server.init();
}

async function restart() {
  await server.shutdown();
  await start();
}

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'registry-'));
  await start();
});
afterEach(async () => {
  vi.restoreAllMocks();
  await server.shutdown();
  await fs.rm(dir, { recursive: true, force: true });
});

async function request(url: string, body?: object, status = 200) {
  const response = await server.app.request(url, { method: body ? 'POST' : 'GET',
    headers: { Authorization: 'Bearer registry-test', 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const raw = await response.text();
  expect(response.status, raw).toBe(status);
  return JSON.parse(raw);
}
const op = (pluginId: string, action: string, args = {}, status = 200) =>
  request(base + '/' + encodeURIComponent(pluginId) + '/operations', { action, ...args }, status);
const install = (version: string) => server.pluginBundleManager.importBundle({
  format: 'o-agent-plugin-bundle/v2', exportedAt: new Date().toISOString(),
  manifest: { id, name: 'Example', description: 'test', version, apiVersion: 2,
    tools: [{ name: 'registry_probe', description: 'probe', entry: 'probe.js' }] },
  files: { 'probe.js': '() => ({ version: "' + version + '" })', [version + '.txt']: version },
});
async function invoke(name: string, args = {}) {
  const lease = server.kernel.acquireLease();
  try {
    return (await lease.invoke(name, args, { taskId: 'test', nodeId: 'local', toolCallId: 'call',
      runtimeId: 'test', workspaceDir: dir })).output;
  } finally { await lease.release(); }
}
const manage = (action: string, args = {}) => invoke('manage_plugin', { action, pluginId: id, ...args });

it('separates native, client and custom items and observes failed kernel setups', async () => {
  await install('1.0.0');
  const systems = (await request(base + '?origin=system')).items;
  expect(systems).toContainEqual(expect.objectContaining({ id: system, kind: 'substrate' }));
  expect(systems).toContainEqual(expect.objectContaining({ id: 'oa.wallpaper', kind: 'client_extension' }));
  expect((await request(base + '?origin=custom&q=example')).items).toMatchObject([{ id, kind: 'bundle' }]);
  await server.kernel.unmountPlugin(system);
  await expect(server.kernel.mountPlugin({ id: system, name: 'broken', setup() { throw Error('setup broke'); } }))
    .rejects.toThrow();
  expect(registry().inspect(system)).toMatchObject({ lifecycle: 'degraded', runtime: { state: 'failed' },
    health: { status: 'error', lastError: expect.stringContaining('setup broke') } });
});

it('reads renderer reports and forks builtin client files without copying renderer trust', async () => {
  const client = 'oa.wallpaper';
  const url = '/api/v2/client-extensions';
  const wallpaper = (await request(url)).extensions.find((e: { id: string }) => e.id === client);
  await request(url + '/' + client + '/report', { clientId: 'test', bootId: 'test', generation: 1,
    source: 'builtin', attemptedRevision: wallpaper.revision, appliedRevision: wallpaper.revision, phase: 'active' });
  expect((await request(base + '/' + client)).plugin.runtime.state).toBe('mounted');
  const { plugin } = await op(client, 'fork');
  const copy = await server.pluginBundleManager.exportBundle(plugin.id);
  expect(copy.files['client/entry.mjs']).toContain('activate');
  expect(copy.manifest.client).toBeUndefined();
  expect(plugin).toMatchObject({ forkOf: client, lifecycle: 'installed', origin: 'custom' });
  await op(client, 'disable');
  expect((await request(url)).extensions.find((e: { id: string }) => e.id === client).enabled).toBe(false);
});

it('uses the current boot of each renderer without hiding failures in other windows', async () => {
  const client = 'oa.wallpaper';
  const url = '/api/v2/client-extensions';
  const { revision } = (await request(url)).extensions.find((e: { id: string }) => e.id === client);
  const report = (clientId: string, bootId: string, phase: string, generation = 1) =>
    request(url + '/' + client + '/report', { clientId, bootId, generation, phase, source: 'builtin',
      attemptedRevision: revision, ...(phase === 'active' ? { appliedRevision: revision } : {}) });
  const state = async () => (await request(base + '/' + client)).plugin.runtime.state;
  await report('first', 'old', 'degraded', 4);
  expect(await state()).toBe('failed');
  await report('first', 'reload', 'active');
  expect(await state()).toBe('mounted');
  await report('first', 'old', 'degraded', 5);
  expect(await state()).toBe('mounted');
  expect(await invoke('manage_client_extension', { action: 'status', id: client })).toMatchObject({
    state: 'mounted', extension: { reports: [{ bootId: 'reload', phase: 'active' }] },
  });
  await report('second', 'own', 'degraded');
  expect(await state()).toBe('failed');
  await report('second', 'own', 'active', 2);
  expect(await state()).toBe('mounted');
});

it('persists lifecycle, rejects stale generations and retains the uninstall tombstone', async () => {
  const { plugin } = await op(system, 'fork', { forkName: 'Copy' });
  expect(plugin).toMatchObject({ origin: 'custom', forkOf: system, lifecycle: 'installed' });
  await op(system, 'disable');
  const { operation } = await op(plugin.id, 'enable', { expectedGeneration: plugin.generation });
  expect(server.kernel.getPluginState(plugin.id)).toBe('mounted');
  const conflict = await op(plugin.id, 'disable', { expectedGeneration: plugin.generation }, 409);
  expect(registry().operation(conflict.operationId)?.status).toBe('failed');
  expect(server.kernel.getPluginState(plugin.id)).toBe('mounted');
  expect((await op(plugin.id, 'disable')).plugin.lifecycle).toBe('disabled');
  expect(server.kernel.getPluginState(plugin.id)).toBe('unmounted');
  expect((await op(plugin.id, 'deprecate')).plugin.lifecycle).toBe('deprecated');
  const last = await op(plugin.id, 'uninstall');
  expect(server.pluginBundleManager.getBundle(plugin.id)).toBeUndefined();
  await restart();
  expect((await request(base + '/' + plugin.id)).plugin).toMatchObject({ lifecycle: 'uninstalled',
    generation: last.operation.resultingGeneration, runtime: { state: 'unmounted' } });
  expect((await request('/api/v2/plugin-operations/' + operation.id)).operation).toEqual(operation);
  expect(server.pluginBundleManager.getBundle(plugin.id)).toBeUndefined();
});

it('restores the original on failed activation and persists both override and restoration', async () => {
  const fork = (await op(system, 'fork', { sourceFiles: { 'notes.txt': 'editable' } })).plugin;
  expect((await server.pluginBundleManager.exportBundle(fork.id)).files['notes.txt']).toBe('editable');
  const pkg = await server.pluginBundleManager.exportBundle(fork.id);
  await server.pluginBundleManager.publishDraft('update', {
    manifest: { ...pkg.manifest, version: '1.1.0',
      tools: [{ name: 'fork_probe', entry: 'probe.js', description: 'probe', sampleInput: {} }] },
    files: { ...pkg.files, 'probe.js': '() => ({ sandbox: true })' },
  });
  const args = { overrideBundleId: fork.id };
  vi.spyOn(server.kernel, 'mountPlugin').mockRejectedValueOnce(Error('replacement failed'));
  const failed = await op(system, 'override', args, 400);
  expect(registry().operation(failed.operationId)?.status).toBe('rolled_back');
  expect(server.kernel.getPluginState(system)).toBe('mounted');
  expect(server.kernel.getPluginState(fork.id)).toBe('unmounted');
  expect(registry().inspect(system)?.hasUserOverride).toBe(false);
  await op(system, 'override', args);
  await restart();
  expect(registry().inspect(system)).toMatchObject({ lifecycle: 'enabled', hasUserOverride: true, ...args });
  expect(server.kernel.getPluginState(system)).toBe('unmounted');
  expect(server.kernel.getPluginState(fork.id)).toBe('mounted');
  expect(await invoke('fork_probe')).toEqual({ sandbox: true });
  await expect(invoke('web_fetch')).rejects.toThrow(/not found/);
  await op(system, 'restore_system');
  await expect(invoke('fork_probe')).rejects.toThrow(/not found/);
  await restart();
  expect(registry().inspect(system)?.hasUserOverride).toBe(false);
  expect(server.kernel.getPluginState(system)).toBe('mounted');
  expect(server.kernel.getPluginState(fork.id)).toBe('unmounted');
});

it('retains all revisions, diffs verified files, and preserves disabled state across upgrades', async () => {
  await install('1.0.0');
  await op(id, 'disable');
  for (let i = 1; i <= 7; i++) await install('1.0.' + i);
  await restart();
  expect(server.pluginBundleManager.getBundle(id)?.enabled).toBe(false);
  expect(registry().inspect(id)).toMatchObject({ lifecycle: 'disabled', desiredVersion: '1.0.7' });
  expect(server.kernel.getPluginState(id)).toBe('unmounted');
  expect((await request(base + '/' + id + '/history')).revisions).toHaveLength(8);
  const diff = await request(base + '/' + id + '/diff?from=1.0.0&to=1.0.7');
  expect(diff.changedFiles).toEqual(expect.arrayContaining([
    { path: '1.0.0.txt', status: 'removed', before: '1.0.0' },
    { path: '1.0.7.txt', status: 'added', after: '1.0.7' },
    expect.objectContaining({ path: 'probe.js', status: 'modified' }),
  ]));
  await op(id, 'rollback', { targetVersion: '1.0.0' });
  expect(server.kernel.getPluginState(id)).toBe('unmounted');
  await op(id, 'enable');
  expect(await invoke('registry_probe')).toEqual({ version: '1.0.0' });
  await op(id, 'uninstall');
  await restart();
  expect(registry().inspect(id)).toMatchObject({ lifecycle: 'uninstalled', version: '1.0.0', revisionCount: 8 });
  await expect(invoke('registry_probe')).rejects.toThrow();
});

it('serializes competing operations and rolls back an unsuccessful binding write', async () => {
  await install('1.0.0');
  const expectedGeneration = registry().require(id).generation;
  const run = () => registry().executeOperation(id, { action: 'disable', expectedGeneration });
  const [first, second] = await Promise.allSettled([run(), run()]);
  expect(first.status).toBe('fulfilled');
  expect(second).toMatchObject({ status: 'rejected', reason: { status: 409 } });
  vi.spyOn(server.store.plugins, 'saveBinding').mockImplementationOnce(() => { throw Error('write failed'); });
  const failed = await op(id, 'enable', {}, 400);
  expect(registry().operation(failed.operationId)?.status).toBe('rolled_back');
  await restart();
  expect(registry().inspect(id)).toMatchObject({ lifecycle: 'disabled', health: { errorCount: 1 } });
  await expect(invoke('registry_probe')).rejects.toThrow();
});

it('routes agent reads and lifecycle mutations through the same registry', async () => {
  await install('1.0.0');
  await install('1.0.1');
  expect(await manage('list')).toMatchObject({ items: expect.arrayContaining([expect.objectContaining({ id: system })]) });
  expect(await manage('inspect')).toMatchObject({ plugin: { id, version: '1.0.1' } });
  expect(await manage('history')).toMatchObject({ revisions: [{ version: '1.0.1' }, { version: '1.0.0' }] });
  await manage('disable');
  await expect(invoke('registry_probe')).rejects.toThrow();
  await manage('enable');
  expect(await invoke('registry_probe')).toEqual({ version: '1.0.1' });
  await manage('rollback', { version: '1.0.0' });
  expect(await invoke('registry_probe')).toEqual({ version: '1.0.0' });
});
