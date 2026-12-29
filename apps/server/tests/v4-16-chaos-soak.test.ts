import { once } from 'node:events';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { backup, DatabaseSync } from 'node:sqlite';
import { getRequestListener } from '@hono/node-server';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { MockModelClient, type CompletionResponse, type ModelClient } from '@harness/provider';
import { runRealAgentTurn, type StreamEvent } from '../src/agent-runner.js';
import { HarnessServerApp } from '../src/app.js';
import { BrowserSessions } from '../src/plugins/browser.js';

let root: string;
const headers = { authorization: 'Bearer chaos-test', 'content-type': 'application/json' };
const polling = { timeout: 10_000, interval: 10 };

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'v4-chaos-'));
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true, maxRetries: 5 });
});

async function withApp<T>(work: (app: HarnessServerApp) => Promise<T>, dataDir = root) {
  const app = new HarnessServerApp({
    dataDir, runtimeId: 'chaos', runtimeKind: 'local', runtimeName: 'Chaos',
    masterSecret: 'chaos-fixture', authToken: 'chaos-test',
  });
  try {
    await app.init();
    return await work(app);
  } finally {
    await app.shutdown();
  }
}

async function serve(server: Server, work: (base: string) => Promise<void>) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Expected TCP listener');
    await work('http://127.0.0.1:' + address.port);
  } finally {
    const closed = once(server, 'close');
    server.close();
    server.closeAllConnections();
    await closed;
  }
}

function gate() {
  let release!: () => void;
  const ready = new Promise<void>(resolve => { release = resolve; });
  return { ready, release };
}

async function createSession(app: HarnessServerApp, id: string) {
  const workspaceDir = join(root, 'workspaces', id);
  await mkdir(workspaceDir, { recursive: true });
  await writeFile(join(workspaceDir, 'input.txt'), 'disk-' + id);
  const now = new Date().toISOString();
  app.store.saveSession({
    id, title: id, workspaceDir, executionNodeId: app.config.runtimeId, providerId: null, model: 'mock',
    status: 'idle', planSteps: [], permissionProfile: 'workspace_auto', createdAt: now, updatedAt: now,
  });
  return app.store.getSession(id)!;
}

function reply(content: string, toolCalls: CompletionResponse['toolCalls'] = []): CompletionResponse {
  return {
    content, toolCalls, model: 'mock', latencyMs: 0, finishReason: toolCalls.length ? 'tool_calls' : 'stop',
    usage: { promptTokens: 10, completionTokens: 5, cachedPromptTokens: 0, totalTokens: 15 },
  };
}

function start(app: HarnessServerApp, id: string, userContent: string, modelClient: ModelClient) {
  const { store, kernel, bootstrap, approvalBroker, toolManager, runtimeHooks, runManager } = app;
  return runManager.startRun(id, async ({ signal, emit }) => {
    await runRealAgentTurn({
      session: store.getSession(id)!, userContent, modelClient, kernel, bootstrap, store, approvalBroker,
      toolManager, hooks: runtimeHooks, steeringQueue: runManager.steeringQueue, signal, emit,
    });
  });
}

function terminal(app: HarnessServerApp, run: ReturnType<typeof start>, status: 'completed' | 'cancelled') {
  const id = run.sessionId;
  const { store } = app;
  // The detached manager settles its promise even on executor failure.
  expect(run.events.filter(event => event.type === 'error')).toEqual([]);
  expect(JSON.stringify(run.events)).not.toMatch(/SQLITE_BUSY|database is locked/i);
  const saved = store.runtime.getLatestRun(id)!;
  const messages = store.listMessages(id);
  expect(saved).toMatchObject({ status, finalMessageId: messages.at(-1)?.id });
  expect(run.events.at(-1)).toMatchObject({ type: 'done', runStatus: status, runId: saved.id });
  expect(store.getSession(id)?.status).toBe('idle');
  expect(store.runtime.getActiveLease(id)).toBeUndefined();
  expect(app.kernel.activeLeaseCount).toBe(0);
  expect(store.listEvents({ taskId: id, kind: 'run.hook_failed' })).toEqual([]);
  expect(store.listEvents({ taskId: id, kind: 'task.' + status }).at(-1)?.payload).toMatchObject({ runId: saved.id });
  return { saved, messages };
}

function checkIntegrity(db: DatabaseSync) {
  expect(db.prepare('PRAGMA integrity_check').all()).toEqual([{ integrity_check: 'ok' }]);
}

function snapshot({ store }: HarnessServerApp) {
  checkIntegrity(store.getRawDb());
  const events = store.createEventJournal().read();
  expect(events.length).toBeGreaterThan(0);
  expect(store.verifyEventChain()).toEqual({ valid: true, totalEvents: events.length });
  return {
    events: events.map(event => event.digest),
    memories: store.memory.list(),
    sessions: store.listSessions().map(session => {
      const messages = store.listMessages(session.id);
      const runs = store.runtime.listRunsBySession(session.id);
      expect(store.runtime.getActiveLease(session.id)).toBeUndefined();
      return {
        session, messages, runs,
        checkpoints: messages.flatMap(m => m.checkpointId ? [store.getCheckpoint(m.checkpointId)] : []),
        turns: runs.map(run => store.runtime.listTurnsByRun(run.id)),
        invocations: runs.map(run => store.runtime.listToolInvocationsByRun(run.id)),
      };
    }),
  };
}

async function verifyRestart(expected: ReturnType<typeof snapshot>, dataDir = root) {
  await withApp(async app => {
    const actual = snapshot(app);
    // Boot may append plugin lifecycle events. Every original digest must survive in order.
    expect(actual.events.slice(0, expected.events.length)).toEqual(expected.events);
    expect(actual.sessions).toEqual(expected.sessions);
    expect(actual.memories).toEqual(expected.memories);
  }, dataDir);
}

async function hammer(app: HarnessServerApp) {
  const { store } = app;
  expect(store.getRawDb().prepare('PRAGMA journal_mode').get()).toEqual({ journal_mode: 'wal' });
  const sessions = await Promise.all(Array.from({ length: 10 }, (_, i) => createSession(app, 'wal-' + i)));
  const jobs = sessions.map(({ id }) => {
    const card = store.memory.create({ scope: 'user', title: id, content: 'memory-' + id });
    const prompt = 'Read input and recall ' + id;
    const client = new MockModelClient(({ messages }, step) => {
      if (step === 0) return reply('', [{ id: 'file-' + id, name: 'read_file', arguments: { path: 'input.txt' } }]);
      if (step === 1) return reply('', [{ id: 'recall-' + id, name: 'recall_memory',
        arguments: { mode: 'read', query: '', ids: [card.id] } }]);
      const results = messages.filter(m => m.role === 'tool').map(m => m.content);
      return reply(results.length === 2 && results[0].includes('disk-' + id) && results[1].includes(card.content)
        ? 'verified ' + id : 'unexpected results ' + JSON.stringify(results));
    });
    return { id, card, prompt, client };
  });
  // Pin an independent reader to the pre-turn snapshot while the server writes to the WAL.
  const reader = new DatabaseSync(join(root, 'harness.db'), { readOnly: true });
  const barrier = gate();
  const reading = new Set<string>();
  const unregister = app.runtimeHooks.register({
    id: 'chaos.overlap',
    async aroundToolExecution(ctx, next) {
      if (ctx.toolCall.name === 'read_file') {
        reading.add(ctx.sessionId);
        await barrier.ready;
      }
      return next();
    },
  });
  try {
    const count = reader.prepare('SELECT count(*) AS n FROM messages');
    reader.exec('BEGIN');
    expect(count.get()?.n).toBe(0);
    const runs = jobs.map(job => start(app, job.id, job.prompt, job.client));
    try {
      await vi.waitFor(() => expect(reading.size).toBe(10), polling);
      expect(app.getSelfNodeInfo().activeTaskIds.sort()).toEqual(jobs.map(job => job.id).sort());
      expect(app.kernel.activeLeaseCount).toBe(10);
      for (const { id } of jobs) expect(store.runtime.getActiveLease(id)).toBeDefined();
    } finally {
      barrier.release();
      await Promise.all(runs.map(run => run.promise));
    }
    expect(count.get()?.n).toBe(0);
    reader.exec('COMMIT');
    expect(count.get()?.n).toBe(20);
    expect(app.getSelfNodeInfo().activeTaskIds).toEqual([]);
    for (const [i, { id, prompt, card }] of jobs.entries()) {
      const { messages, saved } = terminal(app, runs[i], 'completed');
      expect(messages).toMatchObject([
        { role: 'user', content: prompt },
        { role: 'assistant', content: 'verified ' + id, toolCalls: [
          { name: 'read_file', status: 'done' }, { name: 'recall_memory', status: 'done' },
        ] },
      ]);
      expect(store.getCheckpoint(messages[1].checkpointId!)).toMatchObject({
        sessionId: id, snapshot: { 'input.txt': expect.stringMatching(/^cas:/) },
      });
      expect(store.memory.get(card.id)).toMatchObject({ content: card.content, usedCount: 1, verifiedSuccessCount: 1 });
      expect(store.listEvents({ taskId: id, kind: 'turn.model.response' })).toHaveLength(3);
      const results = store.listEvents({ taskId: id, kind: 'turn.tool.result' });
      expect(results.map(event => event.payload)).toMatchObject([
        { runId: saved.id, toolName: 'read_file', status: 'done' },
        { runId: saved.id, toolName: 'recall_memory', status: 'done' },
      ]);
    }
  } finally {
    unregister();
    reader.close();
  }
}

it('runs ten overlapping multi-step sessions under a WAL reader and verifies the journal after restart', async () => {
  const expected = await withApp(async app => {
    await hammer(app);
    return snapshot(app);
  });
  await verifyRestart(expected);
});

function frames(body: string) {
  return body.trim().split(/\r?\n\r?\n/).map(block => {
    const id = /^id: (\d+)$/m.exec(block);
    const data = /^data: (.+)$/m.exec(block);
    if (!id || !data) throw new Error('Incomplete SSE frame: ' + block);
    const event: StreamEvent = JSON.parse(data[1]);
    expect(block).toContain('event: ' + event.type);
    return { id: Number(id[1]), event };
  });
}

async function reconnect(app: HarnessServerApp, base: string) {
  const { id } = await createSession(app, 'stream');
  const url = base + '/api/v2/sessions/' + id;
  const offline = gate(), resume = gate();
  const client = new MockModelClient(() => reply('before-offline-after'));
  client.streamComplete = async (request, callbacks) => {
    callbacks.onTextDelta?.('before-');
    await offline.ready;
    callbacks.onTextDelta?.('offline-');
    await resume.ready;
    callbacks.onTextDelta?.('after');
    return client.complete(request);
  };
  const run = start(app, id, 'stream in three chunks', client);
  const drop = new AbortController();
  const timeout = AbortSignal.timeout(20_000);
  try {
    const first = await fetch(url + '/stream', { headers, signal: AbortSignal.any([drop.signal, timeout]) });
    expect(first.headers.get('content-type')).toContain('text/event-stream');
    const reader = first.body!.getReader();
    const decoder = new TextDecoder();
    let received = '';
    while (!/event: text_delta[\s\S]*?\n\n/.test(received)) {
      const { value, done } = await reader.read();
      if (done) throw new Error('Stream closed before first delta');
      received += decoder.decode(value, { stream: true });
    }
    const before = frames(received);
    expect(before.at(-1)?.event).toEqual({ type: 'text_delta', delta: 'before-' });
    expect(run.subscribers.size).toBe(1);
    drop.abort();
    await expect(reader.read()).rejects.toMatchObject({ name: 'AbortError' });
    await vi.waitFor(() => expect(run.subscribers.size).toBe(0), polling);
    expect(app.runManager.isRunning(id)).toBe(true);

    offline.release();
    await vi.waitFor(() => expect(run.events.at(-1)).toMatchObject({ delta: 'offline-' }), polling);
    const nextId = before.at(-1)!.id + 1;
    const second = await fetch(url + '/stream?from=' + nextId, { headers, signal: timeout });
    expect(run.subscribers.size).toBe(1);
    resume.release();
    const after = frames(await second.text());
    await run.promise;
    expect(run.subscribers.size).toBe(0);
    expect(after[0]).toEqual({ id: nextId, event: { type: 'text_delta', delta: 'offline-' } });
    const all = [...before, ...after];
    expect(all.map(frame => frame.id)).toEqual(run.events.map((_, index) => index));
    expect(all.map(frame => frame.event)).toEqual(run.events);
    const { saved, messages } = terminal(app, run, 'completed');
    expect(after.at(-1)?.event).toMatchObject({ type: 'done', runStatus: 'completed', runId: saved.id });
    expect(messages).toMatchObject([{ role: 'user' }, { role: 'assistant', content: 'before-offline-after' }]);
    const detail = await fetch(url, { headers, signal: timeout });
    expect(await detail.json()).toMatchObject({
      isRunning: false, session: { status: 'idle' },
      messages: [{ role: 'user' }, { id: saved.finalMessageId, content: 'before-offline-after' }],
    });
  } finally {
    drop.abort();
    offline.release();
    resume.release();
    await run.promise;
  }
}

it('detaches an aborted HTTP subscriber mid-turn, replays the gap and streams the final answer once', () =>
  withApp(app => serve(createServer(getRequestListener(app.app.fetch)), base => reconnect(app, base))));

it('closes 20 two-tab Chromium sessions in pairs with bounded worker RSS, including disposal under load', async () => {
  vi.stubEnv('HARNESS_BROWSER_ORIGINS', '');
  const site = createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html', 'cache-control': 'no-store' });
    res.end('<title>' + req.url + '</title><h1>Chromium soak ' + req.url + '</h1>');
  });
  await serve(site, async base => {
    const browser = new BrowserSessions(false);
    // Keep the actual Playwright objects through teardown. A cleared map alone cannot prove closure.
    async function cycle(index: number) {
      const id = 'browser-' + index % 4;
      const target = '/result/' + index;
      expect(await browser.run(id, { action: 'open', url: base + '/start' })).toMatchObject({ open: true });
      await browser.run(id, { action: 'new_tab', url: base + '/tab' });
      const page = await browser.run(id, { action: 'navigate', url: base + target });
      expect(page).toMatchObject({ title: target, url: base + target, failedRequests: [] });
      const frame = await browser.run(id, { action: 'frame' });
      if (!('image' in frame)) throw new Error('Missing Chromium screenshot');
      const jpeg = Buffer.from(frame.image, 'base64');
      expect(jpeg.length).toBeGreaterThan(1000);
      expect(jpeg.subarray(0, 3)).toEqual(Buffer.from([255, 216, 255]));
      expect(jpeg.subarray(-2)).toEqual(Buffer.from([255, 217]));
      const view = browser['views'].get(id)!;
      const pages = view.page.context().pages();
      expect(pages).toHaveLength(2);
      expect(pages.every(tab => !tab.isClosed())).toBe(true);
      return { id, pages, instance: view.browser };
    }

    let baseline = 0;
    try {
      for (let i = 0; i < 20; i += 2) {
        const pair = await Promise.all([cycle(i), cycle(i + 1)]);
        // Leave the last pair open to exercise disposal of live browsers and tabs.
        if (i === 18) await browser.dispose();
        else await Promise.all(pair.map(({ id }) => browser.close(id)));
        for (const { pages, instance } of pair) {
          expect(pages.every(tab => tab.isClosed())).toBe(true);
          expect(instance.isConnected()).toBe(false);
          expect(instance.contexts()).toHaveLength(0);
        }
        expect(browser['views'].size).toBe(0);
        expect(browser['pending'].size).toBe(0);
        // Exclude Playwright's one-time module load. Sample after every subsequent pair.
        const rss = process.memoryUsage.rss();
        if (!baseline) baseline = rss;
        expect(rss - baseline, 'RSS growth after ' + (i + 2) + ' cycles').toBeLessThan(128 * 1024 * 1024);
      }
    } finally {
      await browser.dispose();
    }
  });
}, 120_000);

async function storm(app: HarnessServerApp, base: string) {
  const { id } = await createSession(app, 'storm');
  const post = async (action: string, body: object) => {
    const response = await fetch(base + '/api/v2/sessions/' + id + '/' + action, {
      method: 'POST', headers, body: JSON.stringify(body), signal: AbortSignal.timeout(10_000),
    });
    expect(response.status).toBe(200);
    return response.json();
  };
  for (let cycle = 0; cycle < 5; cycle++) {
    const barrier = gate();
    const reads = new Set<string>();
    const unregister = app.runtimeHooks.register({
      id: 'chaos.stop',
      async aroundToolExecution({ toolCall }, next) {
        // Hold both real file results inside the dispatcher until the HTTP stop reaches the run.
        const result = await next();
        reads.add(toolCall.id);
        await barrier.ready;
        return result;
      },
    });
    // Attribution serializes two read_file calls within a session. A directory listing can overlap a read.
    const calls = [
      { id: 'read-' + cycle, name: 'read_file', arguments: { path: 'input.txt' } },
      { id: 'list-' + cycle, name: 'list_files', arguments: { path: '.' } },
    ];
    const client = new MockModelClient((_, step) => step ? reply('unexpected completion') : reply('', calls));
    const run = start(app, id, 'parallel reads ' + cycle, client);
    try {
      await vi.waitFor(() => expect(reads.size).toBe(2), polling);
      expect(app.getSelfNodeInfo().activeTaskIds).toEqual([id]);
      expect(app.kernel.activeLeaseCount).toBe(1);
      const lease = app.store.runtime.getActiveLease(id)!;
      const pending = app.store.runtime.listToolInvocationsByRun(lease.runId);
      expect(pending.map(tool => tool.status)).toEqual(['running', 'running']);
      const guidance = Array.from({ length: 8 }, (_, n) => 'steer-' + cycle + '-' + n);
      const responses = await Promise.all(guidance.map(content => post('steer', { content })));
      for (const response of responses) expect(response).toMatchObject({ delivery: 'next_step' });
      expect(app.runManager.listPendingSteering(id).map(item => item.content).sort()).toEqual(guidance);
      expect(await post('stop', {})).toEqual({ status: 'stop_requested' });
      expect(run.abortController.signal.aborted).toBe(true);
    } finally {
      barrier.release();
      await run.promise;
      unregister();
    }
    const { saved, messages } = terminal(app, run, 'cancelled');
    expect(messages).toHaveLength((cycle + 1) * 2);
    expect(app.store.runtime.listToolInvocationsByRun(saved.id).map(tool => tool.status)).toEqual(['done', 'done']);
    expect(app.store.listEvents({ taskId: id, kind: 'task.completed' })).toEqual([]);
    expect(app.runManager.listPendingSteering(id)).toEqual([]);
    expect(app.getSelfNodeInfo().activeTaskIds).toEqual([]);
    expect(app.runtimeHooks.inFlight).toBe(0);
  }
  // Reuse the same session one more time to prove a clean lease can be acquired after the last stop.
  const recovery = start(app, id, 'resume', new MockModelClient(() => reply('resumed')));
  await recovery.promise;
  expect(terminal(app, recovery, 'completed').messages.at(-1)?.content).toBe('resumed');
  expect(app.getSelfNodeInfo().activeTaskIds).toEqual([]);
}

it('cancels five parallel tool batches under rapid HTTP steering and immediately reuses the session', () =>
  withApp(app => serve(createServer(getRequestListener(app.app.fetch)), base => storm(app, base))));

it('backs up the live WAL after mixed chaos and reopens both the original and restored databases', async () => {
  // Repeat the disk workloads here so this gate is independent of test order and filtering.
  const restored = join(root, 'restored');
  await mkdir(restored);
  const expected = await withApp(async app => {
    await hammer(app);
    await serve(createServer(getRequestListener(app.app.fetch)), async base => {
      await reconnect(app, base);
      await storm(app, base);
    });
    const state = snapshot(app);
    expect(state.sessions).toHaveLength(12);
    expect(state.sessions.flatMap(s => s.runs)).toHaveLength(17);
    expect(state.sessions.flatMap(s => s.messages)).toHaveLength(34);
    expect(state.memories).toHaveLength(10);
    await backup(app.store.getRawDb(), join(restored, 'harness.db'));
    return state;
  });
  const copy = new DatabaseSync(join(restored, 'harness.db'), { readOnly: true });
  try {
    checkIntegrity(copy);
  } finally {
    copy.close();
  }
  await verifyRestart(expected, restored);
  await verifyRestart(expected);
}, 60_000);
