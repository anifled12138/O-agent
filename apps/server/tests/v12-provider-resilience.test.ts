import { once } from 'node:events';
import { createServer, type ServerResponse } from 'node:http';
import { setTimeout as sleep } from 'node:timers/promises';
import { HttpModelClient } from '@harness/provider';
import { afterEach, expect, it, vi } from 'vitest';

vi.mock('node:timers/promises', { spy: true });

const apiKey = 'private-opaque-token';
const input = { messages: [{ role: 'user' as const, content: 'hello' }] };
const timer = vi.mocked(sleep);
afterEach(() => { timer.mockReset(); });

async function fixture(reply: (res: ServerResponse, attempt: number) => void) {
  let attempts = 0;
  const server = createServer((req, res) => {
    req.resume();
    reply(res, ++attempts);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('missing test server address');
  const baseUrl = 'http://127.0.0.1:' + address.port;
  return {
    attempts: () => attempts,
    client: (kind: 'openai' | 'anthropic' = 'openai', path = '') => new HttpModelClient({
      id: 'fixture', name: 'fixture', kind, model: 'fixture', apiKey, baseUrl: baseUrl + path, contextWindow: 128000,
    }),
    async close() {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    },
  };
}

it.each([429, 503])('honors both Retry-After formats on HTTP %i before returning the final answer', async status => {
  const deadline = Math.ceil(Date.now() / 1000) * 1000 + 60000;
  const server = await fixture((res, attempt) => {
    if (attempt <= 2) {
      res.writeHead(status, { 'Retry-After': attempt === 1 ? '30' : new Date(deadline).toUTCString() });
      res.end('busy');
    } else {
      res.end(JSON.stringify({ choices: [{ message: { content: 'ready' }, finish_reason: 'stop' }] }));
    }
  });
  try {
    // Exercise real HTTP and verify the scheduled delays without waiting a minute.
    timer.mockResolvedValue(undefined);
    const before = Date.now();
    await expect(server.client().complete(input)).resolves.toMatchObject({ content: 'ready', finishReason: 'stop' });
    expect(server.attempts()).toBe(3);
    expect(timer.mock.calls[0][0]).toBe(30000);
    expect(timer.mock.calls[1][0]).toBeGreaterThanOrEqual(deadline - Date.now());
    expect(timer.mock.calls[1][0]).toBeLessThanOrEqual(deadline - before);
  } finally { await server.close(); }
});

it('stops a real Retry-After sleep in under 100ms with the original reason', async () => {
  const server = await fixture(res => res.writeHead(429, { 'Retry-After': '3600' }).end('busy'));
  const controller = new AbortController();
  const stop = new Error('user stop');
  try {
    const pending = server.client().complete({ ...input, signal: controller.signal });
    await vi.waitFor(() => expect(timer).toHaveBeenCalledOnce());
    expect(timer.mock.calls[0][0]).toBe(3600000);
    const start = performance.now();
    controller.abort(stop);
    await expect(pending).rejects.toBe(stop);
    expect(performance.now() - start).toBeLessThan(100);
    expect(server.attempts()).toBe(1);
  } finally {
    controller.abort();
    await server.close();
  }
});

it.each([400, 401, 403, 404, 429, 502, 503, 504])('bounds HTTP %i and removes echoed headers', async status => {
  const server = await fixture(res => res.writeHead(status).end('Authorization: Bearer ' + apiKey));
  try {
    timer.mockResolvedValue(undefined);
    const attempts = status === 429 || status >= 500 ? 5 : 1;
    const pending = server.client().complete(input);
    await expect(pending).rejects.toMatchObject({ status, retryExhausted: attempts > 1, body: '[redacted]' });
    await expect(pending).rejects.not.toThrow(/authorization|bearer|private-opaque-token/i);
    expect(server.attempts()).toBe(attempts);
    expect(timer).toHaveBeenCalledTimes(attempts - 1);
  } finally { await server.close(); }
});

it.each([
  ['openai', '', [{ choices: [{ delta: { content: 'half' }, finish_reason: null }] }]],
  ['openai', '/responses', [{ type: 'response.output_text.delta', delta: 'half' }]],
  ['anthropic', '', [
    { type: 'message_start', message: {} },
    { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'half' } },
    { type: 'message_delta', delta: { stop_reason: 'end_turn' } },
  ]],
] as const)('reports %s%s EOF after a delta without replaying partial output', async (kind, path, frames) => {
  const server = await fixture(res => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end(frames.map(frame => 'data: ' + JSON.stringify(frame) + '\n\n').join(''));
  });
  try {
    const onTextDelta = vi.fn();
    await expect(server.client(kind, path).streamComplete(input, { onTextDelta }))
      .rejects.toMatchObject({ retryable: true, message: expect.stringMatching(/Interrupted .*stream/) });
    expect(onTextDelta.mock.calls).toEqual([['half']]);
    expect(server.attempts()).toBe(1);
  } finally { await server.close(); }
});

it.each(['openai', 'anthropic'] as const)('redacts bare keys from %s SSE errors', async kind => {
  const server = await fixture(res => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end('data: ' + JSON.stringify({ error: { message: apiKey } }) + '\n\n');
  });
  try {
    await expect(server.client(kind).streamComplete(input, {})).rejects.toThrow(/SSE error: \[redacted\]$/);
  } finally { await server.close(); }
});
