import { mkdtemp, rm } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import { AsyncTaskStore } from '../src/store-async.js';
import { runSmartDag } from '../src/plugins/dag-runtime.js';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { MockModelClient } from '@harness/provider';
import type { SteeringMessage } from '@harness/protocol';
import { HarnessServerApp } from '../src/app.js';
import type { StreamEvent } from '../src/agent-runner.js';

let dir: string, id: string, server: HarnessServerApp, client: MockModelClient;
async function open() {
  server = new HarnessServerApp({ dataDir: dir, runtimeId: 'test', runtimeName: 'test', runtimeKind: 'local',
    masterSecret: 'test-secret-12345678' });
  Object.assign(server, { resolveModelClient: () => client });
  await server.init();
}
function request(route: string, method = 'GET', data?: object) {
  return server.app.request('/api/v2/sessions' + (id ? '/' + id : '') + route, {
    method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data),
  });
}
async function steer(content: string, mode = 'steer') {
  const response = await request('/steer', 'POST', { mode, content });
  expect(response.status).toBe(200);
  return ((await response.json()) as { item: SteeringMessage }).item;
}
async function detail() {
  return (await request('')).json() as Promise<{ activeRunId: string | null; pendingSteering: SteeringMessage[];
    messages: { id: string; role: string; content: string }[] }>;
}
async function chat() {
  const response = await request('/chat', 'POST', { content: 'initial' });
  const text = await response.text();
  expect(response.status).toBe(200);
  return text.split('\n').filter(line => line.startsWith('data:')).map(line => JSON.parse(line.substring('data:'.length)) as StreamEvent);
}
beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), 'steering-'));
  client = new MockModelClient(() => ({ content: 'done', toolCalls: [], finishReason: 'stop', model: 'mock',
    latencyMs: 1, usage: { promptTokens: 1, completionTokens: 1, cachedPromptTokens: 0, totalTokens: 2 } }));
  await open();
  id = '';
  id = ((await (await request('', 'POST', { title: 'test' })).json()) as { session: { id: string } }).session.id;
});
afterEach(async () => {
  await server.shutdown();
  await rm(dir, { recursive: true, force: true });
});

it('filters telemetry, checks revisions, preserves edits on restart and withdraws only pending user input', async () => {
  for (const mode of ['unknown', null, false, '']) {
    expect((await request('/steer', 'POST', { mode, content: 'bad' })).status).toBe(400);
  }
  expect((await request('/steer', 'POST', { mode: 'interrupt', content: 'idle' })).status).toBe(409);
  const item = await steer('first');
  const route = '/steer/' + item.id;
  expect(await (await request(route, 'PATCH', { content: 'edited', mode: 'follow_up', expectedRevision: 1 })).json())
    .toMatchObject({ item: { id: item.id, content: 'edited', mode: 'follow_up', revision: 2 } });
  expect((await request(route, 'PATCH', { mode: 'steer', expectedRevision: 1 })).status).toBe(409);
  expect((await request(route, 'DELETE', { expectedRevision: 1 })).status).toBe(409);
  expect((await request(route, 'PATCH', { mode: 'steer', expectedRevision: 2 })).status).toBe(200);
  await server.shutdown();
  await open();
  const task = server.store.async.enqueueInbox({ sessionId: id, sourceTaskId: 't', kind: 'timer_fired', message: 'tick' });
  expect(await detail()).toMatchObject({ activeRunId: null, pendingSteering: [{ id: item.id, mode: 'steer',
    content: 'edited', revision: 3, priority: 0 }] });
  expect((await request('/steer/' + task.id, 'PATCH', { content: 'no' })).status).toBe(404);
  expect((await request('/steer/' + task.id, 'DELETE')).status).toBe(404);
  expect(await (await request(route, 'DELETE', { expectedRevision: 3 })).json()).toEqual({ ok: true, deletedId: item.id, pending: [] });
  expect((await request(route, 'DELETE')).status).toBe(404);
  expect(server.runManager.listPendingSteering(id)).toMatchObject([{ id: task.id, source: 'async' }]);
});

it('commits a single visible bubble with the steering turn and emits it before injection', async () => {
  let item!: SteeringMessage;
  client.streamComplete = async req => {
    if (!item) {
      item = await steer('change course');
      server.store.async.enqueueInbox({ sessionId: id, sourceTaskId: 't', kind: 'timer_fired', message: 'tick' });
    }
    return client.complete(req);
  };
  const events = await chat();
  const users = events.filter(e => e.type === 'user_message');
  expect(users.map(e => e.message.content)).toEqual(['initial', 'change course']);
  expect(users[1].message.id).toBe(item.id);
  expect(events.indexOf(users[1])).toBeLessThan(events.findIndex(e => e.type === 'steering_injected'));
  expect(events).toContainEqual(expect.objectContaining({ type: 'steering_queue_updated', pending: [item] }));
  expect(server.store.runtime.listTurnsBySession(id, -1).filter(t => t.id === item.id)).toMatchObject([{ role: 'steering' }]);
  expect((await request('/steer/' + item.id, 'PATCH', { content: 'late' })).status).toBe(409);
  expect((await request('/steer/' + item.id, 'DELETE')).status).toBe(409);
  await server.shutdown();
  await open();
  for (const view of [await detail(), await detail()]) {
    expect(view.messages.filter(m => m.role === 'user').map(m => m.id)).toEqual(users.map(e => e.message.id));
    expect(view.pendingSteering).toEqual([]);
  }
});

it.each([false, true])('interrupts streaming after durable enqueue, promotion=%s', async promote => {
  const prompts: string[] = [];
  let target: string | null = null;
  let old: SteeringMessage | undefined;
  let response!: Response;
  let aborted = false;
  client.streamComplete = async (req, callbacks) => {
    prompts.push(req.messages.at(-1)!.content.split('\n\n[本轮参考上下文')[0]);
    if (prompts.length === 1) {
      callbacks.onTextDelta?.('partial');
      target = (await detail()).activeRunId;
      await steer('ordinary', 'follow_up');
      if (promote) old = await steer('urgent');
      const stale = await request('/steer', 'POST', { mode: 'interrupt', content: 'wrong', expectedRunId: 'stale' });
      if (stale.status !== 409) throw new Error('Unexpected stale interrupt');
      response = old
        ? await request('/steer/' + old.id + '/interrupt', 'POST', { expectedRunId: target, expectedRevision: old.revision })
        : await request('/steer', 'POST', { mode: 'interrupt', content: 'urgent', expectedRunId: target });
      aborted = !!req.signal?.aborted;
      req.signal!.throwIfAborted();
    }
    return client.complete(req);
  };
  const events = await chat();
  expect(response.status).toBe(200);
  const data = await response.json() as { item: SteeringMessage };
  expect(data).toMatchObject({ interruptedRunId: target, delivery: 'interrupting',
    pending: [{ content: 'urgent', priority: 1, revision: promote ? 2 : 1 }, { content: 'ordinary' }] });
  if (old) expect(data.item.id).toBe(old.id);
  expect(aborted).toBe(true);
  expect(events).toContainEqual(expect.objectContaining({ type: 'run_status', runId: target }));
  expect(events.at(-1)).toMatchObject({ type: 'done', runStatus: 'cancelled' });
  // Each completed run can synchronously dispatch the next queued turn.
  while (server.runManager.isRunning(id)) {
    const current = server.runManager.subscribe(id, () => {});
    try {
      await current.promise;
    } finally {
      current.unsubscribe();
    }
  }
  expect(prompts).toEqual(['initial', 'urgent', 'ordinary']);
  expect((await detail()).messages.filter(m => m.role === 'user')).toMatchObject([
    { content: 'initial' }, { id: data.item.id, content: 'urgent' }, { content: 'ordinary' },
  ]);
  expect(server.store.runtime.getActiveLease(id)).toBeFalsy();
});

it('stops without resuming and leaves async notifications intact', async () => {
  const run = server.runManager.startRun(id, ({ signal }) => new Promise<void>(resolve =>
    signal.addEventListener('abort', () => resolve(), { once: true })));
  await steer('later', 'follow_up');
  await steer('now');
  server.store.async.enqueueInbox({ sessionId: id, sourceTaskId: 't', kind: 'timer_fired', message: 'tick' });
  await request('/stop', 'POST');
  await run.promise;
  expect(server.runManager.canDispatch(id)).toBe(false);
  expect(server.runManager.listPendingSteering(id)).toMatchObject([{ source: 'async' }]);
  expect(await detail()).toMatchObject({ messages: [], activeRunId: null, pendingSteering: [] });
});

it('rolls back delivery, turn and bubble together when bubble readback fails', async () => {
  const item = await steer('rollback');
  const save = server.store.saveMessage.bind(server.store);
  const spy = vi.spyOn(server.store, 'saveMessage').mockImplementation(message => {
    save(message.id === item.id ? { ...message, content: 'corrupted' } : message);
  });
  const events = await chat();
  spy.mockRestore();
  expect(events.some(e => e.type === 'user_message' && e.message.id === item.id)).toBe(false);
  expect(events.some(e => e.type === 'steering_injected')).toBe(false);
  expect(server.store.runtime.listTurnsBySession(id, -1).some(t => t.id === item.id)).toBe(false);
  expect((await detail()).messages.some(m => m.id === item.id)).toBe(false);
  expect((await detail()).pendingSteering).toEqual([item]);
});

it('promotes late input after cleanup and rejects changes during admission', async () => {
  const manager = server.runManager;
  let late!: SteeringMessage;
  const run = manager.startRun(id, async () => {
    late = manager.steer(id, 'late');
  });
  await run.promise;
  const route = '/steer/' + late.id;
  expect((await request(route, 'PATCH', { content: 'too late' })).status).toBe(409);
  expect((await request(route, 'DELETE')).status).toBe(409);
  await manager.subscribe(id, () => {}).promise;
  expect((await detail()).messages.filter(m => m.role === 'user')).toMatchObject([{ id: late.id, content: 'late' }]);
  expect(manager.listUserPendingSteering(id)).toEqual([]);
});

it('waits for executor cleanup and retains the priority row when reconciliation blocks dispatch', async () => {
  const manager = server.runManager;
  let release!: () => void;
  const cleanup = new Promise<void>(resolve => { release = resolve; });
  const run = manager.startRun(id, async () => cleanup);
  const item = await steer('first');
  const route = '/steer/' + item.id + '/interrupt';
  const blocked = vi.spyOn(server.store.runtime, 'pendingEffects').mockReturnValue(
    [{ id: 'unresolved' }] as ReturnType<typeof server.store.runtime.pendingEffects>);
  try {
    expect((await request(route, 'POST', { expectedRevision: 2 })).status).toBe(409);
    expect(run.abortController.signal.aborted).toBe(false);
    expect((await request(route, 'POST', { expectedRevision: 1 })).status).toBe(200);
    expect(run.abortController.signal.aborted).toBe(true);
    expect(manager.getActiveRunId(id)).toBe(run.runId);
    expect(blocked).not.toHaveBeenCalled();
  } finally {
    release();
    await run.promise;
    blocked.mockRestore();
  }
  expect(manager.isRunning(id)).toBe(false);
  expect(await detail()).toMatchObject({ messages: [], pendingSteering: [{ id: item.id, priority: 1 }] });
  manager.resumePending(id);
  await manager.subscribe(id, () => {}).promise;
  expect((await detail()).messages[0]).toMatchObject({ id: item.id, content: 'first' });
});

it('migrates the original inbox idempotently and rejects a stale acceptance snapshot', () => {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec(`CREATE TABLE session_inbox (id TEXT PRIMARY KEY, session_id TEXT NOT NULL,
      source_task_id TEXT NOT NULL, kind TEXT NOT NULL, message TEXT NOT NULL, delivered_at TEXT, created_at TEXT NOT NULL);
      INSERT INTO session_inbox VALUES('old','session','','steer','original',NULL,'created')`);
    const store = new AsyncTaskStore(db);
    expect(store.listUserPendingSteering('session')).toMatchObject([{ id: 'old', revision: 1, priority: 0 }]);
    store.updateUserSteering('session', 'old', { content: 'new' });
    const reopened = new AsyncTaskStore(db);
    const write = vi.fn();
    expect(() => reopened.steeringInbox().accept('session', ['old'], write, new Map([['old', 1]]))).toThrow(/changed/);
    expect(write).not.toHaveBeenCalled();
    expect(reopened.listUserPendingSteering('session')).toMatchObject([{ id: 'old', revision: 2, content: 'new' }]);
  } finally {
    db.close();
  }
});

it('consumes steering once on the DAG parent and carries it into dependent nodes', async () => {
  const session = server.store.getSession(id)!;
  session.planSteps = [
    { id: 'A', title: 'first', goal: 'first', status: 'pending' },
    { id: 'B', title: 'next', goal: 'next', status: 'pending', dependsOn: ['A'] },
  ];
  server.store.saveSession(session);
  const item = await steer('shared constraint');
  const consumed = vi.fn();
  const seen: string[][] = [];
  client.streamComplete = async req => {
    seen.push(req.messages.map(m => m.content));
    return client.complete(req);
  };
  const result = await runSmartDag({ sessionId: id, workspaceDir: session.workspaceDir, kernel: server.kernel,
    systemPrompt: 'test', userPrompt: 'plan', modelClient: client, steeringQueue: server.runManager.steeringQueue,
    onSteeringConsumed: consumed }, server.store);
  expect(result.run.status).toBe('completed');
  expect(consumed).toHaveBeenCalledTimes(1);
  expect(seen).toHaveLength(2);
  for (const messages of seen) expect(messages.filter(text => text.includes(item.content))).toHaveLength(1);
  expect(server.store.runtime.listTurnsByRun(result.run.id).filter(t => t.role === 'steering'))
    .toMatchObject([{ id: item.id, stepId: 'A' }]);
});
