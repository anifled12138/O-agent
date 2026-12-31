import { DEFAULT_RUN_BUDGET, type RunStatus } from '@harness/protocol';
import { describe, expect, it, vi } from 'vitest';
import {
  BudgetTracker,
  createInitialBudgetUsage,
  normalizeRunBudget,
  RunStateMachine,
} from '../src/state-machine.js';

describe('run state integrity', () => {
  it.each(['bogus', 'constructor', '__proto__'])('rejects initial status %s', (status) => {
    expect(() => new RunStateMachine(status as RunStatus)).toThrow(
      new Error(`Invalid initial run status: ${status}`),
    );
  });

  it('preserves normal transitions and rejects reopening a terminal run', () => {
    const machine = new RunStateMachine();
    expect(machine.current).toBe('created');
    machine.transition('queued');
    machine.transition('running');
    machine.transition('verifying');
    machine.transition('completed');
    expect(machine.isTerminal).toBe(true);
    expect(() => machine.transition('running')).toThrow(/Invalid run state transition/);
    expect(machine.current).toBe('completed');
  });

  it('keeps unattended defaults and honors explicit interactive budgets', () => {
    expect(normalizeRunBudget()).toEqual(DEFAULT_RUN_BUDGET);
    expect(normalizeRunBudget(undefined, true)).toEqual({});
    const explicit = { maxSteps: 1, maxTotalTokens: 1 };
    expect(normalizeRunBudget(explicit, true)).toEqual(explicit);
    expect(normalizeRunBudget(explicit)).toEqual({ ...DEFAULT_RUN_BUDGET, ...explicit });
  });
});

const request = { promptTokens: 1, completionTokens: 1, cachedPromptTokens: 0, totalTokens: 2 };

describe('budget usage integrity', () => {
  it.each([NaN, -500, Infinity])('restores %s counters without disabling either budget', (invalid) => {
    vi.useFakeTimers();
    try {
      const restored = { elapsedMs: invalid, totalTokens: invalid };
      const clock = new BudgetTracker({ maxWallClockMs: 1 }, restored);
      const tokens = new BudgetTracker({ maxTotalTokens: request.totalTokens }, restored);
      expect(clock.usage).toMatchObject({ elapsedMs: 0, totalTokens: 0 });
      expect(clock.checkBeforeStep().exhausted).toBe(false);
      expect(tokens.checkBeforeStep().exhausted).toBe(false);
      vi.advanceTimersByTime(1);
      expect(clock.checkBeforeStep()).toMatchObject({ exhausted: true, reason: 'max_wall_clock' });
      tokens.recordModelRequest(request);
      expect(tokens.checkBeforeStep()).toMatchObject({ exhausted: true, reason: 'max_total_tokens' });
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([NaN, -100, Infinity])('ignores %s provider counts and preserves valid totals', (invalid) => {
    const budget = { maxTotalTokens: request.totalTokens * 2 };
    const tracker = new BudgetTracker(budget);
    tracker.recordModelRequest(request);
    tracker.recordModelRequest({
      promptTokens: invalid,
      completionTokens: invalid,
      cachedPromptTokens: invalid,
      totalTokens: invalid,
      estimated: true,
    });
    expect(tracker.usage).toMatchObject({ ...request, modelRequests: 2, estimated: true });
    expect(tracker.checkBeforeStep().exhausted).toBe(false);
    const resumed = new BudgetTracker(budget, tracker.usage);
    resumed.recordModelRequest(request);
    expect(resumed.usage.totalTokens).toBe(budget.maxTotalTokens);
    expect(resumed.checkBeforeStep()).toMatchObject({ exhausted: true, reason: 'max_total_tokens' });
  });

  it('normalizes persisted counters independently and truncates positive fractions', () => {
    const usage = createInitialBudgetUsage({
      steps: 1.9, modelRequests: -1, promptTokens: NaN, completionTokens: Infinity,
      cachedPromptTokens: -1, consecutiveFailures: NaN, noProgressSteps: -Infinity,
    });
    expect(usage).toEqual({ ...createInitialBudgetUsage(), steps: 1 });
  });

  it('detaches the restored reasoning history from the input array', () => {
    const step = {
      step: 1, stage: 'plan', effort: 'high', reason: 'planning', modelId: 'mock', autoSelected: true,
    } as const;
    const reasoningSteps = [step];
    const usage = createInitialBudgetUsage({ reasoningSteps });
    reasoningSteps.pop();
    expect(usage.reasoningSteps).toEqual([step]);
    expect(usage.reasoningSteps?.[0]).toBe(step);
  });
});
