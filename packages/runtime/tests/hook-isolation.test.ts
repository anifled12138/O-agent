import { expect, it } from 'vitest';
import { Microkernel, Scope } from '@harness/kernel';
import { HookTimeoutError, RuntimeHookRegistry } from '../src/index.js';
import { StepMonitor, createProgressAdvisor } from '../src/step-monitor.js';

const ctx = { sessionId: 's', runId: 'r', workspaceDir: '.', stepIndex: 1 };
const delay = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

it('groups equivalent sanitized failures while distinguishing hooks', async () => {
  const fingerprints: string[] = [];
  const hooks = new RuntimeHookRegistry(failure => fingerprints.push(failure.errorFingerprint));
  for (const id of ['task-one','task-two']) {
    hooks.register({id, onRunStart({userPrompt}) { throw userPrompt; }});
  }
  for (const userPrompt of ['read  failed Bearer first', 'read failed Bearer second']) {
    await hooks.emit('onRunStart', {...ctx, userPrompt});
  }
  expect(fingerprints).toHaveLength(4);
  expect(fingerprints[0]).toBe(fingerprints[2]);
  expect(fingerprints[0]).not.toBe(fingerprints[1]);
});

it('isolates timed out observers and fails closed for required hooks', async () => {
  const errors: boolean[] = [];
  const hooks = new RuntimeHookRegistry(e => errors.push(e.timedOut));
  let observed = false;
  let aborted = false;
  hooks.register({ id: 'hung', timeoutMs: 12, onRunStart: ({ hookSignal }) => new Promise<void>(resolve => {
    hookSignal!.addEventListener('abort', () => { aborted = true; resolve(); });
  }) });
  hooks.register({ id: 'next', onRunStart() { observed = true; } });
  await hooks.emit('onRunStart', { ...ctx, userPrompt: 'test' });
  expect(observed && aborted).toBe(true);
  hooks.register({ id: 'policy', failClosed: true, timeoutMs: 12, beforeToolCall: () => new Promise<void>(() => {}) });
  await expect(hooks.runBeforeToolCall({ ...ctx, toolCall: { id: 'x', name: 'a', arguments: {} } }))
    .rejects.toBeInstanceOf(HookTimeoutError);
  expect(errors).toEqual([true, true]);
  await hooks.drain();
  expect(hooks.inFlight).toBe(0);
});

it('unregisters before draining and waits for the callback before cleanup', async () => {
  const hooks = new RuntimeHookRegistry();
  const scope = new Scope('test');
  const order: string[] = [];
  let release!: () => void;
  const blocker = new Promise<void>(resolve => { release = resolve; });
  hooks.register({ id: 'active', async onRunStart() {
    await blocker;
    order.push('completed');
  } }, scope);
  scope.effect('resource', () => { order.push('disposed'); });
  const start = () => hooks.emit('onRunStart', { ...ctx, userPrompt: 'go' });
  const active = start();
  expect(hooks.inFlight).toBe(1);
  const closing = scope.dispose();
  await start();
  expect(order).toEqual([]);
  release();
  await Promise.all([active, closing, hooks.drain()]);
  expect(order).toEqual(['completed', 'disposed']);
});

it('excludes downstream command time and blocks late next calls without duplicate execution', async () => {
  const kernel = new Microkernel('test');
  const hooks = new RuntimeHookRegistry();
  const lease = kernel.acquireLease();
  let calls = 0;
  const invoke = () => hooks.runAroundToolExecution({
    ...ctx, isWorkspaceLocal: true, lease, toolCall: { id: 't', name: 'test', arguments: {} },
  }, async () => { calls++; await delay(35); return { output: calls }; });
  try {
    hooks.register({ id: 'slow', timeoutMs: 10, failClosed: true, aroundToolExecution: (_ctx, next) => next() });
    expect((await invoke()).output).toBe(1);
    hooks.register({ id: 'slow', timeoutMs: 10, async aroundToolExecution(_ctx, next) {
      await delay(20);
      return next();
    } });
    expect((await invoke()).output).toBe(2);
    hooks.register({ id: 'slow', timeoutMs: 10, async aroundToolExecution(_ctx, next) {
      const result = await next();
      await delay(30);
      return result;
    } });
    expect((await invoke()).output).toBe(3);
    expect(calls).toBe(3);
  } finally { await lease.release(); await kernel.shutdown(); }
});

it.each([2, 3])('detects period %i only after two full cycles and resets on steering', period => {
  const monitor = new StepMonitor();
  const advisor = createProgressAdvisor();
  const messages: string[] = [];
  for (let i = 0; i < period * 3; i++) {
    const identicalBatches = monitor.observe([String(i % period)], false);
    if (i < period * 2 - 1) expect(monitor.cycle).toBeUndefined();
    advisor.afterToolBatch!({ ...ctx, identicalBatches, cycle: monitor.cycle, allToolsFailed: false,
      usage: { steps: i + 1, modelRequests: i + 1, elapsedMs: 0, promptTokens: 0, completionTokens: 0,
        cachedPromptTokens: 0, totalTokens: 0, consecutiveFailures: 0, noProgressSteps: 0 },
      advise: m => { messages.push(m); },
    });
  }
  expect(monitor.cycle).toMatchObject({ source: 'tools', period });
  expect(messages).toHaveLength(1);
  monitor.resetSequence();
  monitor.observe(['0'], false);
  expect(monitor.cycle).toBeUndefined();
});
