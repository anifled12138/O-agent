import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { rpcFrames } from '@harness/a2a';
import { MockModelClient } from '@harness/provider';
import { HarnessServerApp } from '../src/app.js';

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  while (cleanup.length) await cleanup.pop()!();
  vi.restoreAllMocks();
});

async function start() {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'v11-a2a-'));
  cleanup.push(() => rm(dataDir, { recursive: true, force: true }));
  const authToken = 'local-test-bearer';
  const model = new MockModelClient(() => ({
    content: 'verified output', toolCalls: [], model: 'mock', latencyMs: 1, finishReason: 'stop',
    usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2, cachedPromptTokens: 0 },
  }));
  const calls = vi.spyOn(model, 'complete');
  async function open() {
    const app = new HarnessServerApp({ dataDir, authToken, masterSecret: 'test-master',
      runtimeId: 'v11', runtimeKind: 'cloud', runtimeName: 'v11' });
    await app.init();
    vi.spyOn(app as unknown as { resolveModelClient(): MockModelClient }, 'resolveModelClient').mockReturnValue(model);
    return app;
  }
  let app = await open();
  cleanup.push(async () => { await app.shutdown(); });
  const request = (body: string) => app.app.request('/api/v2/a2a/rpc', { method: 'POST', body,
    headers: { authorization: 'Bearer ' + authToken, 'content-type': 'application/json' } });
  let id = 0;
  const send = (method: string, params: unknown) => request(JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }));
  const rpc = async (method: string, params: unknown) => (await send(method, params)).json() as Promise<{
    result: { id: string; status: { state: string } }; error: { code: number };
  }>;
  return { get store() { return app.store; }, calls, rpc, send, request,
    restart: async () => { await app.shutdown(); app = await open(); } };
}

const message = { role: 'user', parts: [{ type: 'text', text: 'test' }] };
const blocking = { blocking: true };

it('shares one run across concurrent sends, stream replay, conflict and restart', async () => {
  const server = await start();
  const params = { message, idempotencyKey: 'submission', configuration: blocking };
  const [first, retry] = await Promise.all([server.rpc('tasks/send', params), server.rpc('tasks/send', params)]);
  expect(first.result.status.state).toBe('completed');
  expect(retry.result).toEqual(first.result);
  const id = first.result.id;
  const original = server.store.a2a.task(id)!;
  expect(server.store.runtime.getRun(original.runId!)?.status).toBe('completed');
  const frames = [];
  for await (const frame of rpcFrames(await server.send('tasks/sendSubscribe', params))) frames.push(frame);
  expect(frames[0]).toMatchObject({ result: first.result });
  expect(frames.at(-1)).toMatchObject({ result: { final: true, taskId: id } });
  const conflict = await server.rpc('tasks/send', { ...params, message: { ...message, parts: [{ type: 'text', text: 'other' }] } });
  expect(conflict.error.code).toBe(-32602);
  await server.restart();
  expect((await server.rpc('tasks/send', params)).result).toEqual(first.result);
  expect((await server.rpc('tasks/cancel', { id })).error).toMatchObject({
    code: -32002, data: { reason: 'task_not_cancelable', state: 'completed', taskId: id },
  });
  expect(server.store.a2a.listTasks()).toEqual([original]);
  expect(server.calls).toHaveBeenCalledTimes(1);
});

it('rolls back session creation when task persistence fails and allows a safe retry', async () => {
  const server = await start();
  const params = { id: 'retry', message, configuration: blocking };
  const sessions = server.store.listSessions();
  vi.spyOn(server.store.a2a, 'saveTask').mockImplementationOnce(() => { throw new Error('storage failure'); });
  expect((await server.rpc('tasks/send', params)).error.code).toBe(-32603);
  expect(server.store.listSessions()).toEqual(sessions);
  expect(server.store.a2a.task(params.id)).toBeUndefined();
  expect(server.calls).not.toHaveBeenCalled();
  expect((await server.rpc('tasks/send', params)).result.status.state).toBe('completed');
  expect(server.calls).toHaveBeenCalledTimes(1);
});

it('aborts the actual running model and confirms cancellation through durable readback', async () => {
  const server = await start();
  let entered!: () => void;
  const ready = new Promise<void>(resolve => { entered = resolve; });
  let aborted = false;
  server.calls.mockImplementationOnce(req => new Promise((_, reject) => {
    req.signal!.addEventListener('abort', () => { aborted = true; reject(req.signal!.reason); }, { once: true });
    entered();
  }));
  const id = 'client-task';
  expect((await server.rpc('tasks/send', { id, message })).result.id).toBe(id);
  await ready;
  expect((await server.rpc('tasks/send', { id, message })).result.status.state).toBe('working');
  const canceled = await server.rpc('tasks/cancel', { id });
  expect(aborted).toBe(true);
  expect(canceled.result.status.state).toBe('canceled');
  expect((await server.rpc('tasks/get', { id })).result).toEqual(canceled.result);
  expect(server.store.runtime.getRun(server.store.a2a.task(id)!.runId!)?.status).toBe('cancelled');
  expect((await server.rpc('tasks/send', { id, message })).result).toEqual(canceled.result);
  expect(server.calls).toHaveBeenCalledTimes(1);
});

it('keeps failed runs terminal and refuses cancellation', async () => {
  const server = await start();
  server.calls.mockRejectedValue(new Error('private detail'));
  const id = 'failed-task';
  const response = await server.rpc('tasks/send', { id, message, configuration: blocking });
  expect(response.result.status.state).toBe('failed');
  expect((await server.rpc('tasks/cancel', { id })).error).toMatchObject({
    code: -32002, data: { reason: 'task_not_cancelable', state: 'failed' },
  });
  expect(server.store.a2a.task(id)?.state).toBe('failed');
});

it('returns correlated JSON-RPC errors without starting work', async () => {
  const server = await start();
  const cases = [['missing', {}, -32601], ['tasks/get', {}, -32602], ['tasks/cancel', { id: 1 }, -32602],
    ['tasks/send', { idempotencyKey: '', message }, -32602], ['tasks/sendSubscribe', { message: {} }, -32602],
    ['tasks/get', { id: 'unknown' }, -32001]] as const;
  for (const [index, [method, params, code]] of cases.entries()) {
    expect(await server.rpc(method, params)).toEqual({ jsonrpc: '2.0', id: index + 1, error: { code, message: expect.any(String) } });
  }
  expect(await (await server.request('{')).json()).toMatchObject({ jsonrpc: '2.0', id: null, error: { code: -32700 } });
  expect(server.store.a2a.listTasks()).toEqual([]);
  expect(server.calls).not.toHaveBeenCalled();
});
