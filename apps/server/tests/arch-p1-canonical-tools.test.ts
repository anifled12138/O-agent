import { mkdtemp, rm, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { HarnessServerApp } from '../src/app.js';
import { prepareNewTool } from '../src/tool-manager-definitions.js';
import { legacyBundleKey, toolSecretKey } from '../src/legacy-tool-import.js';

let root: string;
let app: HarnessServerApp;
async function start() {
  app = new HarnessServerApp({ dataDir: root, runtimeId: 'phase1', runtimeName: 'Phase 1', runtimeKind: 'local',
    masterSecret: 'phase1-test-master-secret' });
  await app.init();
}
async function restart() { await app.shutdown(); await start(); }
beforeEach(async () => { root = await mkdtemp(join(tmpdir(), 'canonical-tools-')); await start(); });
afterEach(async () => { vi.restoreAllMocks(); await app.shutdown(); await rm(root, { recursive: true, force: true }); });
const input = { name: 'canonical_probe', description: 'probe', sourceCode: 'input => ({ value: input.x ?? 1 })' };
const id = 'ext.tool.' + input.name;
async function invoke(args: Record<string, unknown> = {}, name = input.name) {
  const lease = app.kernel.acquireLease();
  try { return (await lease.invoke(name, args, { taskId: 'test', nodeId: 'n', toolCallId: 'c', runtimeId: 'r', workspaceDir: root })).output; }
  finally { await lease.release(); }
}

it('publishes HTTP writes immediately and never writes or reads legacy records for execution', async () => {
  vi.spyOn(app.store, 'saveCustomTool').mockImplementation(() => { throw Error('Legacy write'); });
  vi.spyOn(app.store, 'getCustomTool').mockImplementation(() => { throw Error('Legacy read'); });
  const response = await app.app.request('/api/v2/tools/create', { method: 'POST',
    headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...input, asBundle: false }) });
  expect(response.status).toBe(200);
  const { tool } = await response.json() as { tool: { id: string; version: string } };
  expect(app.pluginBundleManager.getBundle(id)?.version).toBe(tool.version);
  const updated = await app.toolManager.updateTool(tool.id, { sourceCode: '() => ({ value: 2 })' });
  expect(app.kernel.listActiveCapabilities().find(c => c.id === tool.id)?.digest).toBe(updated.tool.digest);
  expect(await invoke()).toEqual({ value: 2 });
  await app.toolManager.setEnabled(tool.id, false);
  await expect(invoke()).rejects.toThrow();
  await restart();
  expect(app.store.listCustomTools()).toEqual([]);
  await expect(invoke()).rejects.toThrow();
  await app.toolManager.setEnabled(tool.id, true);
  expect(await invoke()).toEqual({ value: 2 });
});

it.each(['persistence', 'activation'])('restores the selected revision after %s failure', async failure => {
  const { tool } = await app.toolManager.createTool(input);
  if (failure === 'persistence') vi.spyOn(app.store.plugins, 'mark').mockImplementationOnce(() => { throw Error('injected'); });
  else vi.spyOn(app.kernel, 'mountPlugin').mockRejectedValueOnce(Error('injected'));
  await expect(app.toolManager.updateTool(tool.id, { sourceCode: '() => ({ value: 2 })' })).rejects.toThrow('injected');
  expect(app.pluginBundleManager.getBundle(id)?.version).toBe(tool.version);
  expect(await invoke()).toEqual({ value: 1 });
  await restart();
  expect(await invoke()).toEqual({ value: 1 });
  expect(app.store.listCustomTools()).toEqual([]);
});

it('binds encrypted settings to exact code and permissions across updates and restart', async () => {
  const sourceCode = '(input, broker) => ({ value: input.check ? broker.secret.get("key").length : 0 })';
  const { tool } = await app.toolManager.createTool({ ...input, tier: 'L3_RELEASE', sourceCode,
    permissions: { secretNames: ['key'], fsReadPaths: ['docs'] } });
  await app.toolManager.setSecret(tool.id, 'key', 'test-private');
  expect(await invoke({ check: true })).toEqual({ value: 12 });
  await app.toolManager.updateTool(tool.id, { sourceCode: sourceCode + ' ' });
  expect(app.pluginBundleManager.getSettings(id).secretHints.key.configured).toBe(false);
  await expect(invoke({ check: true })).rejects.toThrow();
  await app.toolManager.setSecret(tool.id, 'key', 'test-private');
  await app.toolManager.updateTool(tool.id, { permissions: { fsReadPaths: [] } });
  await restart();
  await expect(invoke({ check: true })).rejects.toThrow();
  await app.toolManager.setSecret(tool.id, 'key', 'test-private');
  expect(await invoke({ check: true })).toEqual({ value: 12 });
  expect(JSON.stringify(app.store.plugins.settings(id))).not.toContain('test-private');
  expect(app.store.listCustomTools()).toEqual([]);
});

it('upgrades already-converted grants once and works after historical rows and keys are removed', async () => {
  const sourceCode = '(input, broker) => ({ value: input.check ? broker.secret.get("key").length : 0 })';
  const original = prepareNewTool(app.kernel, app.store, { ...input, tier: 'L3_RELEASE', sourceCode,
    permissions: { secretNames: ['key'] } });
  original.id = 'historical_tool';
  app.store.saveCustomTool(original);
  const encrypted = app.vault.encrypt('old-secret');
  const key = toolSecretKey(original.id, sourceCode, original.permissions, 'key');
  app.store.setSetting(key, encrypted);
  // Simulate the old converter: archive exists, marker exists, grants still live in the legacy vault keys.
  await app.pluginBundleManager.importBundle({ format: 'o-agent-plugin-bundle/v2', exportedAt: new Date().toISOString(),
    manifest: { id, name: input.name, version: original.version, description: 'historical', tools: [{ name: input.name,
      description: input.description, entry: 'main.js', tier: 'L3_RELEASE', permissions: original.permissions }] },
    files: { 'main.js': sourceCode } });
  app.store.setSetting(legacyBundleKey(original.id), id);
  await restart();
  app.store.deleteCustomTool(original.id);
  app.store.setSetting(key, '');
  expect(await invoke({ check: true })).toEqual({ value: 10 });
  await restart();
  expect(await invoke({ check: true })).toEqual({ value: 10 });
});

it('keeps authoring samples isolated and commits staged tools without replaying samples', async () => {
  await writeFile(join(root, 'counter.txt'), '0');
  const writer = { ...input, tier: 'L3_RELEASE' as const, workspaceDir: root,
    permissions: { fsReadPaths: ['.'], fsWritePaths: ['.'] }, sourceCode: `async (input, broker) => {
      const value = Number(await broker.fs.read('counter.txt')) + 1;
      await broker.fs.write('counter.txt', String(value)); return { value };
    }` };
  const { tool } = await app.toolManager.createTool(writer);
  expect(await readFile(join(root, 'counter.txt'), 'utf8')).toBe('0');
  expect(await invoke()).toEqual({ value: 1 });
  await app.toolManager.testTool(tool.id, { workspaceDir: root });
  expect(await readFile(join(root, 'counter.txt'), 'utf8')).toBe('1');
  const staged = { name: 'branch_no_replay', sourceCode: '() => { throw Error("sample replayed") }' };
  await app.pluginBundleManager.commitStagedTools([staged], () => {
    expect(app.kernel.listActiveCapabilities().some(c => c.name === staged.name)).toBe(false);
    app.store.setSetting('test_branch_committed', true);
  });
  expect(app.kernel.listActiveCapabilities().some(c => c.name === staged.name)).toBe(true);
  expect(app.store.listCustomTools()).toEqual([]);
  await restart();
  expect(app.store.getSetting('test_branch_committed', false)).toBe(true);
  await expect(invoke({}, staged.name)).rejects.toThrow('sample replayed');
});

it('rolls back a staged batch on metadata or mount failure and rejects same-name conflicts', async () => {
  const committed = vi.fn(() => { app.store.setSetting('test_branch_committed', true); throw Error('metadata failure'); });
  await expect(app.pluginBundleManager.commitStagedTools([input], committed)).rejects.toThrow('metadata failure');
  expect(app.store.getSetting('test_branch_committed', false)).toBe(false);
  await expect(invoke()).rejects.toThrow();
  vi.spyOn(app.kernel, 'mountPlugin').mockRejectedValueOnce(Error('mount failure'));
  await expect(app.pluginBundleManager.commitStagedTools([input], committed)).rejects.toThrow('mount failure');
  expect(committed).toHaveBeenCalledTimes(1);
  await restart();
  await expect(invoke()).rejects.toThrow();
  await app.pluginBundleManager.commitStagedTools([input], () => app.store.setSetting('test_branch_committed', true));
  await expect(app.toolManager.createTool(input)).rejects.toThrow();
  expect(await invoke()).toEqual({ value: 1 });
  expect(app.store.listCustomTools()).toEqual([]);
});
