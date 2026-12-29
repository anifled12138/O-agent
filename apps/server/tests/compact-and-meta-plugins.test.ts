import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { MockModelClient, type CompletionResponse } from '@harness/provider';
import { defaultContextCompactor, resolveCompressAt, type ContextCompactorService } from '@harness/runtime';
import { runRealAgentTurn, type StreamEvent } from '../src/agent-runner.js';
import { HarnessServerApp } from '../src/app.js';
import type { ChatSession } from '../src/store.js';

let dir: string;
let server: HarnessServerApp;
let session: ChatSession;
let url: string;

async function open() {
  server = new HarnessServerApp({ dataDir: dir, runtimeId: 'compact', runtimeName: 'test',
    runtimeKind: 'local', masterSecret: 'test-only' });
  await server.init({ readOnly: true });
}
async function request(endpoint: string, body: unknown, method = 'POST') {
  return server.app.request(endpoint, { method, headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body) });
}
async function createSession() {
  const res = await request('/api/v2/sessions', {});
  return ((await res.json()) as { session: ChatSession }).session;
}
function history(count = 8, first = 'schema: users(id)') {
  for (let i = 0; i < count; i++) {
    server.store.saveMessage({ id: 'm' + i, sessionId: session.id, role: i % 2 ? 'assistant' : 'user',
      content: i ? 'history-' + i : first, toolCalls: [], createdAt: new Date(1000 * i).toISOString() });
  }
}
function response(toolCalls: CompletionResponse['toolCalls'] = []): CompletionResponse {
  return { content: toolCalls.length ? '' : 'done', toolCalls, model: 'mock', latencyMs: 1,
    finishReason: toolCalls.length ? 'tool_calls' : 'stop',
    usage: { promptTokens: 20, completionTokens: 10, totalTokens: 30, cachedPromptTokens: 0 } };
}
function turn(modelClient: MockModelClient, events: StreamEvent[], target = session) {
  return {
    session: target, modelClient, store: server.store, kernel: server.kernel, bootstrap: server.bootstrap,
    approvalBroker: server.approvalBroker, interactionBroker: server.interactionBroker,
    userContent: 'continue', signal: AbortSignal.timeout(10000),
    emit: (event: StreamEvent) => { events.push(event); },
  };
}

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'compact-'));
  await open();
  await request('/api/v2/providers', { kind: 'mock', baseUrl: 'mock://compact', name: 'Mock', model: 'mock',
    models: [{ id: 'mock', enabled: true, contextWindow: 128000, compressAt: 85 }], isDefault: true });
  session = await createSession();
  url = '/api/v2/sessions/' + session.id;
});
afterEach(async () => {
  vi.restoreAllMocks();
  await server.shutdown();
  await fs.rm(dir, { recursive: true, force: true });
});

describe('compact and run-bound plugins', () => {
  it('mounts real tools and revokes both the capability and service on disable', async () => {
    const plugins = {
      'core:context-compactor': ['compact_context'], 'core:plan': ['update_plan'],
      'core:interaction': ['ask_user'], 'core:ui-artifacts': ['render_ui'],
      'core:subagents': ['spawn_subagent', 'message_subagent'],
    };
    const names = () => server.kernel.listActiveCapabilities().map(c => c.name);
    for (const [id, tools] of Object.entries(plugins)) {
      expect(server.pluginCenter.listPlugins()).toContainEqual(expect.objectContaining({ id, enabled: true, tools }));
      expect(names()).toEqual(expect.arrayContaining(tools));
      await server.pluginCenter.togglePlugin(id, false);
      for (const name of tools) expect(names()).not.toContain(name);
      if (id === 'core:context-compactor') {
        expect(server.kernel.getService('context.compactor')).toBeUndefined();
        expect((await request(url + '/compact', {})).status).toBe(409);
      }
      await server.pluginCenter.togglePlugin(id, true);
      expect(names()).toEqual(expect.arrayContaining(tools));
    }
  });

  it('validates inputs, rolls back a failed cursor readback, and restores focused history after restart', async () => {
    history();
    for (const value of [49, 91, 75.5, '75']) {
      expect((await request(url, { compressAt: value }, 'PATCH')).status).toBe(400);
    }
    for (const body of [{ focus: 123 }, { keepRecentCount: -1 }, { keepRecentCount: 2.5 }]) {
      expect((await request(url + '/compact', body)).status).toBe(400);
    }
    await request(url, { compressAt: 60 }, 'PATCH');
    const db = server.store.getRawDb();
    db.exec(`CREATE TRIGGER break_cursor AFTER UPDATE OF compacted_summary ON sessions
      WHEN NEW.compacted_summary IS NOT NULL BEGIN
        UPDATE sessions SET compacted_up_to_msg_id = NULL WHERE id = NEW.id;
      END`);
    const options = { focus: '数据库 schema', keepRecentCount: 2 };
    expect((await request(url + '/compact', options)).status).toBe(409);
    expect(server.store.getSession(session.id)?.compactedSummary).toBeUndefined();
    db.exec('DROP TRIGGER break_cursor');
    const result = await (await request(url + '/compact', options)).json() as { summary: string };
    expect(result.summary).toContain(options.focus);
    await server.shutdown();
    await open();
    expect(server.store.getSession(session.id)).toMatchObject({
      compressAt: 60, compactedSummary: result.summary, compactedUpToMessageId: 'm5',
    });
    const prompts: string[] = [];
    const model = new MockModelClient(req => {
      prompts.push(...req.messages.map(m => m.content));
      return response();
    });
    await runRealAgentTurn(turn(model, []));
    expect(prompts[0]).toContain(result.summary);
    expect(prompts.slice(1)).toEqual(['history-6', 'history-7', 'continue']);
    await request(url, { compressAt: null }, 'PATCH');
    expect(server.store.getSession(session.id)?.compressAt).toBeNull();
    expect(await (await server.app.request(url)).json()).toMatchObject({ contextStats: { compressAt: 85 } });
  });

  it.each(['rates', 'taskTokens', 'maxTotalTokens'])('uses the session threshold and local summary under %s', async kind => {
    history(8, 'schema ' + 'x'.repeat(80_000));
    await request(url, { compressAt: 50 }, 'PATCH');
    const prompts: string[] = [];
    const model = new MockModelClient(req => {
      prompts.push(req.messages[0].content);
      return response();
    });
    model.config.contextWindow = 40000;
    model.config.compressAt = 90;
    if (kind === 'rates') model.config.rates = { input: 1, cached: 1, output: 2, budget: 1 };
    if (kind === 'taskTokens') model.config.taskTokens = 30000;
    const service = server.kernel.services.require<ContextCompactorService>('context.compactor');
    const compact = vi.spyOn(service, 'compact');
    const events: StreamEvent[] = [];
    const msg = await runRealAgentTurn({ ...turn(model, events),
      budget: kind === 'maxTotalTokens' ? { maxTotalTokens: 30000 } : undefined });
    expect(msg.run?.status).toBe('completed');
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toContain('本地摘要');
    expect(server.store.getSession(session.id)?.compactedUpToMessageId).toBe('m1');
    expect(events.some(e => e.type === 'context_compacted' && e.afterTokens < e.beforeTokens)).toBe(true);
    expect(compact.mock.calls.map(([p]) => [p.compressAt, p.localOnly, p.force])).toEqual([
      [50, true, true], [50, true, false],
    ]);
  });

  it('executes through a pinned lease, persists plan + UI + summary and releases the run context', async () => {
    history(8, 'schema ' + 'x'.repeat(3000));
    const events: StreamEvent[] = [];
    const html = '<b>chart</b>';
    const calls = [
      { id: 'plan', name: 'update_plan', arguments: { steps: [{ id: 'a', title: 'A', status: 'done' }] } },
      { id: 'chart', name: 'render_ui', arguments: { title: 'Chart', html } },
      { id: 'compact', name: 'compact_context', arguments: { focus: 'schema', keepRecentCount: 2 } },
    ];
    const model = new MockModelClient((req, idx) => {
      if (!idx) return response(calls);
      expect(req.messages.some(m => m.content.includes('[上下文动态压缩摘要]'))).toBe(true);
      expect(req.messages.find(m => m.toolName === 'render_ui')?.content).toContain('"rendered":true');
      expect(req.messages.find(m => m.toolName === 'render_ui')?.content).not.toContain(html);
      return response();
    });
    const msg = await runRealAgentTurn({ ...turn(model, events), budget: { maxTotalTokens: 100000 } });
    expect(msg.run?.status).toBe('completed');
    expect(events.map(e => e.type)).toEqual(expect.arrayContaining(['plan_update', 'context_compacted', 'tool_result']));
    const saved = server.store.getSession(session.id)!;
    expect(saved.compactedSummary).toContain('schema');
    expect(server.store.getCheckpoint(saved.planSteps[0].checkpointId!)?.sessionId).toBe(session.id);
    const traces = server.store.listMessages(session.id).at(-1)!.toolCalls;
    expect(traces.map(t => t.status)).toEqual(['done', 'done', 'done']);
    expect(traces[1].output).toMatchObject({ uiArtifact: { html } });
    expect(traces[2].output).toMatchObject({ persisted: true });
    const lease = server.kernel.acquireLease();
    try {
      await expect(lease.invoke('update_plan', { steps: [] }, {
        taskId: session.id, sessionId: session.id, runId: msg.run!.id, nodeId: 'compact',
        runtimeId: 'compact', workspaceDir: session.workspaceDir, toolCallId: 'stale',
      })).rejects.toThrow('运行上下文');
      expect(server.store.getSession(session.id)?.planSteps).toHaveLength(1);
    } finally { await lease.release(); }
  });

  it('isolates simultaneous questions with the same tool call ID and observes mid-run threshold changes', async () => {
    const other = await createSession();
    const service = server.kernel.services.require<ContextCompactorService>('context.compactor');
    const compact = vi.spyOn(service, 'compact');
    const run = async (target: ChatSession, percent: number) => {
      const events: StreamEvent[] = [];
      const model = new MockModelClient((_req, idx) => idx ? response() : response([
        { id: 'q', name: 'ask_user', arguments: { question: target.id, options: ['a', 'b'] } },
      ]));
      const params = turn(model, events, target);
      const result = await runRealAgentTurn({ ...params, emit: event => {
        params.emit(event);
        if (event.type === 'question_required') {
          void request('/api/v2/sessions/' + target.id, { compressAt: percent }, 'PATCH').then(() =>
            server.interactionBroker.answer(event.question.id, target.id, target.id));
        }
      } });
      expect(events).toContainEqual(expect.objectContaining({ type: 'question_resolved', answer: target.id }));
      expect(result.toolCalls[0].output).toEqual({ question: target.id, answer: target.id });
      expect(server.store.getSession(target.id)?.compressAt).toBe(percent);
    };
    await Promise.all([run(session, 65), run(other, 88)]);
    expect(compact.mock.calls.map(([p]) => p.compressAt)).toEqual(expect.arrayContaining([65, 88]));
  });

  it('uses only the live fallback when disabled, without publishing or persisting disabled tools', async () => {
    history(8, 'x'.repeat(80000));
    await server.pluginCenter.togglePlugin('core:context-compactor', false);
    await server.pluginCenter.togglePlugin('core:plan', false);
    const events: StreamEvent[] = [];
    const model = new MockModelClient(req => {
      expect(req.tools?.map(t => t.name)).not.toContain('compact_context');
      expect(req.tools?.map(t => t.name)).not.toContain('update_plan');
      expect(req.messages[0].content).not.toContain('update_plan');
      expect(req.messages[1].content).toContain('[上下文动态压缩摘要]');
      return response();
    });
    model.config.contextWindow = 40000;
    model.config.taskTokens = 40000;
    model.config.compressAt = 50;
    expect((await runRealAgentTurn(turn(model, events))).run?.status).toBe('completed');
    expect(events.some(e => e.type === 'context_compacted')).toBe(true);
    expect(server.store.getSession(session.id)?.compactedSummary).toBeUndefined();
  });

  it('refuses to advance the durable cursor on a branch or with hidden turns', async () => {
    history(8, 'hidden'.repeat(15000));
    const model = new MockModelClient(() => response());
    model.config.contextWindow = 40000;
    model.config.compressAt = 50;
    model.config.taskTokens = 40000;
    const events: StreamEvent[] = [];
    const result = await runRealAgentTurn({ ...turn(model, events), branchId: 'isolated' });
    expect(result.run?.status).toBe('completed');
    expect(server.store.getSession(session.id)?.compactedSummary).toBeUndefined();
    expect(server.store.runtime.markBranchTurnsSuperseded(session.id, 'isolated', 'abort')).toBeGreaterThan(0);
    expect((await request(url + '/compact', {})).status).toBe(409);
    await runRealAgentTurn(turn(model, []));
    expect(server.store.getSession(session.id)?.compactedSummary).toBeUndefined();
  });

  it('remaps the cutoff on a fork and drops summaries beyond the fork point', async () => {
    history();
    await request(url + '/compact', { focus: 'schema', keepRecentCount: 4 });
    const fork = async (messageId: string) => {
      const res = await request(url + '/fork', { messageId });
      return ((await res.json()) as { session: ChatSession }).session;
    };
    const later = await fork('m6');
    expect(later.compactedSummary).toContain('schema');
    expect(later.compactedUpToMessageId).toBe(server.store.listMessages(later.id)[3].id);
    const earlier = await fork('m2');
    expect(earlier.compactedSummary).toBeUndefined();
    expect(earlier.compactedUpToMessageId).toBeUndefined();
  });

  it('uses the same percentage boundary in the fallback and preserves complete tool pairs', async () => {
    expect(resolveCompressAt(null, 81)).toBe(81);
    expect(defaultContextCompactor.shouldCompact(749, 1000)).toBe(false);
    expect(defaultContextCompactor.shouldCompact(750, 1000)).toBe(true);
    const model = new MockModelClient(() => { throw new Error('unavailable'); });
    const result = await defaultContextCompactor.compact({
      modelClient: model, contextWindow: 1000, keepRecentCount: 1, focus: 'schema',
      messages: [{ role: 'system', content: 'system' }, { role: 'user', content: 'schema ' + 'a'.repeat(4000) },
        { role: 'assistant', content: '', toolCalls: [{ name: 'read_file', id: 'c', arguments: {} }] },
        { role: 'tool', toolName: 'read_file', toolCallId: 'c', content: 'file' }],
    });
    expect(result.method).toBe('fallback');
    expect(result.messages.map(m => m.role)).toEqual(['system', 'user', 'assistant', 'tool']);
    expect(result.summary).toContain('schema');
  });
});
