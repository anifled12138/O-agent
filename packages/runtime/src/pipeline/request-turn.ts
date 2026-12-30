import { setTimeout as sleep } from 'node:timers/promises';
import type { createCompactionBridge } from './compaction-bridge.js';
import { assemblePrompt, measurePrompt, type ToolSelection } from './prompt-assembler.js';
import { consumeModelTurn, RetryableRequest } from './stream-consumer.js';
import type { Conversation, StepContext } from './types.js';

/** Retries stay under the same step lease. Hooks, steering and observations run once. */
export async function requestTurn(
  step: StepContext, conversation: Conversation, selection: ToolSelection, retry: boolean,
  compact: ReturnType<typeof createCompactionBridge>,
) {
  const { params, budgetTracker, runRecord, transitionTo } = step;
  const { contextWindow } = params.modelClient.config;
  let prompt = await assemblePrompt(step, conversation, selection.exposedTools, retry);
  const refresh = () => measurePrompt(step, conversation, retry);
  const overflow = prompt.inputEstimate >= contextWindow;
  const automatic = await compact(overflow ? {} : undefined, overflow);
  if (automatic.compacted || automatic.method) prompt = refresh();
  let failures = 0;
  let unchangedOverflow = false;
  for (;;) {
    params.signal?.throwIfAborted();
    const limit = budgetTracker.checkBeforeStep();
    if (limit.exhausted) {
      runRecord.budgetExhaustionReason = limit.reason;
      transitionTo('budget_exhausted', limit.message);
      return;
    }
    const { allowance } = prompt;
    if ('reason' in allowance && allowance.reason) {
      runRecord.budgetExhaustionReason = allowance.reason;
      transitionTo('budget_exhausted', allowance.message);
      return;
    }
    try {
      const turn = await consumeModelTurn(step, prompt);
      return { ...turn, prompt };
    } catch (error) {
      if (!(error instanceof RetryableRequest)) throw error;
      if (error.usage) budgetTracker.recordModelRequest(error.usage);
      else budgetTracker.usage.modelRequests++;
      params.kernel.events.append({
        taskId: params.sessionId, kind: 'turn.continuation',
        payload: { runId: runRecord.id, stepIndex: step.stepIndex, branchId: step.branchId,
          reason: error.overflow ? 'context_overflow' : 'transient_network', discardPartial: true },
      });
      if (budgetTracker.checkBeforeStep().exhausted) continue;
      if (error.overflow) {
        const { calibration, units } = prompt;
        calibration.overflow(units, contextWindow, error.message, prompt.omitOutputLimit ? undefined : allowance.maxTokens);
        let result = await compact({}, true);
        if (!result.compacted) {
          // Emergency fallback: if keeping the latest group couldn't shrink below window, fold everything locally.
          result = await compact({ keepRecentCount: 0, localOnly: true }, true);
        }
        if (result.compacted) {
          prompt = refresh();
          unchangedOverflow = false;
          continue;
        }
        // A reservation can itself cause overflow. Recompute the allowance for a
        // budgeted retry instead of sending the identical rejected request again.
        if (unchangedOverflow) {
          transitionTo('interrupted', error.message);
          return;
        }
        unchangedOverflow = true;
        prompt = budgetTracker.budget.maxTotalTokens !== undefined
          ? refresh() : { ...prompt, omitOutputLimit: true };
        continue;
      }
      // Linear backoff in seconds, bounded only by Node's signed timer range and the caller's deadline.
      const remaining = (budgetTracker.budget.maxWallClockMs ?? Infinity) - budgetTracker.usage.elapsedMs;
      await sleep(Math.min(++failures * 1000, remaining, 0x7fffffff), undefined, { signal: params.signal });
      prompt = refresh();
    }
  }
}
