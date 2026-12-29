import { once } from 'node:events';
import { createServer } from 'node:http';
import { expect, it, vi } from 'vitest';
import { callPeer, cancelRemoteTask, rpcFrames, taskEvents, type RemoteUpdate } from '@harness/a2a';

it('does not accept a cancellation acknowledgement when read-back is still working', async () => {
  const methods: string[] = [];
  const server = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req.setEncoding('utf8')) raw += chunk;
    const { id, method, params } = JSON.parse(raw);
    methods.push(method);
    res.end(JSON.stringify({ jsonrpc: '2.0', id, result: { kind: 'task', id: params.id,
      status: { state: method === 'tasks/cancel' ? 'canceled' : 'working' } } }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Expected TCP listener');
    const origin = 'http://127.0.0.1:' + address.port;
    vi.stubEnv('O_AGENT_LOOPBACK_ORIGINS', origin);
    await expect(cancelRemoteTask(origin + '/rpc', 'task-1')).rejects.toThrow('unconfirmed');
    expect(methods).toEqual(['tasks/cancel', 'tasks/get']);
  } finally {
    vi.unstubAllEnvs();
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

it('reassembles a split response and preserves structured data from a data-only peer', async () => {
  const text = 'x'.repeat(8191) + '🌍' + 'y'.repeat(400);
  const events = [...taskEvents({ id: 'task', state: 'completed', sessionId: 'context', prompt: 'test',
    outputSummary: text, createdAt: '2026-01-01', updatedAt: '2026-01-02', direction: 'inbound' })];
  expect(events[0]).toMatchObject({ append: false, lastChunk: false, artifact: { parts: [{ text: text.slice(0, 8193) }] } });
  expect(events[1]).toMatchObject({ append: true, lastChunk: true });
  const origin = 'http://127.0.0.1:9999';
  vi.stubEnv('O_AGENT_LOOPBACK_ORIGINS', origin);
  const data = { order: [3, 1, 2] };
  const structured = { kind: 'artifact-update', taskId: 'task', contextId: 'context',
    artifact: { artifactId: 'json', parts: [{ kind: 'data', data }] }, lastChunk: true };
  vi.stubGlobal('fetch', async (_url: URL, options: { body: string }) => {
    const { id } = JSON.parse(options.body);
    const frames = [...events.slice(0, -1), structured, events.at(-1)];
    return new Response(frames.map(result => 'data: ' + JSON.stringify({ jsonrpc: '2.0', id, result }) + '\r\n\r\n').join(''),
      { headers: { 'content-type': 'text/event-stream' } });
  });
  try {
    const updates: RemoteUpdate[] = [];
    const result = await callPeer({ url: origin }, undefined, 'tasks/resubscribe', { id: 'task' }, next => updates.push(next));
    expect(updates[0].outputSummary).toBe(text.slice(0, 8193));
    expect(updates[1].outputSummary).toBe(text);
    expect(result.outputSummary).toBe(text + '\n' + JSON.stringify(data));
    expect(result.artifacts?.[1].parts).toEqual([{ kind: 'data', data }]);
  } finally {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  }
});

it('keeps malformed SSE data out of parser errors', async () => {
  const res = new Response('data: {bad payload}\n\n', { headers: { 'content-type': 'text/event-stream' } });
  await expect(rpcFrames(res).next()).rejects.toThrow(/^Invalid SSE response$/);
});
