import { effectiveRates } from './pricing.js';
import { resolveAutoEffort } from './policy.js';
import type { ProviderConfig } from './client.js';
import type { ReasoningStage, ReasoningStageDecision, RunBudgetUsage } from '@harness/protocol';

export function estimatedCost(config: ProviderConfig, usage: RunBudgetUsage) {
  const r = effectiveRates(config);
  if (!r) return undefined;
  const cached = Math.min(usage.cachedPromptTokens, usage.promptTokens);
  return ((usage.promptTokens - cached) * r.input + cached * r.cached + usage.completionTokens * r.output) / 1e6;
}

// Token estimates are approximate. Do not assume a cache hit on the next request.
export function requestBudget(config: ProviderConfig, usage: RunBudgetUsage, input: number, taskLimit?: number,
  task?: { prompt: string; retry: boolean; stage?: ReasoningStage }) {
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
    ? chooseReasoning(config, task, usage, tight || maxTokens < 1024)
    : undefined;
  return { maxTokens, decision } as const;
}

function chooseReasoning(config: ProviderConfig, task: {prompt: string; retry: boolean; stage?: ReasoningStage},
  usage: RunBudgetUsage, tight: boolean): ReasoningStageDecision | undefined {
  const text = task.prompt.trim();
  const complex = text.length >= 600 || /重构|架构|多步|证明|迁移|\b(refactor|architecture|prove|migration)\b/i.test(text);
  const stage: ReasoningStage = task.retry ? 'verify' :
    usage.consecutiveFailures ? 'debug' : task.stage ??
    (/排查|排障|调试|根因|报错|\b(debug|diagnose|troubleshoot)\b/i.test(text) ? 'debug'
    : /验收|重跑|回归|验证|\b(verify|rerun|validate)\b/i.test(text) ? 'verify'
    : /规划|计划|方案|设计|架构|\b(plan|design|architecture)\b/i.test(text) && !usage.steps ? 'plan'
    : complex || text.length > 80 || /实现|修复|编写|编码|分析|测试|\b(implement|fix|analyze|code|build)\b/i.test(text) ? 'implement'
    : 'trivial');
  const [level, reason] = tight ? ['low', '预算余量较少'] :
    task.retry ? ['high', '验收失败后重跑'] :
    usage.consecutiveFailures ? ['high', '工具失败后排障'] :
    stage === 'debug' || complex ? ['high', '复杂任务'] :
    stage === 'plan' ? ['high', '规划方案'] :
    stage === 'implement' ? ['medium', '编码或分析'] :
    stage === 'verify' ? ['medium', '执行验收'] : ['low', '简单只读请求'];
  const effort = resolveAutoEffort(config.limits, level);
  return effort ? { stage, effort, reason, modelId: config.model, autoSelected: true } : undefined;
}
