import { afterEach, expect, it, vi } from 'vitest';
import { agentCard, callPeer, exchangeMessage, FrameError, rpcFrames } from '@harness/a2a';

const headers = { 'content-type': 'text/event-stream; charset=utf-8' };
const encoder = new TextEncoder();
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

it('decodes byte-fragmented UTF-8, multiline data, comments and mixed SSE delimiters', async () => {
  const bytes = encoder.encode(': keep-alive\r\n\r\nevent: message\r\ndata: {\r\n: comment\r\ndata:"text":"\u{1f30d}"}\r\n\r\ndata: 2\r\rdata: 3\n\n');
  const response = new Response(new ReadableStream({
    start(controller) {
      for (const byte of bytes) controller.enqueue(Uint8Array.of(byte));
      controller.close();
    },
  }), { headers });
  const frames = [];
  for await (const frame of rpcFrames(response)) frames.push(frame);
  expect(frames).toEqual([{ text: '\u{1f30d}' }, 2, 3]);
  expect(response.body?.locked).toBe(false);
});

it('cancels a pending read on abort and releases the stream', async () => {
  const controller = new AbortController();
  const cancel = vi.fn();
  const response = new Response(new ReadableStream({
    start(stream) { stream.enqueue(encoder.encode('data: 1\n\ndata: {')); }, cancel,
  }), { headers });
  const frames = rpcFrames(response, controller.signal);
  expect((await frames.next()).value).toBe(1);
  const pending = frames.next();
  controller.abort();
  await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
  expect(cancel).toHaveBeenCalledTimes(1);
  expect(response.body?.locked).toBe(false);
});

it.each(['data: broken\n\n', 'data: {}\n', 'data:\n\n', Uint8Array.of(0xff)])('rejects malformed frames', async body => {
  const response = new Response(body, { headers });
  await expect(rpcFrames(response).next()).rejects.toBeInstanceOf(FrameError);
  expect(response.body?.locked).toBe(false);
});

const url = 'http://127.0.0.1:9999';
it('propagates an SSE RPC error after progress without hiding it behind polling', async () => {
  vi.stubEnv('O_AGENT_LOOPBACK_ORIGINS', url);
  const fetchPeer = vi.fn(async (_url: URL, options: RequestInit) => {
    const { id } = JSON.parse(String(options.body));
    const frames = [{ result: { kind: 'task', id: 't', status: { state: 'working' } } },
      { error: { code: -32603, message: 'Stream failed', data: { trace: 'trace-id' } } }];
    return new Response(frames.map(frame => 'data: ' + JSON.stringify({ jsonrpc: '2.0', id, ...frame }) + '\n\n').join(''), { headers });
  });
  vi.stubGlobal('fetch', fetchPeer);
  const update = vi.fn();
  await expect(exchangeMessage(agentCard(url), undefined, { messageId: 'msg', text: 'test' }, true,
    update, new AbortController().signal)).rejects.toMatchObject({
    code: -32603, message: 'Stream failed', data: { trace: 'trace-id' },
  });
  expect(update).toHaveBeenCalledTimes(1);
  expect(fetchPeer).toHaveBeenCalledTimes(1);
});

it.each([200, 409])('preserves sanitized JSON-RPC diagnostics on HTTP %i', async status => {
  vi.stubEnv('O_AGENT_LOOPBACK_ORIGINS', url);
  vi.stubGlobal('fetch', async (_url: URL, options: RequestInit) => {
    const { id } = JSON.parse(String(options.body));
    return Response.json({ jsonrpc: '2.0', id, error: { code: -32002,
      message: 'Cannot cancel private-key', data: { reason: 'task_not_cancelable',
        nested: [{ password: 'sensitive', note: 'Bearer unrelated' }] } } }, { status });
  });
  await expect(callPeer({ url }, 'private-key', 'tasks/cancel', { id: 't' }, vi.fn())).rejects.toMatchObject({
    name: 'PeerError', status: status === 200 ? undefined : status, code: -32002, message: 'Cannot cancel [redacted]',
    data: { reason: 'task_not_cancelable', nested: [{ password: '[redacted]', note: 'Bearer [redacted]' }] },
  });
});

it('reports HTTP status without including arbitrary failure bodies', async () => {
  vi.stubEnv('O_AGENT_LOOPBACK_ORIGINS', url);
  vi.stubGlobal('fetch', async () => new Response('sensitive', { status: 503 }));
  await expect(callPeer({ url }, undefined, 'tasks/get', { id: 't' }, vi.fn())).rejects.toMatchObject({
    name: 'PeerError', message: 'Remote HTTP 503', status: 503,
  });
});
