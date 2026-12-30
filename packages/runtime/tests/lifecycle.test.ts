import { expect, it } from 'vitest';
import { Microkernel, Scope } from '@harness/kernel';
import { MockModelClient } from '@harness/provider';
import { RuntimeHookRegistry, SteeringQueue, runAgentRuntime } from '../src/index.js';

async function run(hooks: RuntimeHookRegistry, tool = false, queue?: SteeringQueue) {
  const kernel = new Microkernel('test');
  const inputs: string[] = [];
  const modelClient = new MockModelClient((request, index) => {
    inputs.push(request.messages.at(-1)!.content);
    if (!index) queue?.enqueue({ sessionId: 's', mode: 'steer', content: 'late steering' });
    const useTool = tool && !index;
    return {
      content: useTool ? '' : 'answer',
      toolCalls: useTool ? [{ name: 'inspect', arguments: {}, id: 'c' }] : [],
      model: 'mock', finishReason: useTool ? 'tool_calls' : 'stop', latencyMs: 1,
      usage: { promptTokens: 2, completionTokens: 1, totalTokens: 3, cachedPromptTokens: 0 },
    };
  });
  const execute = () => runAgentRuntime({
    sessionId: 's', workspaceDir: process.cwd(), systemPrompt: 'test', userPrompt: 'go',
    modelClient, kernel, hooks, steeringQueue: queue, interactive: true,
    toolExecutor: async () => ({ output: { value: 'private result' } }),
  });
  try {
    const result = await execute().catch((error: Error) => error);
    return { inputs, result, events: kernel.events.getTaskEvents('s') };
  } finally {
    await kernel.shutdown();
  }
}

it('checks admission, reports isolated failures and lets rejection override continuation', async () => {
  const failures: string[] = [];
  const hooks = new RuntimeHookRegistry(e => failures.push(e.hookId));
  hooks.register({ id: 'observer', beforeStep() { throw new Error('observer'); } });
  hooks.register({ id: 'review', beforeRunComplete: () => ({ action: 'continue', reason: 'retry' }) });
  hooks.register({ id: 'required', beforeRunComplete: () => ({ action: 'reject', reason: 'missing evidence' }) });
  const { inputs, result } = await run(hooks);
  expect(result).toMatchObject({ run: { status: 'failed', stopReason: 'missing evidence' } });
  expect(inputs).toHaveLength(1);
  expect(failures).toEqual(['observer']);
  hooks.register({ id: 'gate', beforeStep: () => ({ action: 'reject', reason: 'blocked' }) });
  expect((await run(hooks)).inputs).toHaveLength(0);
});

it('disposes scoped registrations by identity, continues on request and honors late steering', async () => {
  const hooks = new RuntimeHookRegistry();
  const old = new Scope('old');
  const live = new Scope('live');
  hooks.register({ id: 'review' }, old);
  let reviews = 0;
  hooks.register({ id: 'review', beforeRunComplete: () => ++reviews < 5
    ? { action: 'continue', reason: 'check again' } : undefined }, live);
  await old.dispose();
  const { inputs, result } = await run(hooks);
  expect(inputs).toHaveLength(5);
  expect(inputs[1]).toContain('check again');
  expect(result).toMatchObject({ run: { status: 'completed' } });
  await live.dispose();
  expect(hooks.listIds()).toEqual([]);
  const resumed = await run(hooks, false, new SteeringQueue());
  expect(resumed.inputs[1]).toContain('late steering');
  expect(resumed.result).toMatchObject({ run: { status: 'completed' } });
});

it('pairs step events and never retries or relabels committed tools after hook failure', async () => {
  const hooks = new RuntimeHookRegistry();
  let calls = 0;
  hooks.register({ id: 'observer', failClosed: true, afterToolCall() { calls++; throw new Error('observer'); } });
  const { events, result } = await run(hooks, true);
  expect(result).toBeInstanceOf(Error);
  expect(calls).toBe(1);
  expect(events.filter(e => e.kind === 'turn.tool.result').map(e => e.payload.status)).toEqual(['done']);
  expect(events.filter(e => e.kind.startsWith('run.step_')).map(e => e.kind))
    .toEqual(['run.step_started', 'run.step_ended']);
  expect(events.at(-1)?.kind).toBe('task.failed');
  expect(JSON.stringify(events)).not.toContain('private result');
});
