import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { SubagentOrchestratorService } from '@harness/agents';
import { MockModelClient, type CompletionResponse, type ModelClient } from '@harness/provider';
import { linearRuntimeStrategy, type RuntimeStrategyRegistryPort, type RunAgentParams } from '@harness/runtime';
import { runRealAgentTurn, type CustomSubagentDispatcher, type StreamEvent } from '../src/agent-runner.js';
import { HarnessServerApp } from '../src/app.js';
import { shouldUseDagExecution } from '../src/plugins/dag-runtime.js';
import type { ChatSession, PlanStep } from '../src/store.js';

let root: string, app: HarnessServerApp, session: ChatSession;
const start = async () => {
  app = new HarnessServerApp({ dataDir: root, runtimeId: 'm4', runtimeName: 'test',
    runtimeKind: 'local', masterSecret: 'test' });
  await app.init();
};
const request = (path: string, method = 'GET', data?: unknown) =>
  app.app.request('/api/v2/sessions' + path, { method, body: JSON.stringify(data) });
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'o-agent-m4-'));
  await start();
  app.store.saveProvider({ id: 'local', model: 'parent', baseUrl: 'mock://local', kind: 'mock',
    name: 'test', contextWindow: 128000 }, null, true);
  session = (await (await request('', 'POST', { workspaceDir: join(root, 'work') })).json() as { session: ChatSession }).session;
});
afterEach(async () => {
  vi.restoreAllMocks();
  await app.shutdown();
  await rm(root, { recursive: true, force: true });
});

const step = (id: string, ...dependsOn: string[]): PlanStep =>
  ({ id, title: 'Node ' + id, goal: 'Goal ' + id, dependsOn, status: 'pending' });
function plan(...steps: PlanStep[]) {
  session.planSteps = steps;
  app.store.saveSession(session);
}
const saved = () => app.store.getSession(session.id)!.planSteps;
const events = () => app.kernel.events.getTaskEvents(session.id);
const strategy = () => app.kernel.services.require<RuntimeStrategyRegistryPort>('runtime.registry').resolve('react-dag');
const reply = (content: string): CompletionResponse => ({
  content, toolCalls: [], finishReason: 'stop', model: 'mock', latencyMs: 1,
  usage: { promptTokens: 10, completionTokens: 5, cachedPromptTokens: 6, totalTokens: 15 },
});
const model = (complete: ModelClient['complete']): ModelClient =>
  ({ config: new MockModelClient(() => reply('unused')).config, complete });
const goal = 'Assemble the findings';
const run = (client: ModelClient, options: Partial<RunAgentParams> = {}) => strategy().run({
  kernel: app.kernel, sessionId: session.id, workspaceDir: session.workspaceDir,
  userPrompt: goal, userMessage: { role: 'user', content: goal }, systemPrompt: 'stable prefix\n测试',
  priorMessages: [{ role: 'assistant', content: 'old history' }], modelClient: client, persistence: app.store.runtime, ...options,
});
const turn = (client: ModelClient, log: StreamEvent[] = []) => runRealAgentTurn({
  session, kernel: app.kernel, store: app.store, bootstrap: app.bootstrap, hooks: app.runtimeHooks,
  approvalBroker: app.approvalBroker, runtimeStrategyId: 'react-dag', userContent: goal, modelClient: client,
  signal: AbortSignal.timeout(15000), emit: ev => log.push(ev),
});

it('checks all edges, including hidden cycles, missing dependencies and completed roots', () => {
  expect(shouldUseDagExecution(undefined)).toBe(false);
  expect(shouldUseDagExecution([step('x'), step('x')])).toBe(false);
  expect(shouldUseDagExecution([step('x'), step('y', 'z')])).toBe(false);
  expect(shouldUseDagExecution([step('x'), step('y'), step('a', 'b'), step('b', 'a')])).toBe(false);
  expect(shouldUseDagExecution([{ ...step('x'), status: 'done' }, step('y', 'x')])).toBe(false);
  expect(shouldUseDagExecution([step('x'), step('y', 'x')])).toBe(true);
  expect(shouldUseDagExecution([step('x'), step('y')])).toBe(true);
});

it.each([0, 1])('uses exactly one linear call for %i actionable steps', async n => {
  plan(...[step('A')].slice(0, n));
  const linear = vi.spyOn(linearRuntimeStrategy, 'run');
  const complete = vi.fn(async () => reply('direct'));
  const result = await run(model(complete));
  expect(result.finalText).toBe('direct');
  expect(result.run.generation?.runtimeStrategyId).toBe('react-linear');
  expect(linear).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    systemPrompt: 'stable prefix\n测试', priorMessages: [{ role: 'assistant', content: 'old history' }],
  }));
  expect(complete).toHaveBeenCalledTimes(1);
  expect(events().some(e => e.kind.startsWith('dag.'))).toBe(false);
});

it('serializes roots in a shared workspace, retries only C with evidence and persists just the consolidated conversation', async () => {
  plan(step('A'), step('B'), step('C', 'A', 'B'));
  expect(strategy().descriptor.capabilities).toMatchObject({ streaming: true, parallelDag: true });
  const log: StreamEvent[] = [];
  const prompts: string[] = [], systems: string[] = [];
  const linear = vi.spyOn(linearRuntimeStrategy, 'run');
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const running = turn(model(async ({ messages }) => {
    const prompt = messages.at(-1)!.content;
    prompts.push(prompt);
    systems.push(messages[0].content);
    if (!prompt.includes('Node C')) {
      await gate;
      return reply(prompt.includes('Node A') ? 'alpha evidence' : 'beta evidence');
    }
    if (!prompt.includes('checksum mismatch 509')) throw new Error('checksum mismatch 509');
    return reply('verified join');
  }), log);
  try {
    await vi.waitFor(() => expect(prompts).toHaveLength(1));
    expect(saved().map(s => s.status)).toEqual(['in_progress', 'pending', 'pending']);
    expect(app.store.runtime.listTurnsBySession(session.id).map(t => t.content.split('\n\n[本轮参考上下文')[0])).toEqual([goal]);
  } finally { release(); }
  const result = await running;
  expect(result.run?.status).toBe('completed');
  expect(result.run?.usage.modelRequests).toBe(4);
  expect(result.usage).toEqual({ promptTokens: 30, completionTokens: 15, cachedPromptTokens: 18, totalTokens: 45 });
  expect(prompts).toHaveLength(4);
  expect(prompts.every(p => p.includes(goal))).toBe(true);
  expect(prompts[0]).not.toContain('Node B');
  expect(prompts[1]).not.toContain('Node A');
  for (const p of prompts.slice(2)) {
    expect(p).toContain('alpha evidence');
    expect(p).toContain('beta evidence');
  }
  expect(prompts[3]).toContain('checksum mismatch 509');
  expect(linear.mock.calls).toHaveLength(4);
  expect(new Set(systems).size).toBe(1);
  for (const [args] of linear.mock.calls) {
    expect(args.systemPrompt).toBe(systems[0]);
    expect(args.priorMessages).toEqual([]);
  }
  expect(log.some(ev => ev.type === 'plan_update' && ev.steps[2].failureReason === 'checksum mismatch 509'
    && ev.steps[2].status === 'failed')).toBe(true);
  expect(events().filter(e => e.kind === 'task.completed')).toHaveLength(1);
  expect(events().find(e => e.kind === 'dag.completed')?.payload).toMatchObject({
    executedNodeIds: ['A', 'B', 'C'], retriedNodeIds: ['C'], preservedUpstreamIds: ['A', 'B'],
    nodeRunCounts: { A: 1, B: 1, C: 2 },
  });
  expect(result.content).toContain('verified join');
  expect(result.content).not.toContain('checksum mismatch');
  expect(app.store.listMessages(session.id).map(m => m.content)).toEqual([goal, result.content]);
  await app.shutdown();
  await start();
  expect(app.store.runtime.getRun(result.run!.id)).toMatchObject({
    status: 'completed', finalMessageId: result.id, generation: { runtimeStrategyId: 'react-dag' },
  });
  expect(app.store.runtime.listTurnsBySession(session.id).map(t => t.content.split('\n\n[本轮参考上下文')[0])).toEqual([goal, result.content]);
  expect(saved()).toMatchObject([
    { id: 'A', status: 'done', summary: 'alpha evidence', revision: 1 },
    { id: 'B', status: 'done', summary: 'beta evidence', revision: 1 },
    { id: 'C', status: 'done', summary: 'verified join', revision: 2 },
  ]);
  expect(saved().every(s => s.updatedAt && !s.failureReason)).toBe(true);
});

it('cancels in-flight nodes, preserving completed work and leaving downstream work untouched', async () => {
  plan(step('A'), step('B', 'A'), step('C', 'A'), step('D', 'B', 'C'));
  const controller = new AbortController();
  const calls: string[] = [], stopped: string[] = [];
  const running = run(model(async ({ messages, signal }) => {
    const id = messages.at(-1)!.content[1];
    calls.push(id);
    if (id === 'A') return reply('durable');
    return new Promise((_, reject) => signal!.addEventListener('abort', () => {
      stopped.push(id);
      reject(signal!.reason);
    }, { once: true }));
  }), { signal: controller.signal });
  await vi.waitFor(() => expect(calls).toEqual(['A', 'B']));
  controller.abort();
  const result = await running;
  expect(stopped).toEqual(['B']);
  expect(calls).toEqual(['A', 'B']);
  expect(result.run.status).toBe('cancelled');
  expect(app.store.runtime.getRun(result.run.id)?.status).toBe('cancelled');
  expect(app.store.runtime.getActiveLease(session.id)).toBeUndefined();
  expect(saved().map(s => s.status)).toEqual(['done', 'pending', 'pending', 'pending']);
  expect(events().some(e => e.kind === 'task.completed' || e.kind === 'dag.completed')).toBe(false);
});

it('stops after one retry and invalidates only the failed subtree', async () => {
  plan(step('A'), step('B'), step('C', 'A'), step('D', 'C'), step('E', 'D'));
  const result = await run(model(async ({ messages }) => {
    if (messages.at(-1)!.content.includes('Node C')) throw new Error('persistent fault');
    return reply('preserve');
  }));
  expect(result.run.status).toBe('failed');
  expect(events().find(e => e.kind === 'dag.failed')?.payload.nodeRunCounts).toEqual({ A: 1, B: 1, C: 2 });
  expect(saved().map(s => s.status)).toEqual(['done', 'done', 'failed', 'invalidated', 'invalidated']);
  expect(saved()[2]).toMatchObject({ revision: 2, failureReason: 'persistent fault' });
});

it('retains tool evidence from a thrown attempt and isolates direct dependencies', async () => {
  plan({ ...step('A'), status: 'done', summary: 'earlier evidence' }, step('B', 'A'), step('C', 'B'));
  const prompts: string[] = [];
  const result = await run(model(async ({ messages }) => {
    const prompt = messages[1].content;
    prompts.push(prompt);
    if (prompt.includes('Node C')) return reply('final');
    if (prompt.includes('provider offline')) return reply('B recovered');
    if (messages.at(-1)?.role === 'tool') throw new Error('provider offline');
    return { ...reply(''), finishReason: 'tool_calls',
      toolCalls: [{ name: 'read_file', arguments: { path: 'test.txt' }, id: 'call-1' }] };
  }), { toolExecutor: async () => ({ output: { content: 'preview' }, artifactOutput: 'full evidence' }) });
  expect(result.run.status).toBe('completed');
  expect(result.usage.totalTokens).toBe(45);
  expect(result.invocations).toMatchObject([{ runId: result.run.id, stepId: 'B', status: 'done' }]);
  expect(app.store.runtime.listToolInvocationsByRun(result.run.id)[0].id).toBe(result.invocations[0].id);
  expect(result.artifacts).toMatchObject([{ runId: result.run.id, toolCallId: 'call-1' }]);
  expect(app.store.runtime.listArtifactsBySession(session.id)).toEqual(result.artifacts);
  expect(await readFile(join(session.workspaceDir, result.artifacts[0].relPath), 'utf8')).toBe('full evidence');
  expect(prompts[0]).toContain('earlier evidence');
  expect(prompts.at(-1)).toContain('B recovered');
  expect(prompts.at(-1)).not.toContain('earlier evidence');
  expect(events().find(e => e.kind === 'dag.completed')?.payload.nodeRunCounts).toEqual({ B: 2, C: 1 });
});

it('honors a returned failure as well as thrown failures and preserves the successful sibling', async () => {
  plan(step('A'), step('B'));
  let reject = true;
  app.runtimeHooks.register({ id: 'm4-reject-once', beforeStep({ stepId }) {
    if (stepId === 'B' && reject) {
      reject = false;
      return { action: 'reject', reason: 'missing precondition' };
    }
  } });
  const result = await run(model(async ({ messages }) => reply(messages.at(-1)!.content)), { hooks: app.runtimeHooks });
  expect(result.run.status).toBe('completed');
  expect(saved()[1].summary).toContain('missing precondition');
  expect(events().find(e => e.kind === 'dag.completed')?.payload.nodeRunCounts).toEqual({ A: 1, B: 2 });
});

it('honors the shared request budget without launching a dependent or emitting completion', async () => {
  plan(step('A'), step('B', 'A'));
  const result = await run(model(async () => reply('summary')), { budget: { maxModelRequests: 1 } });
  expect(result.run).toMatchObject({ status: 'budget_exhausted', budgetExhaustionReason: 'max_model_requests' });
  expect(saved().map(s => s.status)).toEqual(['done', 'pending']);
  expect(events().some(e => e.kind === 'task.completed')).toBe(false);
});

it('charges failed requests to the shared budget before retrying', async () => {
  plan(step('A'), step('B'));
  const complete = vi.fn(async () => { throw new Error('provider unavailable'); });
  const result = await run(model(complete), { budget: { maxModelRequests: 1 } });
  expect(complete).toHaveBeenCalledTimes(1);
  expect(result.run).toMatchObject({ status: 'budget_exhausted', usage: { modelRequests: 1 } });
  expect(saved().map(s => s.status)).toEqual(['failed', 'pending']);
});

it('holds one workspace writer at a time and performs whole-plan verification once', async () => {
  plan(...['A', 'B', 'C', 'D', 'E'].map(id => step(id)));
  const verify = vi.fn(async () => ({ passed: false, summary: 'missing final deliverable' }));
  let live = 0, peak = 0;
  const result = await run(model(async () => {
    peak = Math.max(peak, ++live);
    await new Promise(resolve => setImmediate(resolve));
    live--;
    return reply('node evidence');
  }), { verifiers: [{ id: 'contract', name: 'contract', kind: 'custom', run: verify }] });
  expect(peak).toBe(1);
  expect(verify).toHaveBeenCalledTimes(1);
  expect(result.run.status).toBe('failed');
  expect(result.verification?.status).toBe('failed');
  expect(events().some(e => e.kind === 'task.completed' || e.kind === 'dag.completed')).toBe(false);
});

it('keeps isolated branches on the original linear context', async () => {
  plan(step('A'), step('B'));
  const result = await run(model(async ({ messages }) => reply(messages[1].content)), { branchId: 'isolated' });
  expect(result.finalText).toBe('old history');
  expect(saved()).toEqual(session.planSteps);
});

it('prevents a queued sibling from re-saving a rolled back transition and releases the lease', async () => {
  plan(step('A'), step('B'));
  app.store.getRawDb().exec(`CREATE TRIGGER corrupt_plan AFTER UPDATE OF plan_steps_json ON sessions
    WHEN json_extract(NEW.plan_steps_json, '$[0].status') = 'in_progress'
      AND json_extract(NEW.plan_steps_json, '$[1].status') = 'pending' BEGIN
      UPDATE sessions SET plan_steps_json = '[]' WHERE id = NEW.id;
    END`);
  await expect(run(model(async () => reply('sibling')))).rejects.toThrow('readback');
  expect(saved()[0]).toEqual(step('A'));
  expect(saved()[1]).toEqual(step('B'));
  expect(app.store.runtime.getLatestRun(session.id)?.status).toBe('failed');
  expect(app.store.runtime.getActiveLease(session.id)).toBeUndefined();
});

it.each([false, true])('aborts a live subagent via HTTP and verifies cleanup (async=%s)', async background => {
  const runner = app.kernel.services.require<CustomSubagentDispatcher & SubagentOrchestratorService>('agents.runner');
  let started: AbortSignal | undefined;
  const running = runner({
    session, kernel: app.kernel, args: { task: 'wait for cancellation', async: background },
    signal: AbortSignal.timeout(15000), modelClient: model(({ signal }) => {
      started = signal;
      return new Promise((_, reject) => signal!.addEventListener('abort', () => reject(signal!.reason), { once: true }));
    }),
  });
  await vi.waitFor(() => expect(started).toBeDefined());
  const [task] = app.store.agents.listTasks(session.id);
  expect(task.status).toBe('running');
  const url = '/' + session.id + '/subagents';
  const cancel = url + '/' + task.id + '/cancel';
  expect((await request(url + '/unknown/cancel', 'POST')).status).toBe(404);
  expect((await request('/unknown/subagents/' + task.id + '/cancel', 'POST')).status).toBe(404);
  expect(runner.cancelTask('another-session', task.id)).toBe(false);
  expect(started!.aborted).toBe(false);
  const response = await request(cancel, 'POST');
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ ok: true, status: 'cancelled' });
  expect(started!.aborted).toBe(true);
  const result = await running;
  if (background) {
    expect(app.store.async.getTask(task.id)).toMatchObject({ status: 'killed', endedAt: expect.any(String) });
    expect(app.asyncCoordinator.hasPendingFiniteTasks(session.id)).toBe(false);
  } else expect(result.output).toMatchObject({ status: 'cancelled' });
  expect(await (await request(url)).json()).toMatchObject({
    tasks: [{ id: task.id, status: 'cancelled', endedAt: expect.any(String) }],
  });
  expect((await request(cancel, 'POST')).status).toBe(409);
  expect(runner.cancelTask(session.id, task.id)).toBe(false);
  await app.shutdown();
  await start();
  expect(app.store.agents.listTasks(session.id)[0]).toMatchObject({ status: 'cancelled', endedAt: expect.any(String) });
});
