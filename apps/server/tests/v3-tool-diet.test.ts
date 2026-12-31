import { mkdtemp, readFile, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { LanguageService } from '@harness/code-intel';
import type { CapabilityContract, ToolCallRequest } from '@harness/protocol';
import { MockModelClient, type CompletionRequest } from '@harness/provider';
import { estimateTextTokens, runAgentRuntime } from '@harness/runtime';
import { HarnessServerApp } from '../src/app.js';
import { runRealAgentTurn } from '../src/agent-runner.js';
import type { ChatSession } from '../src/store.js';

let dir: string;
let server: HarnessServerApp;
let session: ChatSession;

async function open() {
  server = new HarnessServerApp({
    dataDir: dir, runtimeId: 'diet', runtimeName: 'test', runtimeKind: 'local', masterSecret: 'test-only',
  });
  await server.init();
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'v3-diet-'));
  await open();
  const response = await server.app.request('/api/v2/sessions', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ workspaceDir: join(dir, 'workspace') }),
  });
  session = (await response.json() as { session: ChatSession }).session;
});

afterEach(async () => {
  vi.restoreAllMocks();
  await server.shutdown();
  await rm(dir, { recursive: true, force: true });
});

function model(requests: CompletionRequest[], calls: ToolCallRequest[]) {
  return new MockModelClient((req, index) => {
    requests.push({ ...req, messages: [...req.messages] });
    const call = calls[index];
    return {
      content: call ? '' : 'done', model: 'mock', latencyMs: 1,
      finishReason: call ? 'tool_calls' : 'stop', toolCalls: call ? [call] : [],
      usage: { promptTokens: 20, completionTokens: 10, cachedPromptTokens: 0, totalTokens: 30 },
    };
  });
}

async function turn(calls: ToolCallRequest[], prompt = '分析工作区') {
  const requests: CompletionRequest[] = [];
  const result = await runRealAgentTurn({
    session: server.store.getSession(session.id)!, userContent: prompt, modelClient: model(requests, calls),
    kernel: server.kernel, store: server.store, bootstrap: server.bootstrap, hooks: server.runtimeHooks,
    approvalBroker: server.approvalBroker, interactionBroker: server.interactionBroker,
    signal: AbortSignal.timeout(15000), emit() {},
  });
  expect(result.run?.status).toBe('completed');
  return requests;
}

const names = (req: CompletionRequest) => req.tools!.map(t => t.name);
const lastOutput = (req: CompletionRequest) => JSON.parse(req.messages.findLast(m => m.role === 'tool')!.content);

it('sends only core schemas, discovers LSP on demand and restores the prefix after restart', async () => {
  const mounted = server.kernel.listActiveCapabilities();
  expect(mounted.some(c => c.name === 'fs_write')).toBe(false);
  for (const name of ['apply_patch', 'git_status', 'repo_map', 'lsp_diagnostics', 'run_preset', 'set_acceptance_contract']) {
    expect(mounted.find(c => c.name === name)?.exposure, name).toBe('deferred');
  }
  // Exercise the mounted diagnostics handler and inspect(), with a deterministic language-server reply.
  await writeFile(join(session.workspaceDir, 'demo.ts'), 'const n: number = "text"');
  const query = vi.spyOn(server.kernel.getService<LanguageService>('lsp')!, 'query').mockResolvedValue({
    available: true, locations: [],
    diagnostics: [{ relPath: 'demo.ts', line: 1, column: 7, endLine: 1, endColumn: 8, severity: 'error', message: '类型错误' }],
  });
  const [first, second, third, fourth] = await turn([
    { id: 'search', name: 'tool_search', arguments: { query: 'lsp' } },
    { id: 'check', name: 'lsp_diagnostics', arguments: { path: 'demo.ts' } },
    { id: 'direct', name: 'list_files', arguments: {} },
  ]);
  expect(names(first)).toEqual([
    'read_file', 'write_file', 'edit_file', 'glob_files', 'grep_search', 'run_command', 'manage_process',
    'ask_user', 'tool_search',
  ]);
  for (const name of ['fs_write', 'git_status', 'create_tool', 'lsp_diagnostics', 'render_ui']) {
    expect(names(first)).not.toContain(name);
  }
  const tokens = estimateTextTokens(JSON.stringify(first.tools!.map(({ name, description, inputSchema }) =>
    ({ type: 'function', function: { name, description, parameters: inputSchema } }))));
  expect(tokens).toBeLessThan(3500);
  const activated: string[] = lastOutput(second).activated;
  expect(activated).toEqual(expect.arrayContaining(['lsp_diagnostics', 'lsp_definition', 'lsp_references']));
  expect(names(second)).toEqual([...names(first), ...activated]);
  expect(second.tools!.find(t => t.name === 'lsp_diagnostics')?.inputSchema)
    .toEqual(mounted.find(t => t.name === 'lsp_diagnostics')!.inputSchema);
  expect(query).toHaveBeenCalledWith(session.workspaceDir, 'demo.ts', 'diagnostics', 1, 1, expect.anything());
  expect(lastOutput(third)).toMatchObject({ available: true, diagnostics: [{ message: '类型错误' }] });
  expect(lastOutput(fourth).items).toContainEqual(expect.objectContaining({ path: 'demo.ts' }));
  expect(names(fourth)).toEqual([...names(second), 'list_files']);
  await server.shutdown();
  await open();
  expect(server.store.runtime.getLatestRun(session.id)?.taskState?.activatedTools).toEqual([...activated, 'list_files']);
  expect(names((await turn([], '继续'))[0])).toEqual(names(fourth));
  expect(names((await turn([], '新的问题'))[0])).toEqual(names(fourth));
});

it('defers recall and fetch, appends discoveries and retains them when search is disabled', async () => {
  const mounted = server.kernel.listActiveCapabilities();
  for (const name of ['recall_memory', 'web_fetch'])
    expect(mounted.find(tool => tool.name === name)?.exposure).toBe('deferred');
  const [initial, recall, fetch, again] = await turn(['历史决策', 'fetch web page', 'core:memory'].map(query => ({
    id: query, name: 'tool_search', arguments: { query },
  })));
  expect(names(initial)).not.toContain('recall_memory');
  expect(names(initial)).not.toContain('web_fetch');
  expect(names(recall)).toEqual([...names(initial), 'recall_memory']);
  expect(names(fetch)).toEqual([...names(recall), 'web_fetch']);
  expect(names(again)).toEqual(names(fetch));
  await server.pluginCenter.togglePlugin('core:tool-search', false);
  expect(names((await turn([]))[0])).toEqual(names(fetch).filter(name => name !== 'tool_search'));
});

it('activates large matching groups in name order and searches plugin display names', async () => {
  const [initial, group, plugin] = await turn(['core:', '网页正文抓取'].map(query => ({
    id: query, name: 'tool_search', arguments: { query },
  })));
  const { matches, activated } = lastOutput(group);
  expect(activated).toEqual(matches.map((m: { name: string }) => m.name).sort());
  expect(activated).toEqual(expect.arrayContaining(['git_status', 'web_fetch', 'recall_memory',
    'spawn_subagent', 'lsp_diagnostics', 'apply_patch']));
  expect(names(group)).toEqual([...names(initial), ...activated]);
  expect(lastOutput(plugin).activated).toEqual(['web_fetch']);
  expect(names(plugin)).toEqual(names(group));
});

it('discovers mounted plugins by ID, name, wildcard and bilingual keywords', async () => {
  await server.pluginCenter.togglePlugin('core:browser', true);
  const lease = server.kernel.acquireLease();
  try {
    for (const [query, expected] of [
      ['core:bootstrap', 'manage_plugin'], ['插件管理', 'manage_plugin'],
      ['browser automation', 'browser_control'], ['浏览器与人工接管', 'browser_control'],
      ['git_*', 'git_status'], ['代码感知', 'lsp_diagnostics'], ['子代理', 'spawn_subagent'],
    ]) {
      const { output } = await lease.invoke('tool_search', { query }, context());
      expect(output.activated, query).toContain(expected);
    }
  } finally {
    await lease.release();
  }
});

it('respects exclusions and extras, searches Chinese descriptions and tags, and validates activation names', async () => {
  const requests: CompletionRequest[] = [];
  const extra: CapabilityContract = {
    ...server.kernel.listActiveCapabilities()[0], id: 'extra', name: 'extra', exposure: 'deferred',
  };
  const result = await runAgentRuntime({
    sessionId: session.id, workspaceDir: session.workspaceDir, kernel: server.kernel,
    userPrompt: 'find', systemPrompt: '', extraTools: [extra], excludeKernelTools: new Set(['git_commit']),
    modelClient: model(requests, [
      { id: 'all', name: 'tool_search', arguments: { query: '*' } },
      { id: 'text', name: 'tool_search', arguments: { query: '统一 diff', activate: [] } },
      { id: 'tags', name: 'tool_search', arguments: {
        query: 'CORE:GIT', activate: ['git_diff', 'git_commit', 'fake', 'read_file', 'git_status', 'git_diff'],
      } },
      { id: 'again', name: 'tool_search', arguments: { query: '*', activate: [] } },
    ]),
  });
  expect(names(requests[0]).at(-1)).toBe('extra');
  expect(lastOutput(requests[1])).toMatchObject({ truncated: false, activated: [] });
  expect(lastOutput(requests[1]).matches).toHaveLength(lastOutput(requests[1]).total);
  expect(lastOutput(requests[2])).toMatchObject({ matches: [{ name: 'apply_patch', activated: false }], activated: [] });
  expect(lastOutput(requests[3]).activated).toEqual(['git_diff', 'git_status']);
  expect(lastOutput(requests[3]).matches).toHaveLength(4);
  expect(names(requests[3])).toEqual([...names(requests[0]), 'git_diff', 'git_status']);
  expect(result.run.taskState?.activatedTools).toEqual(['git_diff', 'git_status']);
  const matches = lastOutput(requests[4]).matches;
  expect(matches).toContainEqual(expect.objectContaining({ name: 'git_diff', activated: true }));
  for (const name of ['git_commit', ...names(requests[0])]) {
    expect(matches).not.toContainEqual(expect.objectContaining({ name }));
  }
  await server.pluginCenter.togglePlugin('core:tool-search', false);
  expect(names((await turn([]))[0])).not.toContain('git_status');
});

it('keeps the previous schema when an activation write is lost and retries cleanly', async () => {
  const persistence = server.store.runtime;
  const save = persistence.saveRun.bind(persistence);
  let drop = true;
  vi.spyOn(persistence, 'saveRun').mockImplementation(run => {
    if (drop && run.taskState?.activatedTools?.length) {
      drop = false;
      return;
    }
    save(run);
  });
  const [before, failed, recovered] = await turn(['first', 'retry'].map(id => ({
    id, name: 'tool_search', arguments: { query: '*', activate: ['list_files'] },
  })));
  expect(lastOutput(failed).error).toContain('工具激活状态写入校验失败');
  expect(names(failed)).toEqual(names(before));
  expect(names(recovered)).toEqual([...names(before), 'list_files']);
  expect(persistence.getLatestRun(session.id)?.taskState?.activatedTools).toEqual(['list_files']);
});

function context() {
  return {
    taskId: session.id, sessionId: session.id, workspaceDir: session.workspaceDir,
    nodeId: 'diet', runtimeId: 'diet', toolCallId: 'call',
  };
}

it('shares process handles with legacy tools, isolates sessions and confirms exit and failed spawn cleanup', async () => {
  server.pluginCenter.updateTerminalSettings({ sandboxMode: 'host' });
  const lease = server.kernel.acquireLease();
  const ctx = context();
  const other = { ...ctx, sessionId: 'other' };
  const manage = async (action: string, args = {}, owner = ctx) =>
    (await lease.invoke('manage_process', { action, ...args }, owner)).output;
  try {
    const command = process.platform === 'win32' ? 'Write-Output ready; Start-Sleep -Seconds 30' : 'echo ready; sleep 30';
    await expect(manage('start', { command }, { ...ctx, workspaceDir: join(dir, 'missing') })).rejects.toThrow();
    expect(await manage('list')).toEqual({ processes: [] });
    const { processId, status } = await manage('start', { command });
    expect(status).toBe('running');
    await vi.waitFor(async () => {
      expect((await manage('output', { processId })).output).toContain('ready');
    }, { timeout: 8000 });
    expect((await lease.invoke('read_background_output', { processId }, ctx)).output.output).toContain('ready');
    expect(await manage('list')).toMatchObject({ processes: [{ processId, status: 'running' }] });
    expect(await manage('list', {}, other)).toEqual({ processes: [] });
    await expect(manage('stop', { processId }, other)).rejects.toThrow(/Unknown/);
    await manage('stop', { processId });
    expect(await manage('list')).toMatchObject({ processes: [{ processId, status: 'exited' }] });
    expect(await manage('output', { processId })).toMatchObject({ status: 'exited' });
  } finally {
    await lease.release();
  }
});

it('accepts consecutive edits and timestamp drift but rejects stale explicit or observed versions', async () => {
  const lease = server.kernel.acquireLease();
  const ctx = context();
  const path = 'edit.txt';
  const file = join(ctx.workspaceDir, path);
  const edit = (target: string, replacement: string, guards = {}) =>
    lease.invoke('edit_file', { path, target, replacement, ...guards }, ctx);
  try {
    await lease.invoke('write_file', { path, content: 'one' }, ctx);
    const { output } = await lease.invoke('read_file', { path }, ctx);
    await utimes(file, 1, 1);
    await expect(edit('one', 'two', { expectedMtimeMs: output.mtimeMs })).rejects.toThrow(/File conflict/);
    await edit('one', 'two');
    await expect(edit('two', 'three', { expectedDigest: output.digest })).rejects.toThrow(/File conflict/);
    await edit('two', 'three');
    expect(await readFile(file, 'utf8')).toBe('three');
    await lease.invoke('read_file', { path }, ctx);
    await writeFile(file, 'external');
    await expect(edit('three', 'four')).rejects.toThrow(/File conflict/);
    expect(await readFile(file, 'utf8')).toBe('external');
    await lease.invoke('read_file', { path }, ctx);
    await edit('external', 'four');
    expect(await readFile(file, 'utf8')).toBe('four');
  } finally {
    await lease.release();
  }
});
