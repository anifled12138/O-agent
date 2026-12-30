import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { MockModelClient } from '@harness/provider';
import { runAgentRuntime } from '@harness/runtime';
import { HarnessServerApp } from '../src/app.js';

it('persists all input kinds, rolls back failed delivery, and detects real CAS file cycles', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'o-inbox-'));
  const make = () => new HarnessServerApp({ dataDir: path.join(dir, 'data'),
    runtimeId: 'test', runtimeName: 'test', runtimeKind: 'local', masterSecret: 'test-secret-12345678' });
  let server = make();
  try {
    await server.init();
    const res = await server.app.request('/api/v2/sessions', { method: 'POST',
      headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ title: 'test' }) });
    const { session } = await res.json() as { session: { id: string; workspaceDir: string } };
    const sessionId = session.id;
    server.runManager.steer(sessionId, 'first');
    const follow = server.runManager.steer(sessionId, 'continue', 'follow_up');
    server.store.async.enqueueInbox({ sessionId, sourceTaskId: 'task', kind: 'timer_fired', message: 'timer' });
    server.runManager.steer(sessionId, 'second');
    await server.shutdown();
    server = make();
    let offered = '';
    server.runManager.setFollowUpDispatcher((_id, _prompt, id) => { offered = id; throw Error('offline'); });
    await server.init();
    await Promise.resolve();
    expect(offered).toBe(follow.id);
    const queue = server.runManager.steeringQueue;
    expect(queue.listPending(sessionId)).toHaveLength(4);
    expect(() => queue.drainSteering(sessionId, msg => {
      server.store.runtime.appendTurn({ id: msg.id, sessionId, runId: 'failed', stepIndex: 0, role: 'steering',
        content: msg.content, createdAt: msg.createdAt });
      throw Error('interrupted');
    })).toThrow('interrupted');
    expect(server.store.runtime.listTurnsByRun('failed')).toHaveLength(0);
    expect(queue.listPending(sessionId)).toHaveLength(4);
    const { workspaceDir } = session;
    await fs.writeFile(path.join(workspaceDir, 'test.txt'), 'A');
    const seen: string[] = [];
    const modelClient = new MockModelClient((req, i) => {
      if (!i) seen.push(...req.messages.map(m => m.content));
      return {
        content: i < 3 ? '' : 'done',
        toolCalls: i < 3 ? [{ id: 'w' + i, name: 'write_file',
          arguments: { path: 'test.txt', content: i === 1 ? 'A' : 'B' } }] : [],
        usage: { promptTokens: 1, completionTokens: 1, cachedPromptTokens: 0, totalTokens: 2 },
        finishReason: i < 3 ? 'tool_calls' : 'stop', model: 'mock', latencyMs: 1,
      };
    });
    const result = await runAgentRuntime({ sessionId, workspaceDir, systemPrompt: 'test',
      userPrompt: follow.content, inboxIds: [follow.id], steeringQueue: queue,
      hooks: server.runtimeHooks, kernel: server.kernel, persistence: server.store.runtime, modelClient });
    expect(result.run.status).toBe('completed');
    expect(seen.slice(-3)).toEqual(['first', 'timer', 'second'].map(s => expect.stringContaining(s)));
    expect(queue.listPending(sessionId)).toHaveLength(0);
    expect(() => queue.accept(sessionId, [follow.id], () => {})).toThrow(/already delivered/);
    const events = server.kernel.events.getTaskEvents(sessionId);
    expect(events.some(e => e.kind === 'run.guidance' && e.payload.reason === 'cycle')).toBe(true);
    expect(events.filter(e => e.kind === 'run.step_reviewed').at(-1)?.payload.cycle)
      .toMatchObject({ period: 2, path: 'test.txt', source: 'file' });
    expect(await fs.readFile(path.join(workspaceDir, 'test.txt'), 'utf8')).toBe('B');
    await server.shutdown();
    server = make();
    expect(server.store.async.listPendingInbox(sessionId)).toHaveLength(0);
    expect(server.store.runtime.listTurnsByRun(result.run.id).filter(t => t.role === 'steering')).toHaveLength(2);
    expect(result.run.taskState?.constraints.join(' ')).not.toContain('timer');
  } finally {
    await server.shutdown();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

it('resumes queued follow-ups FIFO once after restart and coalesces wakeups separately', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'o-resume-'));
  const make = () => new HarnessServerApp({ dataDir: path.join(dir, 'data'),
    runtimeId: 'test', runtimeName: 'test', runtimeKind: 'local', masterSecret: 'test-secret-12345678' });
  let server = make();
  try {
    await server.init();
    const create = async () => {
      const res = await server.app.request('/api/v2/sessions', { method: 'POST',
        headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ title: 'test' }) });
      return (await res.json() as { session: { id: string } }).session.id;
    };
    const a = await create();
    const b = await create();
    server.runManager.steer(a, 'one', 'follow_up');
    server.runManager.steer(a, 'two', 'follow_up');
    for (const id of ['timerA', 'timerB']) {
      server.store.async.enqueueInbox({ sessionId: b, sourceTaskId: id, kind: 'timer_fired', message: id });
    }
    await server.shutdown();
    server = make();
    const prompts: string[] = [];
    (server as unknown as { resolveModelClient: () => MockModelClient }).resolveModelClient = () =>
      new MockModelClient(req => {
        prompts.push(req.messages.at(-1)!.content.split('\n\n[本轮参考上下文')[0]);
        return { content: 'done', toolCalls: [], finishReason: 'stop', model: 'mock', latencyMs: 1,
          usage: { promptTokens: 1, completionTokens: 1, cachedPromptTokens: 0, totalTokens: 2 } };
      });
    await server.init();
    await vi.waitFor(() => {
      expect(prompts.length).toBe(3);
      expect(server.runManager.getActiveSessionIds()).toEqual([]);
    }, { timeout: 6000 });
    expect(prompts.filter(p => !p.includes('timerA'))).toEqual(['one', 'two']);
    expect(prompts.find(p => p.includes('timerA'))).toContain('timerB');
    expect(server.store.async.pendingSessions()).toEqual([]);
    expect(server.store.listMessages(a).filter(m => m.role === 'user').map(m => m.content)).toEqual(['one', 'two']);
  } finally {
    await server.shutdown();
    await fs.rm(dir, { recursive: true, force: true });
  }
});
