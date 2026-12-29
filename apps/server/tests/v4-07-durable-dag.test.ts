import { spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { MockModelClient, type CompletionResponse } from '@harness/provider';
import { runRealAgentTurn } from '../src/agent-runner.js';
import { HarnessServerApp } from '../src/app.js';
import { runSmartDag } from '../src/plugins/dag-runtime.js';
import type { ChatSession, PlanStep } from '../src/store.js';
import type { DagStore } from '../src/store-dag.js';

let root: string, app: HarnessServerApp, session: ChatSession;
const config = () => ({ dataDir: root, runtimeId: 'dag-test', runtimeKind: 'local' as const,
  runtimeName: 'DAG test', masterSecret: 'test' });
async function start() {
  app = new HarnessServerApp(config());
  await app.init();
}
async function restart() {
  await app.shutdown();
  await start();
}
const step = (id: string, ...dependsOn: string[]): PlanStep => ({
  id, title: 'Node ' + id, goal: 'Goal ' + id, status: 'pending', dependsOn,
});
function plan(...steps: PlanStep[]) {
  session.planSteps = steps;
  app.store.saveSession(session);
}
const request = (suffix = '', body?: unknown, id = session.id) =>
  app.app.request('/api/v2/sessions/' + id + '/dag' + suffix, {
    method: suffix ? 'POST' : 'GET', body: JSON.stringify(body),
  });
async function graph(suffix = '', body?: unknown) {
  const response = await request(suffix, body);
  expect(response.status).toBe(200);
  return await response.json() as ReturnType<DagStore['graph']>;
}
const nodes = () => app.store.dag.listDagNodes(session.id);
const saved = () => app.store.getSession(session.id)!.planSteps;
const reply = (content: string): CompletionResponse => ({
  content, toolCalls: [], finishReason: 'stop', model: 'mock', latencyMs: 1,
  usage: { promptTokens: 10, completionTokens: 5, cachedPromptTokens: 0, totalTokens: 15 },
});
const run = (respond: (prompt: string) => string = prompt => 'answer ' + prompt[1]) =>
  runSmartDag({ kernel: app.kernel, sessionId: session.id, workspaceDir: session.workspaceDir,
    userPrompt: 'assemble', systemPrompt: 'test', priorMessages: [],
    modelClient: new MockModelClient(({ messages }) => reply(respond(messages.at(-1)!.content))),
  }, app.store);

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'dag-restart-'));
  await start();
  const response = await app.app.request('/api/v2/sessions', {
    method: 'POST', body: JSON.stringify({ workspaceDir: join(root, 'work') }),
  });
  session = (await response.json() as { session: ChatSession }).session;
  plan(step('A'), step('B'), step('C', 'A', 'B'));
});
afterEach(async () => {
  vi.restoreAllMocks();
  await app.shutdown();
  await rm(root, { recursive: true, force: true });
});

it('recovers a process lost inside C, then resumes only C using both committed summaries', async () => {
  await app.shutdown();
  const cwd = fileURLToPath(new URL('../../../', import.meta.url));
  // Exit inside the real provider callback, before finally blocks can release the lease or save C.
  const child = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', `
    import { HarnessServerApp } from './apps/server/src/app.ts';
    import { runSmartDag } from './apps/server/src/plugins/dag-runtime.ts';
    import { MockModelClient } from '@harness/provider';
    const app = new HarnessServerApp(JSON.parse(process.env.DAG_CONFIG));
    await app.init();
    const session = app.store.getSession(process.env.DAG_SESSION);
    await runSmartDag({ kernel: app.kernel, sessionId: session.id, workspaceDir: session.workspaceDir,
      userPrompt: 'assemble', systemPrompt: 'test', priorMessages: [],
      modelClient: new MockModelClient(({ messages }) => {
        const id = messages.at(-1).content[1];
        if (id === 'C') process.exit(42);
        return { content: 'proof ' + id, toolCalls: [], finishReason: 'stop', model: 'mock', latencyMs: 1,
          usage: { promptTokens: 10, completionTokens: 5, cachedPromptTokens: 0, totalTokens: 15 } };
      }),
    }, app.store);
    process.exit(1);
  `], { cwd, encoding: 'utf8', timeout: 20000, env: { ...process.env, DAG_CONFIG: JSON.stringify(config()),
    DAG_SESSION: session.id, TSX_TSCONFIG_PATH: join(cwd, 'tsconfig.typecheck.json') } });
  const disk = new DatabaseSync(join(root, 'harness.db'), { readOnly: true });
  const before = disk.prepare('SELECT node_id, status, attempt_count FROM dag_node_runs ORDER BY node_id').all();
  disk.close();
  await start();
  expect(child.status, child.error?.message ?? child.stderr).toBe(42);
  expect(before).toEqual([
    { node_id: 'A', status: 'done', attempt_count: 1 },
    { node_id: 'B', status: 'done', attempt_count: 1 },
    { node_id: 'C', status: 'running', attempt_count: 1 },
  ]);
  const [a, b, c] = nodes();
  expect(c).toMatchObject({ status: 'interrupted', attemptCount: 1, failureReason: expect.any(String),
    startedAt: expect.any(String), endedAt: expect.any(String), durationMs: expect.any(Number) });
  expect(saved().map(s => s.status)).toEqual(['done', 'done', 'interrupted']);
  expect(app.store.runtime.getActiveLease(session.id)).toBeUndefined();
  for (const node of [a, b]) {
    expect(node).toMatchObject({ status: 'done', attemptCount: 1, summary: 'proof ' + node.id });
    expect(app.store.getCheckpoint(node.checkpointId!)?.sessionId).toBe(session.id);
  }
  const respond = vi.fn(() => 'joined');
  expect((await run(respond)).run.status).toBe('completed');
  expect(respond).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('[C] Node C'));
  expect(respond).toHaveBeenCalledWith(expect.stringContaining('[A] proof A\n[B] proof B'));
  await restart();
  expect(nodes()).toMatchObject([a, b, { id: 'C', status: 'done', attemptCount: 2, summary: 'joined' }]);
  expect(nodes()[2].failureReason).toBeUndefined();
});

it('retries only the target and its transitive dependents across restart', async () => {
  plan(step('A'), step('B'), step('C', 'A', 'B'), step('D', 'C'));
  await run();
  const sibling = nodes()[1];
  const changed = await graph('/nodes/A/retry');
  expect(changed.nodes.map(n => n.status)).toEqual(['pending', 'done', 'invalidated', 'invalidated']);
  expect(saved().map(s => s.status)).toEqual(['pending', 'done', 'invalidated', 'invalidated']);
  expect(changed.nodes.filter(n => n.id !== 'B').every(n => !n.summary && !n.checkpointId)).toBe(true);
  await restart();
  expect(await graph()).toEqual(changed);
  const calls: string[] = [];
  await run(prompt => { calls.push(prompt[1]); return 'new ' + prompt[1]; });
  expect(calls).toEqual(['A', 'C', 'D']);
  expect(nodes()[1]).toEqual(sibling);
  expect(nodes().map(n => n.attemptCount)).toEqual([2, 1, 2, 2]);
});

it('seeds the plan on skip, preserves the reason and unblocks downstream after restart', async () => {
  plan(step('A'), step('C', 'A'));
  expect((await graph()).edges).toEqual([{ from: 'A', to: 'C' }]);
  expect(nodes()).toEqual([]);
  const changed = await graph('/nodes/A/skip', { reason: 'supplied offline' });
  expect(changed.nodes[0]).toMatchObject({ status: 'skipped', attemptCount: 0, summary: 'supplied offline' });
  await restart();
  expect(await graph()).toEqual(changed);
  expect(saved()[0]).toMatchObject({ status: 'skipped', summary: 'supplied offline' });
  const respond = vi.fn(() => 'joined');
  await run(respond);
  expect(respond).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('[A] supplied offline'));
  expect(nodes().map(n => [n.status, n.attemptCount])).toEqual([['skipped', 0], ['done', 1]]);
  await run(respond);
  expect(respond).toHaveBeenCalledTimes(1);
});

it('tracks automatic failures, clears the reason on retry and rolls back both projections on corruption', async () => {
  await run(() => { throw new Error('model offline'); });
  expect(nodes()[0]).toMatchObject({ status: 'failed', attemptCount: 2, failureReason: 'model offline' });
  const before = await graph();
  const db = app.store.getRawDb();
  db.exec(`CREATE TRIGGER corrupt_dag AFTER UPDATE ON dag_node_runs WHEN NEW.node_id='C'
    BEGIN UPDATE dag_node_runs SET attempt_count=99 WHERE node_id='C'; END;`);
  const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  expect((await request('/nodes/A/retry')).status).toBe(500);
  expect(logged).toHaveBeenCalledWith('Unhandled server error', expect.objectContaining({ message: 'DAG node readback failed' }));
  expect(await graph()).toEqual(before);
  expect(saved()[0]).toMatchObject({ status: 'failed', failureReason: 'model offline' });
  db.exec('DROP TRIGGER corrupt_dag');
  expect((await graph('/nodes/A/retry')).nodes[0].failureReason).toBeUndefined();
  expect(saved()[0].failureReason).toBeUndefined();
});

it('protects a manual skip when the host starts a turn with a stale session object', async () => {
  await graph('/nodes/A/skip');
  const calls: string[] = [];
  const turn = (taskMode: 'continue' | 'new') => runRealAgentTurn({
    kernel: app.kernel, store: app.store, session, bootstrap: app.bootstrap, hooks: app.runtimeHooks,
    approvalBroker: app.approvalBroker, userContent: 'assemble', taskMode, runtimeStrategyId: 'react-dag',
    signal: AbortSignal.timeout(10000), emit: () => undefined,
    modelClient: new MockModelClient(({ messages }) => {
      calls.push(messages.at(-1)!.content);
      return reply('response');
    }),
  });
  expect((await turn('continue')).run?.status).toBe('completed');
  expect(calls).toHaveLength(2);
  expect(calls[1]).toContain('[A] 用户手动跳过');
  expect(nodes().map(n => n.attemptCount)).toEqual([0, 1, 1]);
  expect((await turn('new')).content).toBe('response');
  expect(calls).toHaveLength(3);
  expect(nodes().map(n => n.status)).toEqual(['skipped', 'done', 'done']);
});

it('rejects missing resources, malformed reasons and edits under a live foreign lease', async () => {
  expect((await request('/nodes/A/skip', undefined, 'missing')).status).toBe(404);
  expect((await request('/nodes/missing/retry')).status).toBe(404);
  expect((await request('/nodes/A/skip', { reason: 42 })).status).toBe(400);
  app.store.dag.apply(session, 'A', { status: 'running' });
  const now = new Date().toISOString();
  expect(app.store.runtime.acquireRunLease({ sessionId: session.id, runId: 'busy', ownerRuntimeId: 'foreign',
    ownerPid: process.pid, acquiredAt: now, heartbeatAt: now, expiresAt: new Date(Date.now() + 60000).toISOString() })).toBe(true);
  await restart();
  expect(nodes()[0].status).toBe('running');
  expect((await request('/nodes/A/skip')).status).toBe(409);
  expect((await request('/nodes/B/retry')).status).toBe(409);
  expect(nodes()[0].attemptCount).toBe(1);
});
