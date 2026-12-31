import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { MockModelClient, type CompletionResponse } from '@harness/provider';
import { createInitialTaskState, defaultContextCompactor, resolveCompressAt, type ContextCompactorService } from '@harness/runtime';
import { registerPromptContributor, runRealAgentTurn, type StreamEvent } from '../src/agent-runner.js';
import { HarnessServerApp } from '../src/app.js';
import { runContexts } from '../src/plugins/meta-tools.js';
import { compactSessionContext, estimateSessionContextTokens } from '../src/compaction.js';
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
  it('counts incoming only for estimates and keeps the full audited exchange after a checkpoint', async () => {
    const { store } = server;
    history(6);
    const messages = store.listMessages(session.id);
    const prior = 'prior deployment facts';
    store.saveCompaction(session.id, prior, 'm1');
    session = store.getSession(session.id)!;
    const row = { sessionId: session.id, runId: 'run', stepIndex: 0, createdAt: messages[2].createdAt };
    store.runtime.appendTurn({ ...row, id: 'm2', role: 'user', content: 'covered' });
    store.runtime.appendTurn({ ...row, id: 'context_checkpoint_auto', role: 'guidance',
      content: JSON.stringify([{ role: 'user', content: 'anchor containing ' + prior }]) });
    store.runtime.appendTurn({ ...row, id: 'm4', role: 'user', content: 'kept' });
    store.runtime.appendTurn({ ...row, id: 'call', role: 'assistant', content: '',
      toolCalls: [{ id: 'read', name: 'read_file', arguments: {} }] });
    store.runtime.appendTurn({ ...row, id: 'result', role: 'tool', content: 'file', toolCallId: 'read', toolName: 'read_file' });
    store.runtime.appendTurn({ ...row, id: 'audit-reply', role: 'assistant', content: 'done' });
    const incoming = { ...messages[0], id: 'pending', content: 'new request '.repeat(1000) };
    const estimate = () => estimateSessionContextTokens(session, [...messages, incoming], undefined, store).estimatedTokens;
    const beforeTokens = estimate();
    const modelClient = new MockModelClient(() => ({ ...response(), content: '<summary>verified</summary>' }));
    modelClient.config.contextWindow = beforeTokens;
    modelClient.config.compressAt = 50;
    const service = { ...defaultContextCompactor, compact: vi.fn(defaultContextCompactor.compact) };
    const params = { session, store, messages, service, modelClient };
    expect((await compactSessionContext({ ...params, incoming: { ...incoming, content: 'short' } })).compacted).toBe(false);
    expect(service.compact).not.toHaveBeenCalled();
    const result = await compactSessionContext({ ...params, incoming });
    const [request] = service.compact.mock.calls[0];
    expect(request.messages.map(m => m.content)).toEqual(['anchor containing ' + prior, 'kept', '', 'file', 'done']);
    expect(request.keepRecentCount).toBe(4);
    expect(request.priorSummary).toBeUndefined();
    session = store.getSession(session.id)!;
    expect(session.compactedUpToMessageId).toBe('m3');
    expect(result).toMatchObject({ compacted: true, beforeTokens, afterTokens: estimate() });
  });

  it('retains long recovery details without repeating the runtime task block', async () => {
    const taskState = createInitialTaskState('recover');
    taskState.activeFiles = ['source/' + 'a'.repeat(400) + '/last.ts'];
    taskState.activatedTools = ['read_file'];
    const service = server.kernel.services.require<ContextCompactorService>('context.compactor');
    const result = await service.compact({ taskState, localOnly: true, force: true, keepRecentCount: 0,
      modelClient: new MockModelClient(() => response()), contextWindow: 128000,
      messages: [{ role: 'user', content: 'early' }, { role: 'assistant', content: 'done' }] });
    expect(result.compacted).toBe(true);
    for (const text of [result.summary!, result.messages[0].content]) {
      expect(text.match(/\[工作现场回填\]/g)).toHaveLength(1);
      expect(text).toContain(taskState.activeFiles[0]);
      expect(text).toContain('read_file');
    }
  });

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
    for (const value of [9, 100, 75.5, '75']) {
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
    expect(prompts[0]).not.toContain(result.summary);
    expect(prompts.at(-1)).toContain(result.summary);
    expect(prompts.at(-1)).toMatch(/^continue/);
    expect(prompts.slice(1, -1)).toEqual(['history-6', 'history-7']);
    await request(url, { compressAt: null }, 'PATCH');
    expect(server.store.getSession(session.id)?.compressAt).toBeNull();
    expect(await (await server.app.request(url)).json()).toMatchObject({ contextStats: { compressAt: 85 } });
  });

  it.each(['taskTokens', 'maxTotalTokens'])('uses the session threshold and meters model compaction under %s', async kind => {
    history(8, 'schema ' + 'x'.repeat(80_000));
    await request(url, { compressAt: 50 }, 'PATCH');
    const prompts: string[] = [];
    const model = new MockModelClient(req => {
      prompts.push(req.messages.at(-1)!.content);
      return response();
    });
    model.config.contextWindow = 40000;
    model.config.compressAt = 90;
    if (kind === 'taskTokens') model.config.taskTokens = 30000;
    const service = server.kernel.services.require<ContextCompactorService>('context.compactor');
    const compact = vi.spyOn(service, 'compact');
    const events: StreamEvent[] = [];
    const msg = await runRealAgentTurn({ ...turn(model, events),
      budget: kind === 'maxTotalTokens' ? { maxTotalTokens: 30000 } : undefined });
    expect(msg.run?.status).toBe('completed');
    expect(prompts.length).toBeGreaterThanOrEqual(1);
    expect(server.store.getSession(session.id)?.compactedUpToMessageId).toBeTruthy();
    expect(events.some(e => e.type === 'context_compacted' && e.afterTokens < e.beforeTokens)).toBe(true);
    expect(compact.mock.calls.every(([p]) => p.compressAt === 50)).toBe(true);
  });

  it('updates by step ID without losing steps or checkpoints, and rejects ambiguous or stale plans', async () => {
    const events: StreamEvent[] = [];
    const release = runContexts(server.kernel).bind('plan-test', {
      ...turn(new MockModelClient(() => response()), events), priorMessages: [], excluded: new Set(),
      subagentExtraUsage: response().usage,
    });
    const lease = server.kernel.acquireLease();
    const update = (steps: object[]) => lease.invoke('update_plan', { steps }, {
      taskId: session.id, sessionId: session.id, runId: 'plan-test', nodeId: 'compact',
      runtimeId: 'compact', workspaceDir: session.workspaceDir, toolCallId: 'plan',
    });
    const read = () => server.store.getSession(session.id)!.planSteps;
    try {
      await update([{ id: 'a', title: 'Build', status: 'in_progress' },
        { id: 'b', title: 'Verify', dependsOn: ['a'] }]);
      expect(read()[1].status).toBe('pending');
      await update([{ id: 'a', status: 'done' }]);
      const checkpoint = read()[0].checkpointId!;
      expect(server.store.getCheckpoint(checkpoint)?.sessionId).toBe(session.id);
      await update([{ id: 'a', summary: 'Built' }, { id: 'b', status: 'in_progress' }]);
      expect(read()).toMatchObject([
        { title: 'Build', status: 'done', checkpointId: checkpoint, summary: 'Built' },
        { title: 'Verify', status: 'in_progress', dependsOn: ['a'] },
      ]);
      const before = read();
      await expect(update([{ id: 'unknown', status: 'done' }])).rejects.toThrow(/标题/);
      await expect(update([{ id: 'a', status: 'done' }, { id: 'a', status: 'failed' }])).rejects.toThrow(/重复/);
      expect(read()).toEqual(before);
      const newer = server.store.getSession(session.id)!;
      newer.planSteps[0].title = 'Edited elsewhere';
      server.store.saveSession(newer);
      await expect(update([{ id: 'b', status: 'done' }])).rejects.toThrow(/变化/);
      expect(read()).toEqual(newer.planSteps);
      expect(events.filter(e => e.type === 'plan_update')).toHaveLength(3);
    } finally {
      release();
      await lease.release();
    }
    await server.shutdown();
    await open();
    expect(read()[0].title).toBe('Edited elsewhere');
    expect(server.store.getCheckpoint(read()[0].checkpointId!)?.sessionId).toBe(session.id);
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
    let summaries = 0;
    const model = new MockModelClient((req, idx) => {
      if (!idx) return response(calls);
      if (req.purpose === 'compaction') {
        summaries++;
        return { ...response(), content: '<summary>schema verified</summary>' };
      }
      expect(req.messages.some(m => m.content.includes('[上下文动态压缩摘要]'))).toBe(true);
      expect(req.messages.find(m => m.toolName === 'render_ui')?.content).toContain('"rendered":true');
      expect(req.messages.find(m => m.toolName === 'render_ui')?.content).not.toContain(html);
      return response();
    });
    const msg = await runRealAgentTurn({ ...turn(model, events), budget: { maxTotalTokens: 100000 } });
    expect(msg.run?.status).toBe('completed');
    expect(events.map(e => e.type)).toEqual(expect.arrayContaining(['plan_update', 'context_compacted', 'tool_result']));
    const saved = server.store.getSession(session.id)!;
    expect(summaries).toBe(1);
    expect(saved.compactedSummary).toContain('<summary>schema verified</summary>');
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
    expect(defaultContextCompactor.shouldCompact(849, 1000)).toBe(false);
    expect(defaultContextCompactor.shouldCompact(850, 1000)).toBe(true);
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

it('replays identical model-facing history with mutable wiki, memory and task state at the tail', async () => {
  const stamp = new Date().toISOString();
  server.store.saveNote({ id: 'cache-note', title: 'cacheprobe', content: 'wiki-version-one', tags: ['cacheprobe'],
    enabled: true, createdAt: stamp, updatedAt: stamp });
  const snapshots: string[][] = [];
  const model = new MockModelClient(req => {
    snapshots.push(req.messages.map(m => m.content));
    return response();
  });
  const ocr = vi.fn(async () => 'image-description');
  if (server.kernel.getService('vision.ocr')) await server.pluginCenter.togglePlugin('core:vision-bridge', false);
  server.kernel.provideService(server.kernel.rootScope, 'vision.ocr', ocr);
  registerPromptContributor(server.kernel, server.kernel.rootScope, 'memory', ({ userContent }) => 'memory-' + userContent);
  await runRealAgentTurn({ ...turn(model, []), userContent: 'cacheprobe', attachments: [{
    kind: 'image', id: 'image', name: 'image.png', mimeType: 'image/png', size: 1, relPath: 'image.png',
  }] });
  await runRealAgentTurn(turn(model, []));
  const [first, second] = snapshots;
  expect(first[0]).not.toMatch(/cacheprobe|wiki-version-one|memory-|TaskState/);
  expect(first.at(-1)).toContain('wiki-version-one');
  expect(first.at(-1)).toContain('image-description');
  expect(second.slice(0, first.length)).toEqual(first);
  expect(second.at(-1)).toContain('memory-continue');
  expect(second.at(-1)).toMatch(/工作现场回填|TaskState/);
  expect(ocr).toHaveBeenCalledTimes(1);
  expect(server.store.listMessages(session.id)[0].content).toBe('cacheprobe');
  expect(server.store.runtime.listTurnsBySession(session.id)[0].content).toBe(first.at(-1));
});

it('keeps the full session threshold range and refuses rewind during an active turn', async () => {
  for (const compressAt of [10, 99]) {
    expect((await request(url, { compressAt }, 'PATCH')).status).toBe(200);
    expect(await (await server.app.request(url)).json()).toMatchObject({ contextStats: { compressAt } });
  }
  history();
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  server.runManager.startRun(session.id, () => pending);
  try {
    expect((await request(url + '/rewind', { messageId: 'm0' })).status).toBe(409);
    expect(server.store.listMessages(session.id)).toHaveLength(8);
    expect(await (await server.app.request(url)).json()).toMatchObject({ contextStats: { canCompact: false } });
  } finally { release(); }
});

it('resumes committed subagent history after restart and rolls back a failed follow-up', async () => {
  const observed: string[][] = [];
  async function launch(prompt: string, existingTaskId?: string) {
    const coordinator = server.asyncCoordinator;
    coordinator.setSubagentExecutor(async ({ history, prompt }) => {
      observed.push(history.map(m => m.content));
      return { reply: prompt, history: [...history, { role: 'user', content: prompt }], toolCalls: 0 };
    });
    const done = new Promise<void>(resolve => {
      coordinator.setTaskEventListener((_, event) => {
        if (event.type === 'async_task_completed') resolve();
      });
    });
    const task = await coordinator.launchSubagent({ sessionId: session.id, workspaceDir: session.workspaceDir,
      role: 'researcher', prompt, existingTaskId });
    await done;
    return server.store.async.getTask(task.id)!;
  }
  const first = await launch('first');
  expect(first.status).toBe('completed');
  await server.shutdown();
  await open();
  const db = server.store.getRawDb();
  db.exec(`CREATE TRIGGER fail_result BEFORE UPDATE ON async_tasks WHEN NEW.status = 'completed'
    BEGIN SELECT RAISE(ABORT, 'failed result write'); END`);
  expect((await launch('uncommitted', first.id)).status).toBe('failed');
  db.exec('DROP TRIGGER fail_result');
  expect((await launch('retry', first.id)).status).toBe('completed');
  expect(observed).toEqual([[], ['first'], ['first']]);
});

it('keeps server credentials out of the child environment and persisted logs', async () => {
  vi.stubEnv('HARNESS_AUTH_TOKEN', 'synthetic-secret-for-child-test');
  try {
    const result = await server.asyncCoordinator.runAsyncCommand({
      sessionId: session.id, workspaceDir: session.workspaceDir,
      command: process.platform === 'win32'
        ? "if ($env:HARNESS_AUTH_TOKEN) { exit 1 }; Write-Output 'sanitized'"
        : 'test -z "$HARNESS_AUTH_TOKEN" && echo sanitized',
    });
    expect(result.status).toBe('completed');
    expect(await fs.readFile(path.join(session.workspaceDir, result.logRelPath), 'utf8')).toContain('sanitized');
    expect(server.store.async.getTask(result.taskId)?.exitCode).toBe(0);
  } finally { vi.unstubAllEnvs(); }
});

it('serves an authenticated large image after restart and excludes missing assets and APIs from SPA routing', async () => {
  await server.shutdown();
  const webDistDir = path.join(dir, 'dist');
  await fs.mkdir(webDistDir);
  await fs.writeFile(path.join(webDistDir, 'index.html'), 'workbench');
  const start = async () => {
    server = new HarnessServerApp({ dataDir: dir, webDistDir, runtimeId: 'compact', runtimeName: 'test',
      runtimeKind: 'local', masterSecret: 'test-only', authToken: 'test-token' });
    await server.init({ readOnly: true });
  };
  await start();
  const headers = { Authorization: 'Bearer test-token', 'Content-Type': 'application/json' };
  for (const missing of ['/api/v2/nonexistent', '/assets/missing.js', '/missing.css']) {
    expect((await server.app.request(missing, { headers })).status, missing).toBe(404);
  }
  expect(await (await server.app.request('/workbench')).text()).toBe('workbench');
  const bytes = Buffer.alloc(2 * 1024 * 1024 + 1, 42);
  const response = await server.app.request(url + '/attachments', { method: 'POST', headers,
    body: JSON.stringify({ name: 'large.png', mimeType: 'image/png', base64: bytes.toString('base64') }) });
  const { attachment } = await response.json() as { attachment: { previewUrl: string } };
  await server.shutdown();
  await start();
  expect((await server.app.request(attachment.previewUrl)).status).toBe(401);
  const preview = await server.app.request(attachment.previewUrl, { headers });
  expect(Buffer.from(await preview.arrayBuffer()).equals(bytes)).toBe(true);
});
