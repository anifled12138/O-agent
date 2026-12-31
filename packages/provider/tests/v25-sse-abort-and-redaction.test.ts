import { getEventListeners } from 'node:events';
import { expect, it, vi } from 'vitest';
import { safeDetail } from '../src/adapters/error-detail.js';
import { DEFAULT_STREAM_IDLE_TIMEOUT_MS, events, StreamInterruptedError } from '../src/adapters/sse.js';

it('wakes a stalled read on abort without waiting for source cancellation', async () => {
  const controller = new AbortController();
  const { signal } = controller;
  const stalled = new Promise<void>(() => {});
  const cancel = vi.fn(() => stalled);
  let reading!: () => void;
  const started = new Promise<void>(resolve => { reading = resolve; });
  const body = new ReadableStream<Uint8Array>({
    pull() {
      reading();
      return stalled;
    },
    cancel,
  }, { highWaterMark: 0 }); // Only pull when the reader has requested bytes.
  const pending = events(new Response(body), 'test', signal).next();
  await started;
  const reason = new DOMException('User stopped streaming', 'AbortError');
  const start = performance.now();
  controller.abort(reason);
  const error = await pending.catch(error => error);
  expect(performance.now() - start).toBeLessThan(100); // V25-1 Stop latency requirement.
  expect(error).toBe(reason);
  expect(error).not.toBeInstanceOf(StreamInterruptedError);
  expect(cancel).toHaveBeenCalledWith(reason);
  expect(getEventListeners(signal, 'abort')).toHaveLength(0);
});

it('checks an already aborted signal before requesting bytes', async () => {
  const pull = vi.fn();
  const body = new ReadableStream<Uint8Array>({ pull }, { highWaterMark: 0 });
  const signal = AbortSignal.abort();
  await expect(events(new Response(body), 'test', signal).next()).rejects.toBe(signal.reason);
  expect(pull).not.toHaveBeenCalled();
});

it('removes abort listeners between chunks and at EOF', async () => {
  const { signal } = new AbortController();
  const chunks = ['data: {"id":1}\n\n', 'data: {"id":2}\n\n'];
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(new TextEncoder().encode(chunk));
      controller.close();
    },
  });
  const ids = [];
  for await (const frame of events<{ id: number }>(new Response(body), 'test', signal)) {
    expect(getEventListeners(signal, 'abort')).toHaveLength(0);
    if (frame !== '[DONE]') ids.push(frame.id);
  }
  expect(ids).toEqual([1, 2]);
  expect(getEventListeners(signal, 'abort')).toHaveLength(0);
});

it('keeps idle timeouts retryable and removes the abort listener', async () => {
  vi.useFakeTimers();
  try {
    const { signal } = new AbortController();
    const pending = events(new Response(new ReadableStream()), 'test', signal).next();
    const rejected = expect(pending).rejects.toMatchObject({
      name: 'StreamInterruptedError', retryable: true, message: expect.stringContaining('idle timeout'),
    });
    await vi.advanceTimersByTimeAsync(DEFAULT_STREAM_IDLE_TIMEOUT_MS);
    await rejected;
    expect(getEventListeners(signal, 'abort')).toHaveLength(0);
  } finally {
    vi.useRealTimers();
  }
});

it.each([
  'pt_live_example-key', 'ghp_example', 'gho_example', 'ghu_example', 'ghs_example', 'ghr_example',
  'github_pat_example', 'AIza0123456789abcdefGH_-', 'secret=value', 'token:value', '"password": "value"',
  "passwd' = value", 'private_key=value', 'private-key:value', 'privateKey=value', 'access_key=value',
  'access-key:value', 'accessKey=value', 'Bearer example', 'sk-example', 'Authorization: Basic example',
  'api_key=value', 'x-api-key: value', 'x-goog-api-key: value',
])('redacts the entire detail containing %s', value => {
  expect(safeDetail('Proxy echoed ' + value)).toBe('[redacted]');
});

it('redacts explicit secrets in raw, URL-encoded and JSON-escaped forms', () => {
  const key = 'example/"quoted"\\value';
  for (const value of [key, encodeURIComponent(key), JSON.stringify(key)]) {
    expect(safeDetail('Proxy echoed ' + value, [key])).toBe('[redacted]');
  }
});

it.each(['Model overloaded', 'Invalid JSON', 'Invalid token format'])('preserves %s', message => {
  expect(safeDetail(message)).toBe(message);
});
