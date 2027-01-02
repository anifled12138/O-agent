import { computeDigest } from '@harness/protocol';
import { prepareNewTool } from '../src/tool-manager-definitions.js';
import { toolSecretKey } from '../src/legacy-tool-import.js';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { MockModelClient } from '@harness/provider';
import { HarnessServerApp } from '../src/app.js';
import { runRealAgentTurn } from '../src/agent-runner.js';

const api = '/api/v2/plugin-bundles';
const migrate = api + '/migrate-legacy-tools';
const script = { name: 'r3_double', description: '计算两倍', sampleInput: { x: 3 },
  sourceCode: 'input => ({ value: input.x * 2 })' };
const id = 'ext.tool.' + script.name;
const source = api + '/' + id + '/source';
let dataDir: string;
let server: HarnessServerApp;

async function start() {
  server = new HarnessServerApp({ dataDir, runtimeId: 'r3', runtimeName: 'R3',
    runtimeKind: 'local', masterSecret: 'test-only-unified-plugins' });
  await server.init();
}
async function restart() {
  await server.shutdown();
  await start();
}
beforeEach(async () => {
  dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'harness-r3-'));
  await start();
});
afterEach(async () => {
  vi.restoreAllMocks();
  await server.shutdown();
  await fs.rm(dataDir, { recursive: true, force: true });
});

async function request(url: string, body?: unknown, status = 200) {
  const response = await server.app.request(url, { method: body ? 'POST' : 'GET',
    headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const text = await response.text();
  expect(response.status, text).toBe(status);
  return JSON.parse(text);
}

async function invoke(name = script.name, args: Record<string, unknown> = script.sampleInput) {
  const lease = server.kernel.acquireLease();
  try {
    return (await lease.invoke(name, args, { taskId: 'task', nodeId: 'local', toolCallId: 'call',
      runtimeId: 'r3', workspaceDir: dataDir })).output;
  } finally { await lease.release(); }
}
const manage = (action: string, args = {}) => invoke('manage_plugin', { action, ...args });

function legacy(input: Parameters<typeof prepareNewTool>[2] = script) {
  const tool = prepareNewTool(server.kernel, server.store, input);
  tool.id = 'legacy_' + tool.name;
  server.store.saveCustomTool(tool);
  return tool;
}

it('converts a live tool exactly once, preserves grants and reads the verified portable source after restart', async () => {
  const tool = legacy({ ...script, tier: 'L3_RELEASE',
    permissions: { fsReadPaths: ['docs'], fsWritePaths: ['out'], secretNames: ['key'], timeoutMs: 2400 },
    sourceCode: '(input, broker) => ({ value: input.check ? broker.secret.get("key").length : input.x * 2 })' });
  server.store.setSetting(toolSecretKey(tool.id, tool.sourceCode, tool.permissions, 'key'), server.vault.encrypt('fixture-private'));
  const first = await request(migrate, {});
  expect(first).toMatchObject({ ok: true, migrated: 1, skipped: 0,
    bundles: [{ id, version: tool.version, tools: [script.name], lifecycleState: 'mounted' }] });
  expect(server.store.getCustomTool(tool.id)).toEqual(tool);
  expect(server.kernel.listActiveCapabilities().filter(c => c.name === tool.name)).toMatchObject([
    { id: 'bundle.' + id + '.' + tool.name, permissions: tool.permissions, tier: tool.tier },
  ]);
  expect(await invoke()).toEqual({ value: 6 });
  const pkg = await request(source);
  expect(pkg).toMatchObject({ manifest: { id, apiVersion: 2, version: tool.version, tools: [
    { name: tool.name, description: tool.description, sampleInput: tool.sampleInput, entry: 'tools/main.js', tier: tool.tier, permissions: tool.permissions },
  ] }, files: { 'tools/main.js': tool.sourceCode } });
  expect(JSON.stringify(pkg)).not.toContain('fixture-private');
  await restart();
  expect(server.store.getSetting('legacy_custom_tools_migrated', false)).toBe(true);
  expect(await request(source)).toEqual(pkg);
  expect(await invoke(script.name, { check: true })).toEqual({ value: 15 });
  expect(await request(migrate, {})).toMatchObject({ migrated: 0, skipped: 1 });
  expect(server.pluginBundleManager.lifecycle(id)).toMatchObject({ activeVersion: tool.version,
    versions: [{ version: tool.version, status: 'active', isActive: true, digestSha256: expect.stringMatching(/^[a-f0-9]{64}$/) }] });
  await server.pluginBundleManager.toggleBundle(id, false);
  expect(server.pluginBundleManager.getBundle(id)?.enabled).toBe(false);
  await expect(invoke()).rejects.toThrow(/not found/);
});

it('auto-migrates newly saved legacy tools on boot without re-enabling disabled or deleted plugins', async () => {
  const tool = legacy();
  const off = legacy({ ...script, name: 'r3_disabled' });
  server.store.saveCustomTool({ ...off, enabled: false });
  await restart();
  expect(server.store.getCustomTool(tool.id)?.enabled).toBe(true);
  expect(await invoke()).toEqual({ value: 6 });
  expect(server.pluginBundleManager.getBundle('ext.tool.r3_disabled')).toMatchObject({
    enabled: false, lifecycleState: 'unmounted',
  });
  await expect(invoke('r3_disabled')).rejects.toThrow();
  await server.pluginBundleManager.deleteBundle(id);
  await restart();
  expect(server.pluginBundleManager.getBundle(id)).toBeUndefined();
  await expect(invoke()).rejects.toThrow();
});

it('leaves interrupted migration unmounted and retries the same archive safely', async () => {
  const tool = legacy();
  vi.spyOn(server.store.plugins, 'saveSettings').mockImplementationOnce(() => { throw new Error('injected'); });
  expect((await request(migrate, {}, 400)).error).toContain('injected');
  expect(server.store.getCustomTool(tool.id)).toEqual(tool);
  expect(server.store.getSetting('legacy_custom_tools_migrated', true)).toBe(false);
  expect(server.kernel.getPluginState(id)).toBe('unmounted');
  await expect(invoke()).rejects.toThrow();
  const results = await Promise.all([request(migrate, {}), request(migrate, {})]);
  expect(results.map(r => r.migrated).sort()).toEqual([0, 1]);
  expect(server.pluginBundleManager.lifecycle(id).versions).toHaveLength(1);
  expect(await invoke()).toEqual({ value: 6 });
});

it('retains the verified L2 tier and pure execution on restart without promoting edited code', async () => {
  const { tool } = await server.toolManager.createTool(script);
  const { tool: capsule } = await server.toolManager.promoteTool(tool.id, { assertions: [
    { input: { x: 2 }, expected: { value: 4 } }, { input: { x: 3 }, expected: { value: 6 } },
  ] });
  await request(migrate, {});
  await restart();
  expect((await request(source)).manifest.tools[0].tier).toBe('L2_CAPSULE');
  const active = () => server.kernel.listActiveCapabilities().find(c => c.name === script.name);
  expect(active()).toMatchObject({ version: capsule.version, tier: 'L2_CAPSULE', permissions: capsule.permissions });
  expect(await invoke()).toEqual({ value: 6 });
  await manage('update', { id, sourceCode: 'input => ({ value: input.x })' });
  expect(active()?.tier).toBe('L1_FRAGMENT');
  await manage('rollback', { id, version: capsule.version });
  expect(active()?.tier).toBe('L2_CAPSULE');
  expect(await invoke()).toEqual({ value: 6 });
});

it('skips an existing bundle ID and preserves the installed script when an old row is restored', async () => {
  const tool = legacy();
  await manage('create', { ...script, sourceCode: '() => ({ selected: true })' });
  await restart();
  expect(await request(migrate, {})).toMatchObject({ migrated: 0, skipped: 1 });
  expect(server.store.getCustomTool(tool.id)?.enabled).toBe(true);
  expect(server.pluginBundleManager.lifecycle(id).versions).toHaveLength(1);
  expect(await invoke()).toEqual({ selected: true });
});

it('manages single scripts through the kernel, including verified updates, failed swaps, rollback and toggle', async () => {
  vi.spyOn(server.kernel, 'mountPlugin').mockRejectedValueOnce(new Error('first mount failed'));
  await expect(manage('create', script)).rejects.toThrow(/first mount failed/);
  expect(server.pluginBundleManager.getBundle(id)).toBeUndefined();
  await expect(invoke()).rejects.toThrow();
  expect(await manage('create', script)).toMatchObject({ ok: true, bundle: { id, version: '1.0.0' } });
  expect(await invoke()).toEqual({ value: 6 });
  expect(await manage('list')).toMatchObject({ bundles: [{ id, tools: [script.name], version: '1.0.0' }] });
  await expect(manage('create', script)).rejects.toThrow();
  await expect(manage('update', { id, sourceCode: '() => process.env' })).rejects.toThrow(/审计/);
  await expect(manage('update', { id, sourceCode: '() => { throw new Error("sample") }' })).rejects.toThrow();
  expect(server.pluginBundleManager.lifecycle(id).versions).toHaveLength(1);
  await manage('update', { id, sourceCode: 'input => ({ value: input.x * 3 })' });
  expect(await invoke()).toEqual({ value: 9 });
  expect(await manage('inspect', { pluginId: id })).toMatchObject({ bundle: { version: '1.0.1', tools: [script.name] },
    summary: { versions: [{ version: '1.0.1', status: 'active' }, { version: '1.0.0', status: 'archived' }] } });
  vi.spyOn(server.kernel, 'mountPlugin').mockRejectedValueOnce(new Error('injected'));
  await expect(manage('update', { id, ...script })).rejects.toThrow(/injected/);
  expect(await invoke()).toEqual({ value: 9 });
  await manage('rollback', { id, version: '1.0.0' });
  expect(await invoke()).toEqual({ value: 6 });
  await manage('toggle', { id, enabled: false });
  await restart();
  await expect(invoke()).rejects.toThrow();
  await manage('toggle', { id, enabled: true });
  expect(await invoke()).toEqual({ value: 6 });
  expect(server.store.listCustomTools()).toEqual([]);
});

it('probes all tools in multi-file bundles and does not self-approve permission escalation', async () => {
  const manifest = { id, name: 'Two tools', version: '1.0.0', description: 'test',
    tools: [script.name, 'r3_other'].map(name => ({ name, description: name, entry: name + '.js', sampleInput: { x: 2 } })) };
  const files = { 'r3_double.js': script.sourceCode, 'r3_other.js': '() => { throw new Error("probe") }' };
  await expect(manage('create', { manifest, files })).rejects.toThrow();
  expect(server.store.plugins.versions(id)).toHaveLength(0);
  files['r3_other.js'] = '() => ({ other: true })';
  await manage('create', { manifest, files });
  expect(await invoke('r3_other')).toEqual({ other: true });
  await manage('update', { id, files: { 'r3_double.js': 'input => ({ value: input.x })' } });
  expect(await invoke()).toEqual({ value: 3 });
  expect(await invoke('r3_other')).toEqual({ other: true });
  const elevated = { ...manifest, version: '2.0.0', tools: manifest.tools.map(t => ({ ...t, tier: 'L3_RELEASE' })) };
  expect(await manage('update', { manifest: elevated, files })).toMatchObject({ ok: false, status: 'pending_approval' });
  expect(await invoke()).toEqual({ value: 3 });
  expect(server.pluginBundleManager.lifecycle(id).pendingUpgrade?.version).toBe('2.0.0');
});

it('creates directly as a bundle and refuses missing or tampered source archives', async () => {
  const { bundle } = await request('/api/v2/tools/create', { ...script, asBundle: true });
  expect(bundle.id).toBe(id);
  expect(server.store.listCustomTools()).toEqual([]);
  expect(await invoke()).toEqual({ value: 6 });
  await request(api + '/missing/source', undefined, 404);
  await fs.writeFile(path.join(bundle.sourceDir, 'tools', 'main.js'), 'changed');
  expect((await request(source, undefined, 400)).error).toContain('SHA-256');
});

it('keeps bootstrap tools callable and removes their schemas from the first server model request', async () => {
  const names = ['manage_plugin', 'create_tool', 'inspect_tool', 'update_tool', 'promote_tool', 'save_skill', 'register_automation'];
  const caps = server.kernel.listActiveCapabilities();
  for (const name of names) expect(caps.find(c => c.name === name)?.exposure).toBe('deferred');
  expect(caps.find(c => c.name === 'manage_plugin')?.effectClass).toBe('compensatable');
  const { session } = await request('/api/v2/sessions', { title: 'deferred' });
  const requests: string[][] = [];
  await runRealAgentTurn({
    session: server.store.getSession(session.id)!, userContent: 'list files', kernel: server.kernel,
    store: server.store, bootstrap: server.bootstrap, toolManager: server.toolManager, hooks: server.runtimeHooks,
    approvalBroker: server.approvalBroker, signal: new AbortController().signal, emit: () => {},
    modelClient: new MockModelClient(({ tools }, index) => {
      requests.push((tools ?? []).map(t => t.name));
      return { content: index ? 'done' : '', model: 'mock', latencyMs: 0, finishReason: index ? 'stop' : 'tool_calls',
        toolCalls: index ? [] : [{ name: 'list_files', arguments: { path: '.' }, id: 'list' }],
        usage: { totalTokens: 100, promptTokens: 80, completionTokens: 20, cachedPromptTokens: 0 } };
    }),
  });
  expect(requests[0]).toContain('read_file');
  expect(requests[0]).toContain('glob_files');
  expect(requests[0].filter(name => names.includes(name))).toEqual([]);
});
