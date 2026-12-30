import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getRequestListener } from '@hono/node-server';
import { afterEach, expect, it, vi } from 'vitest';
import { rpcFrames, type RemoteUpdate, type TaskEvent } from '@harness/a2a';
import { HarnessServerApp } from '../src/app.js';
import type { PeerBridge } from '../src/plugins/extensions/track6-a2a.js';
import type { Task } from '../src/store-a2a.js';

const cleanup: (() => Promise<unknown>)[] = [];
const credentials = new Set<string>();
const peers = '/api/v2/a2a/peers';
const tasks = '/api/v2/a2a/tasks';
const rpc = '/api/v2/a2a/rpc';
const output = { answer: 'verified', count: 42 };
type Delegation = Task & RemoteUpdate;
type Progress = Delegation & TaskEvent;

afterEach(async () => {
  while (cleanup.length) await cleanup.pop()!();
  credentials.clear();
  vi.unstubAllEnvs();
});

function credential() {
  const value = randomUUID();
  credentials.add(value);
  return value;
}

function checkPublic(value: unknown) {
  const raw = JSON.stringify(value);
  expect([...credentials].some(secret => raw.includes(secret))).toBe(false);
  expect(raw.includes('encryptedToken')).toBe(false);
}

async function listen(server: Server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  cleanup.push(async () => {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  });
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('No TCP address');
  return 'http://127.0.0.1:' + addr.port;
}

async function model() {
  const calls: string[] = [];
  let stalled = false;
  const url = await listen(createServer(async (req, res) => {
    if (req.url !== '/v1/chat/completions') return res.writeHead(404).end();
    let raw = '';
    for await (const chunk of req.setEncoding('utf8')) raw += chunk;
    const { messages, stream } = JSON.parse(raw) as { messages: { role: string; content: string }[]; stream: boolean };
    if (!stream) return res.end(JSON.stringify({ choices: [{ message: { content: 'summary' }, finish_reason: 'stop' }] }));
    calls.push(raw);
    const prompt = messages.find(m => m.role === 'user')?.content;
    const reply = messages.find(m => m.role === 'tool');
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    if (prompt === 'slow') {
      stalled = true;
      res.write(': waiting\n\n');
      res.on('close', () => { stalled = false; });
      return;
    }
    const send = (delta: object, finish_reason: string | null) =>
      res.write('data: ' + JSON.stringify({ choices: [{ delta, finish_reason }] }) + '\n\n');
    if (!reply && (prompt === 'ask' || prompt === 'approve')) {
      const ask = prompt === 'ask';
      const args = ask ? { question: 'Which color?', options: ['blue', 'green'], allowCustom: false }
        : { command: 'node --version' };
      send({ tool_calls: [{ index: 0, id: 'call_1', type: 'function',
        function: { name: ask ? 'ask_user' : 'run_command', arguments: JSON.stringify(args) } }] }, 'tool_calls');
    } else {
      const content = reply ? (reply.content.includes('blue') ? 'selected blue' : 'tool returned') : JSON.stringify(output);
      send({ content: content.slice(0, 4) }, null);
      send({ content: content.slice(4) }, 'stop');
    }
    res.end('data: {"choices":[],"usage":{"prompt_tokens":32,"completion_tokens":4,"total_tokens":36}}\n\ndata: [DONE]\n\n');
  }));
  return { url: url + '/v1', calls, stalled: () => stalled };
}

async function instance(dataDir?: string) {
  const provider = await model();
  if (!dataDir) {
    const dir = await mkdtemp(join(tmpdir(), 'v410-'));
    cleanup.push(() => rm(dir, { recursive: true, force: true, maxRetries: 3 }));
    dataDir = dir;
  }
  const config = { dataDir, masterSecret: 'v410-fixture', authToken: credential(), runtimeKind: 'cloud' as const,
    runtimeName: 'O-Agent', runtimeId: randomUUID() };
  const app = new HarnessServerApp(config);
  await app.init();
  let closed = false;
  const close = async () => { if (!closed) await app.shutdown(); closed = true; };
  cleanup.push(close);
  app.store.saveProvider({ id: 'local', name: 'Local', kind: 'openai-compatible', baseUrl: provider.url,
    model: 'mock-model', contextWindow: 128000 }, null, true);
  const base = await listen(createServer(getRequestListener(app.app.fetch)));
  const request = (url: string, body?: unknown, method = body ? 'POST' : 'GET', token = config.authToken) =>
    fetch(base + url, { method, body: body ? JSON.stringify(body) : undefined,
      headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' } });
  const json = async (url: string, body?: unknown, method?: string, status = 200) => {
    const response = await request(url, body, method);
    expect(response.status).toBe(status);
    const data = await response.json() as { peer: { id: string; card: { url: string } }; task: Delegation;
      health: { healthy: boolean; latencyMs: number }; error: { code: number } };
    checkPublic(data);
    return data;
  };
  return { app, base, provider, config, request, json, close };
}

async function pair() {
  vi.stubEnv('O_AGENT_PUBLIC_URL', '');
  for (const key of ['OPENAI_API_KEY', 'DEEPSEEK_API_KEY', 'ANTHROPIC_API_KEY']) vi.stubEnv(key, '');
  const a = await instance();
  const b = await instance();
  vi.stubEnv('O_AGENT_LOOPBACK_ORIGINS', [a.base, b.base].join(','));
  const { peer } = await a.json(peers, { agentCardUrl: b.base + '/.well-known/agent-card.json', authToken: b.config.authToken });
  expect(peer.card.url).toBe(b.base + rpc);
  return { a, b, peerId: peer.id, peerUrl: peers + '/' + peer.id };
}

async function collect(response: Response) {
  expect(response.headers.get('content-type')).toContain('text/event-stream');
  const events: Progress[] = [];
  for await (const event of rpcFrames<Progress>(response)) {
    checkPublic(event);
    events.push(event);
  }
  return events;
}

it('discovers and probes a peer, streams status and structured artifacts in both directions and replays the verified output', async () => {
  const { a, b, peerId, peerUrl } = await pair();
  const { health } = await a.json(peerUrl + '/health');
  expect(health.healthy).toBe(true);
  expect(health.latencyMs).toBeGreaterThanOrEqual(0);
  expect(b.app.store.a2a.listTasks()).toHaveLength(0);
  const reverse = await b.json(peers, { agentCardUrl: a.base + '/.well-known/agent-card.json', authToken: a.config.authToken });
  for (const [caller, remote, id] of [[a, b, peerId], [b, a, reverse.peer.id]] as const) {
    const events = await collect(await caller.request(tasks, { peerId: id, prompt: 'report', stream: true }));
    expect(events.filter(e => e.kind === 'status-update').map(e => [e.status.state, e.final])).toEqual([
      ['submitted', false], ['working', false], ['completed', true],
    ]);
    const parts = [{ kind: 'text', text: JSON.stringify(output) }, { kind: 'data', data: output }];
    expect(events[2]).toMatchObject({ kind: 'artifact-update', append: false, lastChunk: true, artifact: { parts } });
    const task = events.at(-1)!;
    const saved = remote.app.store.a2a.task(task.remoteId)!;
    expect(caller.app.store.a2a.task(task.id)).toMatchObject({ state: 'completed', remoteContextId: saved.sessionId,
      artifacts: [{ parts }], outputSummary: JSON.stringify(output) });
    expect(saved).toMatchObject({ state: 'completed', outputSummary: JSON.stringify(output) });
    const run = remote.app.store.runtime.getRun(saved.runId!)!;
    expect(run.status).toBe('completed');
    expect(remote.app.store.listMessages(saved.sessionId!).find(m => m.id === run.finalMessageId)?.content).toBe(saved.outputSummary);
    const replay = await remote.request(rpc, { jsonrpc: '2.0', id: 11, method: 'tasks/resubscribe', params: { id: saved.id } });
    const frames = [];
    for await (const frame of rpcFrames<{ result: TaskEvent }>(replay)) frames.push(frame.result);
    checkPublic(frames);
    expect(frames[1]).toMatchObject({ kind: 'artifact-update', artifact: { parts } });
    expect(frames[2]).toMatchObject({ kind: 'status-update', final: true, status: { state: 'completed' } });
    expect(remote.provider.calls).toHaveLength(1);
    const { messages } = JSON.parse(remote.provider.calls[0]);
    expect(messages[1]).toMatchObject({ role: 'user', content: 'report' });
    expect(messages[2]).toMatchObject({ role: 'user', content: expect.stringContaining('当前工作区目录') });
  }
});

it('preserves the live question across invalid replies and resumes the same run through message/stream', async () => {
  const { a, b, peerId } = await pair();
  const waiting = (await collect(await a.request(tasks, { peerId, prompt: 'ask', stream: true }))).at(-1)!;
  expect(waiting).toMatchObject({ state: 'input-required', final: true, outputSummary: 'Which color?' });
  const before = b.app.store.a2a.task(waiting.remoteId)!;
  const path = tasks + '/' + waiting.id + '/continue';
  const invalid = await b.json(rpc, { jsonrpc: '2.0', id: 2, method: 'message/send', params: {
    message: { role: 'user', messageId: 'wrong', taskId: before.id, contextId: 'other', parts: [{ kind: 'text', text: 'blue' }] } } });
  expect(invalid.error.code).toBe(-32602);
  await a.json(path, { answer: 'red' }, 'POST', 400);
  expect(a.app.store.a2a.task(waiting.id)?.state).toBe('input-required');
  const done = (await collect(await a.request(path, { answer: 'blue', stream: true }))).at(-1)!;
  expect(done).toMatchObject({ id: waiting.id, remoteId: before.id, state: 'completed', outputSummary: 'selected blue' });
  expect(b.app.store.a2a.listTasks()).toHaveLength(1);
  expect(b.app.store.a2a.task(before.id)).toMatchObject({ runId: before.runId, outputSummary: 'selected blue' });
  expect(b.provider.calls[1].includes('blue')).toBe(true);
  await a.json(path, { answer: 'green' }, 'POST', 409);
});

it('answers a scoped approval with message/send without changing the permission profile', async () => {
  const { a, b, peerId } = await pair();
  const { task } = await a.json(tasks, { peerId, prompt: 'approve' });
  expect(task).toMatchObject({ state: 'input-required', outputSummary: expect.stringContaining('run_command') });
  const path = tasks + '/' + task.id + '/continue';
  await a.json(path, { answer: 'allow_auto' }, 'POST', 400);
  const { task: done } = await a.json(path, { answer: 'allow' });
  expect(done.state).toBe('completed');
  expect(b.app.store.getSession(task.remoteContextId!)?.permissionProfile).toBe('workspace_auto');
  expect(b.provider.calls[1]).toContain(process.version);
});

it('cascades cancellation mid-stream and verifies both durable tasks, the run and the provider disconnect', async () => {
  const { a, b, peerId } = await pair();
  const response = await a.request(tasks, { peerId, prompt: 'slow', stream: true });
  let id = '';
  let final = false;
  for await (const frame of rpcFrames<Progress>(response)) {
    checkPublic(frame);
    if (frame.state === 'working' && !id) {
      id = frame.id;
      await vi.waitFor(() => expect(b.provider.stalled()).toBe(true));
      const { task } = await a.json(tasks + '/' + id + '/cancel', {});
      expect(task.state).toBe('canceled');
    }
    if (frame.kind === 'status-update' && frame.state === 'canceled') final = frame.final;
  }
  expect(final).toBe(true);
  const local = a.app.store.a2a.task(id)!;
  expect(local.state).toBe('canceled');
  const remote = b.app.store.a2a.task(local.remoteId!)!;
  expect(remote.state).toBe('canceled');
  expect(b.app.store.runtime.getRun(remote.runId!)?.status).toBe('cancelled');
  await vi.waitFor(() => expect(b.provider.stalled()).toBe(false));
});

it('propagates a parent abort even before the submission acknowledgement arrives', async () => {
  const { a, b, peerId } = await pair();
  const controller = new AbortController();
  const client = a.app.kernel.getService<PeerBridge>('a2a.client')!;
  const pending = client.delegateTask(peerId, 'slow', undefined, () => undefined, controller.signal);
  controller.abort();
  const task = await pending;
  expect(task.state).toBe('canceled');
  expect(a.app.store.a2a.task(task.id)?.state).toBe('canceled');
  const remote = b.app.store.a2a.task(task.remoteId!)!;
  expect(remote.state).toBe('canceled');
  expect(b.app.store.runtime.getRun(remote.runId!)?.status).toBe('cancelled');
});

it('rejects bad credentials, rotates in place, and delegates after restart with only the encrypted replacement', async () => {
  const { a, b, peerId, peerUrl } = await pair();
  const old = b.config.authToken;
  const original = a.app.store.a2a.peer(peerId)!.encryptedToken;
  b.config.authToken = credential();
  const unauthorized = await b.request(rpc, {}, 'POST', old);
  expect(unauthorized.status).toBe(401);
  checkPublic(await unauthorized.json());
  expect((await a.json(peerUrl + '/health')).health.healthy).toBe(false);
  await a.json(peerUrl + '/token', { authToken: credential() }, 'PUT', 400);
  expect(a.app.store.a2a.peer(peerId)?.encryptedToken === original).toBe(true);
  const vault = vi.spyOn(a.app.vault, 'decrypt').mockImplementationOnce(() => { throw new Error('Vault read failed'); });
  try {
    await a.json(peerUrl + '/token', { authToken: b.config.authToken }, 'PUT', 400);
    expect(vault).toHaveBeenCalledTimes(1);
    expect(a.app.store.a2a.peer(peerId)?.encryptedToken === original).toBe(true);
  } finally { vault.mockRestore(); }
  const rotated = await a.json(peerUrl + '/token', { authToken: b.config.authToken }, 'PUT');
  expect(rotated.peer.id).toBe(peerId);
  const stored = a.app.store.a2a.peer(peerId)!;
  expect(stored.encryptedToken?.startsWith('enc:v1:')).toBe(true);
  expect(stored.encryptedToken === original).toBe(false);
  expect([...credentials].some(token => JSON.stringify(stored).includes(token))).toBe(false);
  expect((await a.json(peerUrl + '/health')).health.healthy).toBe(true);
  const { task } = await a.json(tasks, { peerId, prompt: 'after rotation' });
  expect(task.state).toBe('completed');
  await a.close();
  const restarted = await instance(a.config.dataDir);
  expect(restarted.app.store.a2a.task(task.id)).toMatchObject({ outputSummary: JSON.stringify(output), state: 'completed' });
  expect((await restarted.json(peerUrl + '/health')).health.healthy).toBe(true);
  expect((await restarted.json(tasks, { peerId, prompt: 'again' })).task.state).toBe('completed');
});
