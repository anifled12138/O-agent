import { expect, it } from 'vitest';
import { Microkernel } from '@harness/kernel';
import { MockModelClient } from '@harness/provider';
import { normalizeRunBudget, runAgentRuntime, RuntimeHookRegistry } from '../src/index.js';
import { createProgressAdvisor, StepMonitor } from '../src/step-monitor.js';

async function exercise(outputs: number[], hooks?: RuntimeHookRegistry, maxSteps?: number) {
  const kernel = new Microkernel('steps');
  const prompts: string[] = [];
  let i = 0;
  const modelClient = new MockModelClient((req, index) => {
    prompts.push(req.messages.at(-1)?.content ?? '');
    const more = index < outputs.length;
    return {
      content: more ? '' : 'done',
      toolCalls: more ? [{ id: 'tool_' + index, name: 'inspect', arguments: { path: 'a' } }] : [],
      usage: { promptTokens: 10, completionTokens: 5, cachedPromptTokens: 0, totalTokens: 15 },
      finishReason: more ? 'tool_calls' : 'stop', model: 'mock', latencyMs: 1,
    };
  });
  try {
    const res = await runAgentRuntime({
      kernel, modelClient, hooks, interactive: true, budget: { maxSteps },
      sessionId: 'steps', workspaceDir: process.cwd(), userPrompt: 'inspect', systemPrompt: 'test',
      toolExecutor: async () => ({ output: { value: outputs[i++] } }),
    });
    return { res, prompts, events: kernel.events.getTaskEvents('steps') };
  } finally {
    await kernel.shutdown();
  }
}

it('continues beyond 40 model requests and injects one advisory at step 30', async () => {
  const { res, prompts, events } = await exercise(Array.from({ length: 42 }, (_, i) => i));
  expect(res.run.status).toBe('completed');
  expect(res.run.usage.modelRequests).toBe(43);
  expect(res.run.budget.maxWallClockMs).toBeUndefined();
  expect(prompts[30]).toContain('已执行 30 步');
  expect(events.filter(e => e.kind === 'run.guidance')).toHaveLength(1);
  expect(events.filter(e => e.kind === 'run.step_reviewed')).toHaveLength(42);
  expect(normalizeRunBudget()).toMatchObject({ maxSteps: 120, maxModelRequests: 160, maxWallClockMs: 1_800_000,
    maxConsecutiveFailures: 8, maxNoProgressSteps: 10 });
});

it('warns on three equal batches and stops after ten unchanged retries', async () => {
  const { res, prompts } = await exercise(Array(12).fill(1));
  expect(prompts[3]).toContain('连续 3 步');
  expect(res.run.usage.steps).toBe(11);
  expect(res.run.budgetExhaustionReason).toBe('max_no_progress');
});

it('resets streaks on changed results, accepts plugin advice and enforces explicit caps', async () => {
  const hooks = new RuntimeHookRegistry();
  const streaks: number[] = [];
  hooks.register({ id: 'test', afterToolBatch(ctx) {
    streaks.push(ctx.identicalBatches);
    if (ctx.stepIndex === 1) ctx.advise('check status');
  } });
  const { res, prompts } = await exercise([1, 1, 2, 1, 1, 3], hooks, 5);
  expect(streaks).toEqual([1, 2, 1, 1, 2]);
  expect(prompts[1]).toContain('check status');
  expect(res.run.budgetExhaustionReason).toBe('max_steps');
});

it('ignores parallel ordering and uses elapsed time for slow steps', () => {
  const monitor = new StepMonitor();
  monitor.observe(['a', 'b'], true);
  expect(monitor.observe(['b', 'a'], true)).toBe(2);
  expect(monitor.observe(['b', 'a'], false)).toBe(1);
  const usage = { steps: 1, elapsedMs: 600000, modelRequests: 1, promptTokens: 0, completionTokens: 0,
    cachedPromptTokens: 0, totalTokens: 0, consecutiveFailures: 0, noProgressSteps: 0 };
  const plugin = createProgressAdvisor();
  const notices: string[] = [];
  const ctx = { usage, sessionId: 's', runId: 'r', workspaceDir: '.', stepIndex: 1,
    identicalBatches: 1, allToolsFailed: false, advise: (message: string) => { notices.push(message); } };
  plugin.afterToolBatch!(ctx);
  plugin.afterToolBatch!(ctx);
  expect(notices).toHaveLength(1);
});

it('ends a run even when its start hook rejects it', async () => {
  const hooks = new RuntimeHookRegistry();
  let ended = '';
  hooks.register({ id: 'policy', failClosed: true,
    onRunStart() { throw new Error('blocked'); },
    onRunEnd(ctx) { ended = ctx.status; },
  });
  await expect(exercise([], hooks)).rejects.toThrow('blocked');
  expect(ended).toBe('failed');
});
