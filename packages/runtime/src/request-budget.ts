import { resolveAutoEffort, type ProviderConfig } from '@harness/provider';
import type { RunBudgetUsage } from '@harness/protocol';

export function estimatedCost(config: ProviderConfig, usage: RunBudgetUsage) {
  const r = config.rates;
  if (!r) return undefined;
  const cached = Math.min(usage.cachedPromptTokens, usage.promptTokens);
  return ((usage.promptTokens - cached) * r.input + cached * r.cached + usage.completionTokens * r.output) / 1e6;
}

// Token estimates are approximate. Do not assume a cache hit on the next request.
export function requestBudget(config: ProviderConfig, usage: RunBudgetUsage, input: number, taskLimit?: number,
  task?: { prompt: string; retry: boolean }) {
  let remaining = config.contextWindow - input;
  let tight = remaining <= config.contextWindow * 0.2;
  if (remaining < 1) return { reason: 'context_limit', message: '压缩后预计输入仍超过上下文预算，请缩短输入或提高预算' } as const;
  if (taskLimit) {
    const taskRemaining = taskLimit - usage.totalTokens - input;
    tight ||= taskRemaining <= taskLimit * 0.2;
    remaining = Math.min(remaining, taskRemaining);
    if (remaining < 1) return { reason: 'max_total_tokens', message: '预计本次请求会超过任务 Token 预算' } as const;
  }
  const rates = config.rates;
  if (rates?.budget) {
    const funds = (rates.budget - (estimatedCost(config, usage) ?? 0)) * 1e6 - input * Math.max(rates.input, rates.cached);
    tight ||= funds <= rates.budget * 1e6 * 0.2;
    if (funds < 0 || funds < rates.output) return { reason: 'cost_limit', message: '预计本次请求会超过任务费用预算' } as const;
    if (rates.output) remaining = Math.min(remaining, Math.floor(funds / rates.output));
  }
  const maxTokens = Math.min(config.maxTokens ?? remaining, remaining);
  const decision = config.effort === 'auto' && task
    ? chooseReasoning(config, task.prompt, task.retry || usage.consecutiveFailures > 0, tight || maxTokens < 1024)
    : undefined;
  return { maxTokens, decision } as const;
}

// This policy only selects an advertised effort. It never expands the output or spend allowance.
function chooseReasoning(config: ProviderConfig, prompt: string, retry: boolean, tight: boolean) {
  const pick = (level: string, reason: string) => {
    const effort = resolveAutoEffort(config.limits, level);
    return effort ? { effort, reason } : undefined;
  };
  if (tight) return pick('low', '预算余量较少');
  if (retry) return pick('high', '工具或验收失败后重试');
  const text = prompt.trim();
  if (text.length >= 600 || /重构|排查|调试|架构|多步|证明|迁移|根因|\b(refactor|debug|diagnose|architecture|prove|migration)\b/i.test(text))
    return pick('high', '复杂任务');
  if (text.length > 80 || /实现|修复|设计|分析|测试|\b(implement|fix|design|analyze)\b/i.test(text))
    return pick('medium', '开发或分析任务');
  return pick('low', '简短请求');
}
