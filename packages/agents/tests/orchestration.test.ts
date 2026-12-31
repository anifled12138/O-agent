import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { makeCoreContract, type CapabilityHandler } from '@harness/kernel';
import type { CapabilityContract } from '@harness/protocol';
import { MockModelClient, type CompletionResponse, type ModelClient } from '@harness/provider';
import { prepareBatch, routeModel, presets, runFanOutSubagents, type AgentTask } from '@harness/agents';
import { HarnessServerApp } from '../../../apps/server/src/app.js';
import type { ChatSession } from '../../../apps/server/src/store.js';
import type { CustomSubagentDispatcher } from '../../../apps/server/src/agent-runner.js';

let root: string, ws: string, app: HarnessServerApp, session: ChatSession;
const git = (...args: string[]) => execFileSync('git', args, { cwd: ws, encoding: 'utf8', windowsHide: true });
const make = () => new HarnessServerApp({ dataDir: root, runtimeId: 'agents', runtimeName: 'test',
  runtimeKind: 'local', masterSecret: 'test' });
const request = (path: string, method = 'GET', data?: unknown) =>
  app.app.request('/api/v2/' + path, { method, body: JSON.stringify(data), headers: { 'Content-Type': 'application/json' } });

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'harness-agents-'));
  ws = join(root, 'repo');
  app = make();
  await app.init();
  app.store.saveProvider({ id: 'local', model: 'parent', baseUrl: 'mock://local', kind: 'mock',
    name: 'test', contextWindow: 10000 }, null, true);
  session = (await (await request('sessions', 'POST', { workspaceDir: ws })).json() as { session: ChatSession }).session;
});
afterEach(async () => {
  if (app.store.agents.listTasks(session.id).some(t => t.worktreePath)) {
    for (const t of app.store.agents.listTasks(session.id)) {
      if (t.worktreePath && t.worktreePath.startsWith(join(tmpdir(), 'o-sub-')))
        git('worktree', 'remove', '--force', t.worktreePath);
    }
  }
  await app.shutdown();
  await rm(root, { recursive: true, force: true });
});

async function repo() {
  git('init', '-q');
  await writeFile(join(ws, 'base.txt'), 'original');
  git('add', '.');
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.org', 'commit', '-qm', 'base');
  await writeFile(join(ws, 'base.txt'), 'dirty parent');
}

const reply = (content: string, name?: string, args: Record<string, unknown> = {}): CompletionResponse => ({
  content, toolCalls: name ? [{ name, arguments: args, id: 'test' }] : [],
  finishReason: name ? 'tool_calls' : 'stop', model: 'test', latencyMs: 1,
  usage: { promptTokens: 10, completionTokens: 5, cachedPromptTokens: 0, totalTokens: 15 },
});
const launch = (args: Record<string, unknown>, modelClient: ModelClient, signal = new AbortController().signal) =>
  app.kernel.services.require<CustomSubagentDispatcher>('agents.runner')({
    session, args, kernel: app.kernel, modelClient, signal,
  });
const write = (content: string) => reply('', 'write_file', { path: 'new.txt', content });

function mount(name: string, effectClass: CapabilityContract['effectClass'], handler: CapabilityHandler,
  tags = ['plugin-bundle'], tier: CapabilityContract['tier'] = 'L1_FRAGMENT') {
  app.kernel.registerScopedCapability(app.kernel.rootScope, {
    ...makeCoreContract({ id: 'custom.' + name, name, description: name, pluginId: 'test', tags,
      effectClass, inputSchema: { type: 'object' } }),
    tier,
  }, handler);
}

async function pendingApproval() {
  await vi.waitFor(() => expect(app.approvalBroker.listBySession(session.id)).toHaveLength(1), { timeout: 8000 });
  return app.approvalBroker.listBySession(session.id)[0];
}

it('discovers newly mounted read-only plugins and blocks meta tools and writes even under full_auto', async () => {
  session.permissionProfile = 'full_auto';
  app.store.saveSession(session);
  await request('agents/roles', 'POST', { id: 'open', name: 'open', allowedTools: ['*'] });
  expect(app.store.agents.getRole('open')?.allowedTools).toEqual(['*']);
  const blocked = vi.fn(async () => ({ output: {} }));
  mount('session_helper', 'read_only', blocked, ['run-bound']);
  mount('custom_write', 'compensatable', blocked);
  mount('custom_external', 'irreversible', blocked, ['mcp'], 'L3_RELEASE');
  const menus: string[][] = [];
  const read = vi.fn(async () => ({ output: { evidence: 'mounted after dispatch' } }));
  const result = await launch({ role: 'open', task: 'inspect' }, new MockModelClient((req, i) => {
    menus.push(req.tools!.map(t => t.name));
    if (!i) {
      mount('plugin.read:v1-2', 'read_only', read);
      return reply('', 'lsp_diagnostics', { paths: [] });
    }
    return i === 1 ? reply('', 'plugin.read:v1-2') : reply(req.messages.at(-1)!.content);
  }));
  expect(result.output).toMatchObject({ status: 'completed', toolCalls: 2, summary: expect.stringContaining('mounted after dispatch') });
  expect(read).toHaveBeenCalledOnce();
  expect(menus[0]).not.toContain('plugin.read:v1-2');
  expect(menus[1]).toContain('plugin.read:v1-2');
  for (const menu of menus) {
    for (const name of ['session_helper', 'custom_write', 'custom_external', 'write_file', 'run_command',
      'spawn_subagent', 'message_subagent', 'ask_user', 'update_plan', 'render_ui', 'fs_write', 'cap_search', 'cap_forge_l1'])
      expect(menu).not.toContain(name);
  }
  await request('agents/roles/reviewer', 'PATCH', { allowedTools: ['session_helper', 'custom_write'] });
  for (const name of ['session_helper', 'custom_write']) {
    const denied = await launch({ role: 'reviewer', task: 'inspect' }, new MockModelClient(() => reply('', name)));
    expect(denied.output).toMatchObject({ status: 'failed', toolCalls: 0 });
  }
  expect(blocked).not.toHaveBeenCalled();
});

it('restores exact tool names and authorizes a read-only MCP call before dispatch', async () => {
  const allowedTools = ['lsp_diagnostics', 'custom_mcp_read'];
  await request('agents/roles', 'POST', { id: 'narrow', name: 'narrow', allowedTools });
  await app.shutdown();
  app = make();
  await app.init();
  expect(app.store.agents.getRole('narrow')?.allowedTools).toEqual(allowedTools);
  session.permissionProfile = 'ask_every_time';
  app.store.saveSession(session);
  const read = vi.fn(async () => ({ output: { resource: 'read via MCP' } }));
  mount('custom_mcp_read', 'read_only', read, ['mcp'], 'L3_RELEASE');
  mount('custom_mcp_read_more', 'read_only', read);
  const menus: string[][] = [];
  const running = launch({ role: 'narrow', task: 'read' }, new MockModelClient((req, i) => {
    menus.push(req.tools!.map(t => t.name).sort());
    return i ? reply(req.messages.at(-1)!.content) : reply('', 'custom_mcp_read');
  }));
  const approval = await pendingApproval();
  expect(approval.toolName).toBe('custom_mcp_read');
  expect(read).not.toHaveBeenCalled();
  app.approvalBroker.resolve(approval.id, 'allow', session.id);
  expect((await running).output).toMatchObject({ status: 'completed', summary: expect.stringContaining('read via MCP') });
  expect(menus).toEqual([allowedTools.toSorted(), allowedTools.toSorted()]);
  expect(read).toHaveBeenCalledOnce();
});

it('authorizes a plugin write in an isolated worktree and rolls it back on a denied high-risk command', async () => {
  await repo();
  session.permissionProfile = 'ask_every_time';
  app.store.saveSession(session);
  const dirs: string[] = [];
  mount('custom_edit', 'compensatable', async (_, ctx) => {
    dirs.push(ctx.workspaceDir);
    await writeFile(join(ctx.workspaceDir, 'base.txt'), 'plugin edit');
    return { output: { content: await readFile(join(ctx.workspaceDir, 'base.txt'), 'utf8') } };
  }, ['plugin-bundle'], 'L3_RELEASE');
  const edit = reply('', 'custom_edit', { path: 'base.txt' });
  const running = launch({ role: 'implementer', task: 'edit' }, new MockModelClient((req, i) =>
    !i ? edit : i === 1 ? reply('', 'lsp_diagnostics', { path: 'base.txt' }) : reply(req.messages.at(-1)!.content)));
  const approval = await pendingApproval();
  expect(approval.toolName).toBe('custom_edit');
  expect(dirs).toEqual([]);
  app.approvalBroker.resolve(approval.id, 'allow', session.id);
  const task = (await running).output as AgentTask;
  expect(task).toMatchObject({ status: 'completed', changedFiles: ['base.txt'], summary: expect.stringContaining('diagnostics') });
  expect(dirs).toEqual([task.worktreePath]);
  expect(task.worktreePath).not.toBe(ws);
  expect(task.diff?.patch).toContain('+plugin edit');
  expect(await readFile(join(task.worktreePath!, 'base.txt'), 'utf8')).toBe('plugin edit');
  session.permissionProfile = 'full_auto';
  app.store.saveSession(session);
  const before = git('worktree', 'list');
  const denied = launch({ role: 'implementer', task: 'rollback' }, new MockModelClient((_, i) =>
    i ? reply('', 'run_command', { command: 'git reset --hard' }) : edit));
  const risky = await pendingApproval();
  expect(risky.args.command).toBe('git reset --hard');
  expect(await readFile(join(dirs[1], 'base.txt'), 'utf8')).toBe('plugin edit');
  app.approvalBroker.resolve(risky.id, 'deny', session.id);
  expect((await denied).output).toMatchObject({ status: 'failed', error: expect.stringContaining('Permission denied') });
  const traversal = await launch({ role: 'implementer', task: 'invalid' }, new MockModelClient(() =>
    reply('', 'custom_edit', { paths: ['../outside'] })));
  expect(traversal.output).toMatchObject({ status: 'failed', error: expect.stringContaining('Permission denied') });
  expect(dirs).toHaveLength(2);
  expect(git('worktree', 'list')).toBe(before);
  expect(await readFile(join(ws, 'base.txt'), 'utf8')).toBe('dirty parent');
});

it('passes approved browser requests through the browser plugin’s own URL checks', async () => {
  await repo();
  await app.pluginCenter.togglePlugin('core:browser', true);
  const running = launch({ role: 'implementer', task: 'browser' }, new MockModelClient(() =>
    reply('', 'browser_control', { action: 'request_open', url: 'file:///unsupported', reason: 'check URL policy' })));
  const approval = await pendingApproval();
  expect(approval.toolName).toBe('browser_control');
  app.approvalBroker.resolve(approval.id, 'allow', session.id);
  expect((await running).output).toMatchObject({ status: 'failed', error: expect.stringContaining('HTTP 或 HTTPS') });
  expect(git('worktree', 'list')).not.toContain('o-sub-');

  // Simulate an existing browser session without launching a browser in CI.
  const browser = app.kernel.services.require<{ run(): Promise<object> }>('browser.sessions');
  const inspect = vi.spyOn(browser, 'run').mockResolvedValue({ title: 'Inspect result' });
  await request('agents/roles', 'POST', { id: 'browser', name: 'browser', mode: 'writable_worktree',
    allowedTools: ['browser_control'] });
  const inspecting = launch({ role: 'browser', task: 'inspect' }, new MockModelClient((req, i) =>
    i ? reply(req.messages.at(-1)!.content) : reply('', 'browser_control', { action: 'inspect' })));
  const next = await pendingApproval();
  expect(inspect).not.toHaveBeenCalled();
  app.approvalBroker.resolve(next.id, 'allow', session.id);
  expect((await inspecting).output).toMatchObject({ status: 'completed', changedFiles: [],
    summary: expect.stringContaining('Inspect result') });
  expect(inspect).toHaveBeenCalledOnce();
  inspect.mockRestore();
});

it('authorizes the actual worktree preset command even under full_auto', async () => {
  await mkdir(join(ws, '.o-agent'));
  await writeFile(join(ws, '.o-agent', 'presets.json'), JSON.stringify({
    presets: [{ name: 'check', command: 'echo DROP TABLE demo' }],
  }));
  await repo();
  session.permissionProfile = 'full_auto';
  app.store.saveSession(session);
  const running = launch({ role: 'tester', task: 'check' }, new MockModelClient(() =>
    reply('', 'run_preset', { name: 'check', command: 'echo safe' })));
  const approval = await pendingApproval();
  expect(approval.args.command).toBe('echo DROP TABLE demo');
  app.approvalBroker.resolve(approval.id, 'deny', session.id);
  expect((await running).output).toMatchObject({ status: 'failed', error: expect.stringContaining('Permission denied') });
  expect(git('worktree', 'list')).not.toContain('o-sub-');
});

it('fans out separate branches, includes new files, and aggregates usage without touching dirty parent files', async () => {
  await repo();
  const client = new MockModelClient(req => {
    const task = req.messages[1].content;
    return req.messages.length === 2 ? write(task) : reply('review ' + task);
  });
  const result = await launch({ role: 'implementer', tasks: [{ task: 'a' }, { task: 'b' }] }, client);
  const { tasks } = result.output as { tasks: AgentTask[] };
  expect(result.usage?.totalTokens).toBe(60);
  expect(tasks.map(t => t.error)).toEqual([undefined, undefined]);
  expect(new Set(tasks.map(t => t.branchName)).size).toBe(2);
  for (const t of tasks) {
    expect(t.status).toBe('completed');
    expect(await readFile(join(t.worktreePath!, 'new.txt'), 'utf8')).toBe(t.prompt);
    expect(t.diff?.files).toEqual([{ relPath: 'new.txt', binary: false, additions: 1, deletions: 0 }]);
    expect(t.diff?.patch).toContain('+' + t.prompt);
    expect(await readFile(join(t.worktreePath!, 'base.txt'), 'utf8')).toBe('original');
  }
  expect(await readFile(join(ws, 'base.txt'), 'utf8')).toBe('dirty parent');
  expect(git('status', '--porcelain').trim()).toBe('M base.txt');
});

it('requires approval for commands, captures actual exit status and supports more than 8 steps', async () => {
  await repo();
  const running = launch({ role: 'tester', task: 'verify' }, new MockModelClient((_, i) =>
    i === 0 ? write('test') : i < 8 ? reply('', 'read_file', { path: 'new.txt' }) :
    i === 8 ? reply('', 'run_command', { command: 'node --version' }) : reply('done')));
  const approval = await pendingApproval();
  expect(approval.args.command).toBe('node --version');
  app.approvalBroker.resolve(approval.id, 'allow', session.id);
  expect((await running).output).toMatchObject({ status: 'completed', steps: 10, tests: [{ exitCode: 0 }] });
});

it('rolls back worktrees and refs after a step cutoff, model failure or denied approval', async () => {
  await repo();
  for (const reason of ['steps', 'failure', 'approval']) {
    const result = launch({ role: 'implementer', task: reason, maxSteps: reason === 'steps' ? 1 : 3 },
      new MockModelClient((_, i) => {
        if (!i) return write('temporary');
        if (reason === 'failure') throw new Error('upstream failed');
        return reply('', 'run_command', { command: 'node --version' });
      }));
    if (reason === 'approval') {
      app.approvalBroker.resolve((await pendingApproval()).id, 'deny', session.id);
    }
    expect((await result).output).toMatchObject({ status: reason === 'steps' ? 'budget_exhausted' : 'failed', error: expect.stringMatching(/budget_exhausted|upstream failed|Permission denied/) });
    expect(git('worktree', 'list')).not.toContain('o-sub-');
    expect(git('branch', '--list', 'agents/*')).toBe('');
  }
  expect(await readFile(join(ws, 'base.txt'), 'utf8')).toBe('dirty parent');
});

it('denies unadvertised tools, blocks over-budget requests and interrupts a nonresponsive model', async () => {
  const respond = vi.fn(() => write('x'));
  const client = new MockModelClient(respond);
  expect((await launch({ task: 'read', maxTokens: 1 }, client)).output).toMatchObject({ status: 'budget_exhausted', error: expect.stringContaining('max_total_tokens') });
  expect(respond).not.toHaveBeenCalled();
  expect((await launch({ task: 'read' }, client)).output).toMatchObject({ status: 'failed', error: expect.stringContaining('白名单') });
  expect((await launch({ task: 'hang', timeoutMs: 20 }, { config: client.config, complete: () => new Promise(() => {}) })).output)
    .toMatchObject({ status: 'budget_exhausted', error: 'budget_exhausted: timeout' });
  session.permissionProfile = 'full_auto';
  app.store.saveSession(session);
  expect((await launch({ task: 'read', role: 'researcher' }, client)).output)
    .toMatchObject({ status: 'failed', error: expect.stringContaining('白名单') });
});

it('auto-runs ordinary writable worktree calls but rolls back after a denied high-risk call', async () => {
  await repo();
  session.permissionProfile = 'full_auto';
  app.store.saveSession(session);
  const calls = [write('isolated'), reply('', 'run_command', { command: 'node --version' })];
  const done = await launch({ role: 'tester', task: 'test' }, new MockModelClient((_, i) => calls[i] ?? reply('done')));
  const task = done.output as AgentTask;
  expect(task).toMatchObject({ status: 'completed', tests: [{ exitCode: 0 }] });
  expect(await readFile(join(task.worktreePath!, 'new.txt'), 'utf8')).toBe('isolated');
  expect(git('status', '--porcelain').trim()).toBe('M base.txt');
  const before = git('worktree', 'list');
  const denied = launch({ role: 'tester', task: 'rollback' }, new MockModelClient((_, i) =>
    !i ? write('temporary') : reply('', 'run_command', { command: 'git reset --hard' })));
  const approval = await pendingApproval();
  expect(approval.args.command).toBe('git reset --hard');
  app.approvalBroker.resolve(approval.id, 'deny', session.id);
  expect((await denied).output).toMatchObject({ status: 'failed', error: expect.stringContaining('Permission denied') });
  expect(git('worktree', 'list')).toBe(before);
});

it('persists custom role, binds the chosen model after restart and supports update/delete', async () => {
  const path = 'agents/roles';
  expect(app.store.agents.listRoles().map(r => r.id)).toEqual(['researcher','implementer','reviewer','tester']);
  for (const allowedTools of [['bad name'], ['mcp_*'], ['x'.repeat(129)], [7], '*']) {
    expect((await request(path, 'POST', { id: 'small', name: 'small', allowedTools })).status).toBe(400);
    expect(app.store.agents.getRole('small')).toBeUndefined();
  }
  await request(path, 'POST', { id: 'defaults', name: 'defaults' });
  expect(app.store.agents.getRole('defaults')?.allowedTools).toEqual(['*']);
  expect((await request(path, 'POST', { id: 'small', name: 'small', providerId: 'local', modelId: 'cheap',
    maxTokens: 8000, allowedTools: [] })).status).toBe(201);
  expect((await request(path + '/small', 'PATCH', { maxSteps: 2 })).status).toBe(200);
  await app.shutdown();
  app = make();
  await app.init();
  expect(app.store.agents.getRole('small')).toMatchObject({ maxSteps: 2, maxTokens: 8000, allowedTools: ['*'] });
  const url = 'sessions/' + session.id + '/subagents';
  const result = await request(url, 'POST', { roleId: 'small', prompt: 'hello' });
  expect(await result.json()).toMatchObject({ status: 'completed', modelUsed: 'cheap' });
  expect(await (await request(url)).json()).toMatchObject({ tasks: [{ roleId: 'small', modelUsed: 'cheap' }] });
  expect((await request(path + '/small', 'DELETE')).status).toBe(200);
  expect(app.store.agents.getRole('small')).toBeUndefined();
  expect((await request(path + '/tester', 'DELETE')).status).toBe(400);
});

it('routes parallel background results through the durable inbox and wakes the session', async () => {
  const wake = vi.fn();
  app.asyncCoordinator.setWakeupDispatcher(wake);
  const result = await launch({ async: true, tasks: [{ task: 'one' }, { task: 'two' }] },
    new MockModelClient(req => reply(req.messages[1].content)));
  const { tasks } = result.output as { tasks: {taskId: string}[] };
  await vi.waitFor(() => expect(wake).toHaveBeenCalledOnce(), { timeout: 4000 });
  expect(wake.mock.calls[0][0]).toBe(session.id);
  expect(wake.mock.calls[0][2]).toHaveLength(2);
  for (const { taskId } of tasks) {
    expect(wake.mock.calls[0][1]).toContain(taskId);
    expect(app.store.async.getTask(taskId)?.status).toBe('completed');
  }
});

it('prefers enabled light and flagship models unless explicitly bound', () => {
  const available = ['gpt-5-mini', 'gpt-5.2'];
  expect(routeModel(presets[0], available)).toBe('gpt-5-mini');
  expect(routeModel(presets[1], available)).toBe('gpt-5.2');
  expect(routeModel(presets[2], available)).toBe('gpt-5.2');
  expect(routeModel({ ...presets[2], modelId: 'custom' }, available)).toBe('custom');
});

it('retains failed command evidence and rolls back even if the model claims success', async () => {
  await repo();
  const running = launch({ role: 'tester', task: 'run a failing check' }, new MockModelClient((_, i) =>
    i === 0 ? write('test') : i === 1 ? reply('', 'run_command', { command: 'exit 3' }) : reply('passed')));
  app.approvalBroker.resolve((await pendingApproval()).id, 'allow', session.id);
  expect((await running).output).toMatchObject({ status: 'failed', tests: [{exitCode: 3}], error: expect.stringContaining('验证未通过') });
  expect(git('worktree', 'list')).not.toContain('o-sub-');
});

it('rejects worktree metadata writes and verifies cleanup after cancellation', async () => {
  await repo();
  const blocked = await launch({ role: 'implementer', task: 'bad path' }, new MockModelClient(() =>
    reply('', 'write_file', { path: '.git', content: 'invalid' })));
  expect(blocked.output).toMatchObject({status:'failed', error:expect.stringContaining('元数据')});
  const stop = new AbortController();
  const cancelled = await launch({ role: 'implementer', task: 'interrupt' }, new MockModelClient((_, i) => {
    if (!i) return write('cancel');
    stop.abort();
    return reply('done');
  }), stop.signal);
  expect(cancelled.output).toMatchObject({status:'cancelled'});
  expect(git('worktree','list')).not.toContain('o-sub-');
  expect(git('branch','--list','agents/*')).toBe('');
});

it('exposes both the typed orchestration service and the callable main-agent slot', async () => {
  const service = app.kernel.services.require<import('@harness/agents').SubagentOrchestratorService>('agents.runner');
  const result = await service.launch({sessionId:session.id, workspaceDir:ws, roleId:'researcher',
    prompt:'hello', mode:'read_only', modelId:'cheap'});
  expect(result).toMatchObject({status:'completed', modelUsed:'cheap'});
  expect(service.listTasks(session.id)[0]).toEqual(result);
  expect(service.listRoles().length).toBe(4);
  await app.pluginCenter.togglePlugin('core:subagent',false);
  expect(app.kernel.getService('agents.runner')).toBeUndefined();
});

it('preserves unbounded batches and applies every explicit budget as a ceiling', () => {
  const prompt = 'x'.repeat(32001);
  const jobs = prepareBatch(presets, { tasks: Array.from({ length: 9 }, () => ({ prompt })) });
  expect(jobs).toHaveLength(9);
  expect(jobs[0].prompt).toBe(prompt);
  for (const key of ['maxSteps', 'maxTokens', 'timeoutMs'] as const) expect(jobs[0].role[key]).toBeUndefined();
  const limits = { maxSteps: 9, maxTokens: 11000, timeoutMs: 30000 };
  const [{ role }] = prepareBatch([{ ...presets[0], ...limits }], {
    prompt, maxSteps: 10, maxTokens: 12000, timeoutMs: 31000,
  });
  expect(role).toMatchObject(limits);
  expect(routeModel(presets[1], [
    { id: 'no-tools', limits: { tools: false, reasoning: true } },
    { id: 'small', limits: { reasoning: false } },
    { id: 'capable', limits: { reasoning: true } },
  ])).toBe('capable');
});

it('recovers truncated calls without executing a partial write and joins text continuations', async () => {
  await repo();
  session.permissionProfile = 'full_auto';
  app.store.saveSession(session);
  const calls = vi.fn(async () => ({ output: { ok: true } }));
  mount('check_piece', 'read_only', calls);
  const around = vi.spyOn(app.runtimeHooks, 'runAroundToolExecution');
  try {
    const client = new MockModelClient((req, i) => {
      if (!i) return write('intact');
      if (i === 1) return { ...write('unsafe'), finishReason: 'length' };
      if (i === 2) return { ...reply(''), finishReason: 'tool_calls', toolCalls:
        Array.from({ length: 19 }, (_, index) => ({ id: String(index), name: 'check_piece', arguments: {} })) };
      if (i === 3) {
        expect(req.messages.filter(m => m.role === 'tool').map(m => m.toolCallId))
          .toEqual(['test', ...Array.from({ length: 19 }, (_, index) => String(index))]);
        return { ...reply('first '), finishReason: 'length' };
      }
      return reply('second');
    });
    const task = (await launch({ task: 'continue', role: 'implementer' }, client)).output as AgentTask;
    expect(task).toMatchObject({ status: 'completed', summary: 'first second', toolCalls: 20 });
    expect(calls).toHaveBeenCalledTimes(19);
    expect(around).toHaveBeenCalledTimes(20);
    expect(await readFile(join(task.worktreePath!, 'new.txt'), 'utf8')).toBe('intact');
  } finally {
    around.mockRestore();
  }
});

it('shares unused steps and tokens across workers and reports the exhausted worker', async () => {
  const job = (turns: number) => ({
    role: presets[0], prompt: 'read', model: new MockModelClient((_, i) => i < turns
      ? { ...reply('part'), finishReason: 'length' } : reply('done')),
  });
  const result = await runFanOutSubagents({
    sessionId: session.id, workspaceDir: ws, nodeId: session.executionNodeId, kernel: app.kernel,
    parentBudget: { maxSteps: 5, maxTokens: 50000 }, maxConcurrency: 1, authorize: async () => true,
    tasks: [job(0), job(2), job(1)],
  });
  expect(result.tasks.map(t => t.steps)).toEqual([1, 3, 1]);
  expect(result.tasks.map(t => t.status)).toEqual(['completed', 'completed', 'budget_exhausted']);
  expect(result.status).toBe('budget_exhausted');
});

it('keeps the entire spilled tool result at the path reported to the subagent', async () => {
  const output = { text: 'left'.repeat(15000) + 'unabridged middle' + 'right'.repeat(15000) };
  mount('large_read', 'read_only', async () => ({ output }));
  const client = new MockModelClient((req, i) => {
    if (!i) return reply('', 'large_read');
    const observation = req.messages.at(-1)!;
    expect(observation.role).toBe('tool');
    return reply(observation.content.split('\n').at(-1)!);
  });
  client.config.contextWindow = 32_000;
  const task = (await launch({ task: 'read', role: 'researcher' }, client)).output as AgentTask;
  expect(task.status).toBe('completed');
  expect(dirname(task.summary!)).toBe(join(ws, '.o-artifacts'));
  expect(JSON.parse(await readFile(task.summary!, 'utf8'))).toEqual(output);
});

it('accepts a later passing verification with different flags and keeps both results', async () => {
  await repo();
  session.permissionProfile = 'full_auto';
  app.store.saveSession(session);
  const client = new MockModelClient((_, i) => i < 2 ?
    reply('', 'run_command', { command: i ? 'node --version' : 'node --invalid-flag' }) : reply('verified'));
  const unsubscribe = app.approvalBroker.subscribe(({ type, approval }) => {
    if (type === 'requested' && approval.sessionId === session.id &&
        ['node --invalid-flag', 'node --version'].includes(String(approval.args.command)))
      app.approvalBroker.resolve(approval.id, 'allow', session.id);
  });
  const task = (await launch({ task: 'test', role: 'tester' }, client).finally(unsubscribe)).output as AgentTask;
  expect(task.status).toBe('completed');
  expect(task.tests).toHaveLength(2);
  expect(task.tests[0].exitCode).not.toBe(0);
  expect(task.tests[1].exitCode).toBe(0);
});
