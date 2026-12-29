import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { MockModelClient, type CompletionResponse, type ModelClient } from '@harness/provider';
import { routeModel, presets, type AgentTask } from '@harness/agents';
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
  await vi.waitFor(() => expect(app.approvalBroker.listBySession(session.id)).toHaveLength(1), { timeout: 8000 });
  const approval = app.approvalBroker.listBySession(session.id)[0];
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
      await vi.waitFor(() => expect(app.approvalBroker.listBySession(session.id)).toHaveLength(1), { timeout: 8000 });
      app.approvalBroker.resolve(app.approvalBroker.listBySession(session.id)[0].id, 'deny', session.id);
    }
    expect((await result).output).toMatchObject({ status: 'failed', error: expect.stringMatching(/budget_exhausted|upstream failed|Permission denied/) });
    expect(git('worktree', 'list')).not.toContain('o-sub-');
    expect(git('branch', '--list', 'agents/*')).toBe('');
  }
  expect(await readFile(join(ws, 'base.txt'), 'utf8')).toBe('dirty parent');
});

it('denies unadvertised tools, blocks over-budget requests and interrupts a nonresponsive model', async () => {
  const respond = vi.fn(() => write('x'));
  const client = new MockModelClient(respond);
  expect((await launch({ task: 'read', maxTokens: 1 }, client)).output).toMatchObject({ status: 'failed', error: expect.stringContaining('max_total_tokens') });
  expect(respond).not.toHaveBeenCalled();
  expect((await launch({ task: 'read' }, client)).output).toMatchObject({ status: 'failed', error: expect.stringContaining('白名单') });
  expect((await launch({ task: 'hang', timeoutMs: 20 }, { config: client.config, complete: () => new Promise(() => {}) })).output)
    .toMatchObject({ status: 'failed', error: 'budget_exhausted: timeout' });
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
  await vi.waitFor(() => expect(app.approvalBroker.listBySession(session.id)).toHaveLength(1), { timeout: 8000 });
  const approval = app.approvalBroker.listBySession(session.id)[0];
  expect(approval.args.command).toBe('git reset --hard');
  app.approvalBroker.resolve(approval.id, 'deny', session.id);
  expect((await denied).output).toMatchObject({ status: 'failed', error: expect.stringContaining('Permission denied') });
  expect(git('worktree', 'list')).toBe(before);
});

it('persists custom role, binds the chosen model after restart and supports update/delete', async () => {
  const path = 'agents/roles';
  expect(app.store.agents.listRoles().map(r => r.id)).toEqual(['researcher','implementer','reviewer','tester']);
  expect((await request(path, 'POST', { id: 'small', name: 'small', allowedTools: ['write_file'] })).status).toBe(400);
  expect((await request(path, 'POST', { id: 'small', name: 'small', providerId: 'local', modelId: 'cheap',
    maxTokens: 4000, allowedTools: [] })).status).toBe(201);
  expect((await request(path + '/small', 'PATCH', { maxSteps: 2 })).status).toBe(200);
  await app.shutdown();
  app = make();
  await app.init();
  expect(app.store.agents.getRole('small')).toMatchObject({ maxSteps: 2, maxTokens: 4000 });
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
  await vi.waitFor(() => expect(app.approvalBroker.listBySession(session.id)).toHaveLength(1), { timeout: 8000 });
  app.approvalBroker.resolve(app.approvalBroker.listBySession(session.id)[0].id, 'allow', session.id);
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
