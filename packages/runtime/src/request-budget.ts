import { requestBudget as allocate } from '@harness/provider';
import type { ReasoningStageDecision, RunBudgetUsage } from '@harness/protocol';
export { estimatedCost } from '@harness/provider';

type StepUsage = RunBudgetUsage & {
  reasoningSteps?: Array<ReasoningStageDecision & { step: number }>;
};

// The session runs API stores usage as JSON. Keep its compact last-decision
// shape stable and retain the full per-request trace alongside it.
export function requestBudget(...args: Parameters<typeof allocate>) {
  const allowance = allocate(...args);
  const decision = allowance.decision;
  if (!decision) return allowance;
  const usage: StepUsage = args[1];
  const step = usage.modelRequests + 1;
  usage.reasoningSteps = [...(usage.reasoningSteps ?? []).filter(s => s.step !== step), { step, ...decision }];
  return {
    ...allowance, stageDecision: decision,
    decision: { effort: decision.effort, reason: decision.reason },
  };
}
