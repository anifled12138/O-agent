import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { MockModelClient } from '@harness/provider';
import { HarnessServerApp } from '../src/app.js';
import { runRealAgentTurn } from '../src/agent-runner.js';
import type { HeartbeatEngine } from '../src/heartbeat.js';

let root: string;
let server: HarnessServerApp;
async function start() {
  server = new HarnessServerApp({ dataDir: root, runtimeId: 'local', runtimeName: 'test',
    runtimeKind: 'local', masterSecret: 'test-self-ops' });
  await server.init();
}
async function restart() {
  await server.shutdown();
  await start();
}
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'v7-ops-'));
  await start();
});
afterEach(async () => {
  vi.restoreAllMocks();
  await server.shutdown();
  await rm(root, { recursive: true, force: true });
});

async function invoke(name: string, args = {}) {
  const lease = server.kernel.acquireLease();
  try {
    return (await lease.invoke(name, args, { workspaceDir: root, taskId: 'test', nodeId: 'local',
      runtimeId: 'local', toolCallId: name })).output;
  } finally { await lease.release(); }
}

const usage = { promptTokens: 1, completionTokens: 1, totalTokens: 2, cachedPromptTokens: 0 };
async function chat(calls: { name: string; arguments: Record<string, unknown> }[]) {
  const response = await server.app.request('/api/v2/sessions', { method: 'POST',
    headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ workspaceDir: join(root, 'workspace') }) });
  const { session } = await response.json() as { session: { id: string } };
  const prompts: { tools: string[]; content: string }[] = [];
  const modelClient = new MockModelClient(({ messages, tools }, index) => {
    prompts.push({ tools: tools?.map(t => t.name) ?? [], content: messages.map(m => m.content).join('\n') });
    const call = calls[index];
    return { content: call ? '' : 'done', model: 'mock', latencyMs: 0, finishReason: call ? 'tool_calls' : 'stop',
      toolCalls: call ? [{ id: session.id + index, ...call }] : [], usage };
  });
  const result = await runRealAgentTurn({ session: server.store.getSession(session.id)!, userContent: '检查工具',
    kernel: server.kernel, modelClient, store: server.store, bootstrap: server.bootstrap, toolManager: server.toolManager,
    approvalBroker: server.approvalBroker, hooks: server.runtimeHooks, interactionBroker: server.interactionBroker,
    signal: new AbortController().signal, emit() {} });
  return { prompts, calls: server.store.runtime.listToolInvocationsByRun(result.run!.id) };
}

it('keeps the nine initial tools and activates the deferred tools through bilingual searches', async () => {
  const names = ['manage_heartbeat', 'diagnose_capabilities', 'heal_capability'];
  const { prompts } = await chat(['巡检', '工具诊断', 'self-heal'].map(query => ({ name: 'tool_search', arguments: { query } })));
  expect(prompts[0].tools).toEqual(['read_file', 'write_file', 'edit_file', 'glob_files', 'grep_search',
    'run_command', 'manage_process', 'ask_user', 'tool_search']);
  expect(prompts.at(-1)?.tools).toEqual(expect.arrayContaining(names));
  for (const name of names) {
    expect(server.kernel.listActiveCapabilities().find(c => c.name === name)?.exposure).toBe('deferred');
    expect(await invoke('tool_search', { query: name })).toMatchObject({ activated: [name] });
  }
});

async function status() {
  const response = await server.app.request('/api/v2/ops/heartbeat');
  expect(response.status).toBe(200);
  return await response.json() as ReturnType<HeartbeatEngine['status']>;
}

it('shares HTTP heartbeat state, preserves checklist bytes, rejects invalid updates and persists a manual pulse', async () => {
  const manage = (action: string, args = {}) => invoke('manage_heartbeat', { action, ...args });
  const initial = await status();
  expect(await manage('inspect')).toEqual(initial);
  const config = { enabled: true, intervalMinutes: 15, activeHoursEnabled: true, activeStart: '09:00',
    activeEnd: '22:00', timezone: 'Asia/Hong_Kong', suppressOk: true, autoConsolidateMemory: false, workspaceDir: root };
  const { calls } = await chat([{ name: 'tool_search', arguments: { query: 'manage_heartbeat' } },
    { name: 'manage_heartbeat', arguments: { action: 'configure', ...config } }]);
  expect(calls.map(c => c.status)).toEqual(['done', 'done']);
  expect(await manage('configure', { intervalMinutes: 15 })).toEqual({ config });
  for (const invalid of [{ intervalMinutes: 0 }, { activeStart: '9:00' }, { timezone: 'invalid/zone' }, { workspaceDir: '.' }])
    expect(await manage('configure', invalid)).toMatchObject({ ok: false });
  expect((await status()).config).toEqual(config);
  const content = '- [ ] 巡检仓库';
  await manage('update_checklist', { content });
  expect(await readFile(initial.checklistPath, 'utf8')).toBe(initial.checklist + content);
  await manage('update_checklist', { content: '- [ ] 检查后台任务' });
  const checklist = initial.checklist + content + '\n- [ ] 检查后台任务';
  const model = new MockModelClient(({ messages }) => {
    expect(messages.at(-1)?.content).toContain(checklist);
    return { content: 'HEARTBEAT_OK', toolCalls: [], model: 'mock', latencyMs: 0, finishReason: 'stop', usage };
  });
  vi.spyOn(server as unknown as { resolveModelClient(): MockModelClient }, 'resolveModelClient').mockReturnValue(model);
  const { run } = await manage('run_now');
  expect(run).toMatchObject({ triggeredBy: 'manual', outcome: 'ok', suppressed: true });
  const state = await status();
  expect(state).toMatchObject({ config, checklist, nextRunAt: expect.any(String) });
  expect(state.runs[0]).toEqual(run);
  await restart();
  expect(await status()).toEqual(state);
  await manage('update_checklist', { mode: 'replace', content: '# 已清空' });
  expect((await status()).checklist).toBe('# 已清空');
});

const toolName = 'repair_probe';
const failedInput = { bad: true };
const broken = 'input => { if (input.bad) throw new Error("bad input token=private123"); return { value: 1 } }';
const fixed = 'input => ({ value: input.bad ? 2 : 1 })';
const heal = (args: object) => invoke('heal_capability', { toolName, action: 'patch', ...args });

it('tracks real failures per run, hints once, rejects unsafe or regressing drafts and repairs through migration', async () => {
  const { tool } = await server.toolManager.createTool({ name: toolName, description: 'probe',
    sampleInput: { bad: false }, sourceCode: broken });
  const call = { name: toolName, arguments: failedInput };
  const { prompts, calls } = await chat([{ name: 'tool_search', arguments: { query: toolName } }, call, call]);
  expect(calls.map(c => c.status)).toEqual(['done', 'error', 'error']);
  expect(prompts.at(-1)?.content).toContain('[工具诊断]');
  expect(prompts.at(-1)?.content).toContain('heal_capability');
  const events = () => server.store.plugins.db.prepare(
    'SELECT level,message FROM plugin_health_events WHERE plugin_id=? ORDER BY rowid').all('ext.tool.' + toolName);
  expect(events()).toHaveLength(2);
  expect(JSON.stringify(events())).not.toContain('private123');
  expect(await invoke('diagnose_capabilities')).toMatchObject({ capabilities: expect.arrayContaining([
    expect.objectContaining({ toolName, failureStreak: 2, unhealthy: true, sourceCode: expect.stringContaining('input.bad'),
      lastEvent: expect.objectContaining({ error: expect.stringContaining('bad input') }) })]) });
  for (const sourceCode of ['input => process.env', 'input => ({ ok: !input.bad })', broken.replace('value: 1', 'value: 3'),
    'input => { if (!input.bad) throw new Error("sample"); return {} }']) {
    expect(await heal({ sourceCode, failedInput })).toMatchObject({ ok: false, error: expect.any(String) });
    expect(server.toolManager.listPublishedTools().find(t => t.id === tool.id || t.name === tool.id)).toEqual(tool);
    await expect(invoke(toolName, failedInput)).rejects.toThrow('bad input');
  }
  const result = await invoke('heal_capability', { action: 'patch', capabilityId: tool.id, sourceCode: fixed, failedInput });
  expect(result).toMatchObject({ ok: true, previousVersion: tool.version });
  expect(result.version).not.toBe(tool.version);
  expect(events().at(-1)?.level).toBe('healthy');
  expect(await invoke(toolName, failedInput)).toEqual({ value: 2 });
  await restart();
  expect(await invoke(toolName, failedInput)).toEqual({ value: 2 });
  expect(server.kernel.listActiveCapabilities().find(c => c.name === toolName)?.version).toBe(result.version);
});

it('rejects bad bundle drafts, skips a failing archive and restores the exact working version across restart', async () => {
  const pluginId = 'custom.repair';
  const manager = server.pluginBundleManager;
  const first = await manager.publishDraft('create', { pluginId, name: toolName, sourceCode: '() => ({ value: 0 })' });
  expect(first.status).toBe('active');
  await manager.publishDraft('update', { pluginId, sourceCode: broken });
  await chat([{ name: 'tool_search', arguments: { query: toolName } }, { name: toolName, arguments: failedInput }]);
  expect(await invoke('diagnose_capabilities', { pluginId })).toMatchObject({
    capabilities: [{ unhealthy: true, failureStreak: 1, archivedVersions: ['1.0.0'] }] });
  expect(await heal({ sourceCode: broken, failedInput })).toMatchObject({ ok: false });
  expect(manager.getBundle(pluginId)?.version).toBe('1.0.1');
  expect(await heal({ sourceCode: fixed, failedInput })).toMatchObject({ ok: true, version: '1.0.2' });
  expect(await invoke(toolName, failedInput)).toEqual({ value: 2 });
  expect(await invoke('heal_capability', { pluginId, action: 'rollback' })).toMatchObject({ ok: true, version: '1.0.0' });
  expect(await invoke(toolName, failedInput)).toEqual({ value: 0 });
  await restart();
  expect(server.pluginBundleManager.getBundle(pluginId)?.version).toBe('1.0.0');
  expect(await invoke(toolName, failedInput)).toEqual({ value: 0 });
  expect(await invoke('diagnose_capabilities', { pluginId })).toMatchObject({
    capabilities: [{ unhealthy: false, lastEvent: { action: 'rollback' } }] });
});

it('isolates L3 draft inputs and restores the mounted release when candidate activation fails', async () => {
  const pluginId = 'custom.release';
  const manager = server.pluginBundleManager;
  await manager.publishDraft('create', { pluginId, name: toolName, tier: 'L3_RELEASE',
    sourceCode: 'async input => ({ value: 0 })' });
  const draft = { sourceCode: 'async input => ({ ok: !input.bad })', failedInput };
  expect(await heal(draft)).toMatchObject({ ok: false, error: expect.stringContaining('Sandbox') });
  const sourceCode = 'async input => ({ value: input.bad ? 2 : 1 })';
  vi.spyOn(server.kernel, 'mountPlugin').mockRejectedValueOnce(new Error('simulated mount failure'));
  expect(await heal({ sourceCode, failedInput })).toMatchObject({ ok: false, error: expect.stringContaining('mount failure') });
  expect(manager.getBundle(pluginId)?.version).toBe('1.0.0');
  expect(await invoke(toolName, failedInput)).toEqual({ value: 0 });
  await restart();
  expect(await invoke(toolName, failedInput)).toEqual({ value: 0 });
  expect(await heal({ sourceCode, failedInput })).toMatchObject({ ok: true });
  expect(await invoke(toolName, failedInput)).toEqual({ value: 2 });
});
