import { requestBudget as allocate, type CompletionResponse } from '@harness/provider';
import type { ModelUsage } from '@harness/protocol';
import { estimateTextTokens } from './token-estimator.js';

/** Keep real prompt usage separate from cumulative billing and fallback estimates. */
export class TokenCalibration {
  private measured?: { units: number; tokens: number };

  observe(units: number, usage: ModelUsage) {
    if (units && !usage.estimated && usage.promptTokens > 0) {
      this.measured = { units, tokens: usage.promptTokens };
    }
  }

  overflow(units: number, window: number, detail: string, reservedOutput?: number) {
    // A rejected request is a lower bound, not a billable measurement.
    const actual = /(?:requested|prompt is too long:|input token count[^\d]*)\s*([\d,]+)/i.exec(detail);
    // With an explicit or provider-implicit output reservation, the rejection only proves input + output > window.
    const reserve = reservedOutput ?? Math.min(Math.floor(window * 0.1), 8192);
    const tokens = Number(actual?.[1].replaceAll(',', '')) || Math.max(1, window - reserve + 1);
    this.measured = { units, tokens: Math.max(tokens, this.estimate(units)) };
  }

  get ratio() {
    return this.measured ? this.measured.tokens / this.measured.units : 1;
  }

  estimate(units: number) {
    const base = this.measured;
    return base ? base.tokens + Math.ceil((units - base.units) * this.ratio) : units;
  }
}

export function responseUsage(response: CompletionResponse, input: number): ModelUsage {
  const usage = response.usage;
  if (usage?.totalTokens && usage.promptTokens) return usage;
  const completionTokens = usage?.completionTokens || estimateTextTokens(
    response.content + (response.reasoning ?? '') + (response.toolCalls.length ? JSON.stringify(response.toolCalls) : ''),
  );
  const promptTokens = usage?.promptTokens || input;
  return { promptTokens, completionTokens, totalTokens: usage?.totalTokens || promptTokens + completionTokens,
    cachedPromptTokens: usage?.cachedPromptTokens ?? 0, estimated: true };
}

// The session runs API stores usage as JSON. Keep its compact last-decision
// shape stable and retain the full per-request trace alongside it.
export function requestBudget(...args: Parameters<typeof allocate>) {
  const allowance = allocate(...args);
  const decision = allowance.decision;
  if (!decision) return allowance;
  const usage = args[1];
  const step = usage.modelRequests + 1;
  usage.reasoningSteps = [...(usage.reasoningSteps ?? []).filter(s => s.step !== step), { step, ...decision }];
  return {
    ...allowance, stageDecision: decision,
    decision: { effort: decision.effort, reason: decision.reason },
  };
}
