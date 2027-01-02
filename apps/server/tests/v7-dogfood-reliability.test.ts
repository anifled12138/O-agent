import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createWorkspaceFsPlugin, Microkernel } from '@harness/kernel';
import { HttpModelClient, MockModelClient, type CompletionResponse } from '@harness/provider';
import { createInitialTaskState, hydrateTurnsToMessages, runAgentRuntime, runDagTurn, SteeringQueue, type RunAgentParams } from '@harness/runtime';
import { HarnessStore } from '../src/store.js';

let workspaceDir: string, kernel: Microkernel, store: HarnessStore, steeringQueue: SteeringQueue;
const sessionId = 'session';
const userPrompt = 'prepare report';
const options = () => ({ sessionId, userPrompt, systemPrompt: 'test', workspaceDir,
  kernel, steeringQueue, persistence: store.runtime });
beforeEach(async () => {
  workspaceDir = await mkdtemp(join(tmpdir(), 'dogfood-'));
  kernel = new Microkernel('v7');
  await kernel.mountPlugin(createWorkspaceFsPlugin());
  store = new HarnessStore(join(workspaceDir, 'test.sqlite'));
  steeringQueue = new SteeringQueue();
});
afterEach(async () => {
  vi.unstubAllGlobals();
  store.close();
  await kernel.shutdown();
  await rm(workspaceDir, { recursive: true, force: true });
});

const client = (model: string) => new HttpModelClient({
  id: workspaceDir, model, name: 'gateway', kind: 'openai', baseUrl: 'https://gateway.invalid',
  contextWindow: new MockModelClient(() => answer).config.contextWindow,
});
const answer: CompletionResponse = { model: 'mock', content: 'report', toolCalls: [], finishReason: 'stop',
  latencyMs: 0, usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2, cachedPromptTokens: 0 } };

it('switches models after a committed tool, retries only HTTP and remembers the rejection', async () => {
  const bodies: Record<string, unknown>[] = [];
  vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    bodies.push(body);
    if (body.model === 'strict' && body.prompt_cache_key)
      return Response.json({ error: { type: 'invalid_request_error', param: 'prompt_cache_key' } }, { status: 400 });
    const first = bodies.length === 1;
    const message = first ? { tool_calls: [{ id: 'business', type: 'function',
      function: { name: 'write_file', arguments: JSON.stringify({ path: 'once.txt', content: 'original' }) } }] }
      : { content: 'done' };
    return Response.json({ choices: [{ message, finish_reason: first ? 'tool_calls' : 'stop' }] });
  });
  const modelClient = client('first');
  const calls: string[] = [];
  const result = await runAgentRuntime({ ...options(), modelClient, emit(event) {
    if (event.type === 'tool_result') {
      calls.push(event.invocation.status);
      modelClient.config.model = 'strict';
    }
  } });
  expect(result.run.status).toBe('completed');
  await runAgentRuntime({ ...options(), modelClient: client('strict') });
  expect(bodies.map(b => [b.model, !!b.prompt_cache_key])).toEqual([
    ['first', true], ['strict', true], ['strict', false], ['strict', false],
  ]);
  const retry = { ...bodies[1] };
  delete retry.prompt_cache_key;
  expect(bodies[2]).toEqual(retry);
  expect(calls).toEqual(['done']);
  expect(await readFile(join(workspaceDir, 'once.txt'), 'utf8')).toBe('original');
  expect(store.runtime.listToolInvocationsByRun(result.run.id)).toHaveLength(1);
});

it('propagates business 400 without retry even when the message mentions timeout', async () => {
  const fetch = vi.fn(async () => Response.json({ error: { type: 'invalid_request_error',
    param: 'messages', message: 'Invalid tool call format: timeout' } }, { status: 400 }));
  vi.stubGlobal('fetch', fetch);
  await expect(runAgentRuntime({ ...options(), modelClient: client('bad') })).rejects.toThrow('HTTP 400');
  expect(fetch).toHaveBeenCalledTimes(1);
});

it('answers status from evidence, denies the very next write and restores constraints after compaction', async () => {
  const status = '鍏堝憡璇夋垜鍋氬埌鍝簡';
  const ban = '鍒啀鏀规枃浠?';
  const notes: string[] = [];
  const deltas: string[] = [];
  let compact!: Parameters<NonNullable<RunAgentParams['onContextReady']>>[0];
  const steer = (content: string) => steeringQueue.enqueue({ mode: 'steer', sessionId, content });
  const write = (id: string) => ({ id, name: 'write_file', arguments: { path: 'report.txt', content: id } });
  const modelClient = new MockModelClient((req, index) => {
    expect(JSON.stringify(req.messages)).not.toContain(status);
    if (!index) return { ...answer, finishReason: 'tool_calls', toolCalls: [write('first'), write('blocked')] };
    if (index === 1) {
      const denied = req.messages.find(m => m.toolCallId === 'blocked')!;
      expect(JSON.parse(denied.content)).toMatchObject({ forbidWriteConstraint: ban, committedChanges: ['report.txt'] });
      return { ...answer, finishReason: 'tool_calls', toolCalls: [{ id: 'compact', name: 'compact_context', arguments: {} }] };
    }
    expect(JSON.stringify(req.messages)).toContain(ban);
    if (index === 2) return { ...answer, finishReason: 'tool_calls', toolCalls: [write('after')] };
    return answer;
  });
  const result = await runAgentRuntime({ ...options(), modelClient,
    onContextReady(fn) { compact = fn; },
    async toolExecutor(call, ctx) {
      if (call.name === 'compact_context') {
        const result = await compact({ localOnly: true });
        return { output: { compacted: result.compacted } };
      }
      return ctx.invokeKernel(call.name, call.arguments);
    },
    emit(event) {
      if (event.type === 'tool_result' && event.invocation.toolCallId === 'first') {
        steer(status);
        steer(ban);
      }
      if (event.type === 'text_delta') deltas.push(event.delta);
      if (event.type === 'run_guidance') notes.push(event.message);
    },
  });
  expect(result.run.status).toBe('completed');
  expect(result.invocations.map(i => i.status)).toEqual(['done', 'denied', 'done', 'denied']);
  expect(notes.some(note => note.includes('write_file') && note.includes('report.txt'))).toBe(true);
  expect(deltas.join('')).toContain(notes.find(note => note.includes('write_file')));
  expect(await readFile(join(workspaceDir, 'report.txt'), 'utf8')).toBe('first');
  store.close();
  store = new HarnessStore(join(workspaceDir, 'test.sqlite'));
  expect(store.runtime.getRun(result.run.id)?.taskState).toMatchObject({
    goal: userPrompt, constraints: [ban], forbidWriteConstraint: ban,
  });
  const restored = hydrateTurnsToMessages(store.runtime.listTurnsByRun(result.run.id));
  expect(restored.some(m => m.content.includes('[工作现场回填]') && m.content.includes(ban)
    && m.content.includes('report.txt'))).toBe(true);
  expect(JSON.stringify(restored)).not.toContain(status);
});

it.each(['linear', 'dag'])('rechecks %s writes after approval and allows the following read', async strategy => {
  const modelClient = new MockModelClient((req, index) => {
    if (index) {
      expect(req.messages.find(m => m.toolCallId === 'write')?.content).toContain('stop editing files');
      return answer;
    }
    return { ...answer, finishReason: 'tool_calls', toolCalls: [
      { id: 'write', name: 'write_file', arguments: { path: 'blocked.txt', content: 'no' } },
      { id: 'read', name: 'list_files', arguments: { path: '.' } },
    ] };
  });
  const params = { ...options(), modelClient, approvalGate: async (call: { name: string }) => {
    if (call.name === 'write_file') steeringQueue.enqueue({ sessionId, mode: 'steer', content: 'stop editing files' });
    return { allowed: true };
  } };
  const result = strategy === 'linear' ? await runAgentRuntime(params) : await runDagTurn(params, async ctx => {
    const node = await ctx.runNode('node', 'step', userPrompt, ctx.tracker.budget);
    expect(node.run.status).toBe('completed');
    return { status: 'completed', completedSteps: ['step'], finalText: node.finalText, telemetry: {} };
  });
  expect(result.run.taskState).toMatchObject({ forbidWriteConstraint: 'stop editing files' });
  expect(result.invocations.map(i => i.status)).toEqual(['denied', 'done']);
  await expect(readFile(join(workspaceDir, 'blocked.txt'))).rejects.toMatchObject({ code: 'ENOENT' });
});

it('does not turn a progress note into a success claim when the model ends silently', async () => {
  const modelClient = new MockModelClient((_, index) => index ? { ...answer, content: '' } : {
    ...answer, content: '准备检查文件', finishReason: 'tool_calls',
    toolCalls: [{ id: 'inspect', name: 'read_file', arguments: {} }],
  });
  const result = await runAgentRuntime({ ...options(), modelClient, async toolExecutor() {
    return { output: 'ok', summary: 'read' };
  } });
  expect(result.finalText).toContain('准备检查文件');
  expect(result.finalText).toContain('本轮未生成最终答复');
  expect(result.finalText).toContain('1/1');
  expect(result.finalText).not.toContain('已完成上述操作');
});

it('answers a final status inquiry without another provider turn or restored guidance', async () => {
  const modelClient = new MockModelClient((_, index) => {
    expect(index).toBe(0);
    steeringQueue.enqueue({ sessionId, mode: 'steer', content: '先告诉我做到哪了' });
    return answer;
  });
  const result = await runAgentRuntime({ ...options(), modelClient });
  expect(result.finalText).toBe('report');
  expect(result.run.taskState).toMatchObject({ goal: userPrompt, constraints: [] });
  expect(hydrateTurnsToMessages(store.runtime.listTurnsByRun(result.run.id)).map(m => m.content))
    .toEqual([userPrompt, 'report']);
});

it.each([true, false])('verifies committed patch deletions against disk (removed=%s)', async removed => {
  const path = join(workspaceDir, 'obsolete.txt');
  await writeFile(path, 'before');
  const modelClient = new MockModelClient((_, index) => index ? answer : {
    ...answer, finishReason: 'tool_calls', toolCalls: [{ id: 'patch', name: 'apply_patch', arguments: {} }],
  });
  // Inspect the first verification verdict before a repair turn can change the fixture.
  const result = await runAgentRuntime({ ...options(), modelClient, maxVerificationAttempts: 1, async toolExecutor() {
    if (removed) await rm(path);
    return { output: { files: [{ relPath: 'obsolete.txt', status: 'deleted' }] } };
  } });
  expect(result.verification?.status).toBe(removed ? 'passed' : 'failed');
  expect(result.run.taskState?.artifacts).toContain('obsolete.txt');
});

it('restores live background IDs from tool evidence without reviving finished IDs', async () => {
  let compact!: Parameters<NonNullable<RunAgentParams['onContextReady']>>[0];
  const modelClient = new MockModelClient((req, index) => {
    if (index) {
      const recovery = req.messages.find(m => m.content.includes('[工作现场回填]'))?.content;
      expect(recovery).toContain('job-live');
      expect(recovery).toContain('process-live');
      expect(recovery).not.toContain('job-ended');
      return answer;
    }
    return { ...answer, finishReason: 'tool_calls', toolCalls: [
      { id: 'start', name: 'run_async_command', arguments: {} },
      { id: 'finish', name: 'inspect_task', arguments: {} },
      { id: 'compact', name: 'compact_context', arguments: {} },
    ] };
  });
  const result = await runAgentRuntime({ ...options(), modelClient,
    priorMessages: [{ role: 'user', content: 'earlier' }],
    initialTaskState: { ...createInitialTaskState(userPrompt), activeAsyncTaskIds: ['job-ended'] },
    onContextReady(fn) { compact = fn; },
    async toolExecutor(call) {
      if (call.id === 'start') return { output: { taskId: 'job-live', processId: 'process-live',
        backgrounded: true, status: 'running' } };
      if (call.id === 'finish') return { output: { taskId: 'job-ended', status: 'completed' } };
      return { output: { compacted: (await compact({ localOnly: true })).compacted } };
    },
  });
  expect(result.run.taskState).toMatchObject({ activeAsyncTaskIds: ['job-live', 'process-live'] });
});
