import { setTimeout as sleep } from 'node:timers/promises';
import type { createCompactionBridge } from './compaction-bridge.js';
import { assemblePrompt, measurePrompt, type ToolSelection } from './prompt-assembler.js';
import { consumeModelTurn, RetryableRequest } from './stream-consumer.js';
import type { Conversation, StepContext } from './types.js';

// Bound transient mid-stream retries to 5 attempts with exponential backoff capped at 60s
// (5s -> 10s -> 20s -> 40s -> 60s, ~2m15s total recovery window) so 1-minute upstream blips self-heal.
const MAX_TRANSIENT_RETRIES = 5;
const TRANSIENT_BASE_BACKOFF_MS = 5_000;
const TRANSIENT_MAX_BACKOFF_MS = 60_000;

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
      // If the transport layer already exhausted its retry budget, or mid-stream drops hit the 5-retry cap,
      // stop cleanly instead of spinning forever on an unreachable upstream.
      if (error.retryExhausted || failures >= MAX_TRANSIENT_RETRIES) {
        transitionTo(
          'interrupted',
          `模型请求连续重试失败（最多 ${MAX_TRANSIENT_RETRIES} 次）：${error.message}`,
        );
        return;
      }
      const attempt = ++failures;
      const delayMs = Math.min(TRANSIENT_MAX_BACKOFF_MS, TRANSIENT_BASE_BACKOFF_MS * 2 ** (attempt - 1));
      const remaining = (budgetTracker.budget.maxWallClockMs ?? Infinity) - budgetTracker.usage.elapsedMs;
      const waitMs = Math.min(delayMs, remaining, 0x7fffffff);
      params.emit?.({
        type: 'run_guidance',
        runId: runRecord.id,
        stepIndex: step.stepIndex,
        reason: 'transient_retry',
        message: `模型连接波动，${Math.max(1, Math.round(waitMs / 1000))} 秒后进行第 ${attempt}/${MAX_TRANSIENT_RETRIES} 次重试...`,
      });
      await sleep(waitMs, undefined, { signal: params.signal });
      prompt = refresh();
    }
  }
}
