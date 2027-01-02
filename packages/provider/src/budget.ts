import { catalog, resolveAutoEffort, resolveCompressAt, type ModelLimits } from './policy.js';
import type { ProviderConfig } from './client.js';
import type { ReasoningStage, ReasoningStageDecision, RunBudgetUsage } from '@harness/protocol';

// Token estimates are approximate. Do not assume a cache hit on the next request.
export function requestBudget(config: ProviderConfig, usage: RunBudgetUsage, input: number, taskLimit?: number,
  task?: { prompt: string; retry: boolean; depth?: "low" | "medium" | "high"; stage?: ReasoningStage }) {
  const remaining = config.contextWindow - input;
  const taskRemaining = taskLimit === undefined ? Infinity : taskLimit - usage.totalTokens - input;
  if (taskRemaining < 1) {
    return { reason: 'max_total_tokens', message: '预计本次请求会超过任务 Token 预算' } as const;
  }
  // Never turn a context estimate into an implicit generation limit. A task
  // budget only needs a wire parameter when it can bind before native output.
  const output = config.limits?.output ?? catalog(config.kind, config.model).output;
  const ceiling = config.maxTokens === undefined
    ? (taskRemaining < (output ?? config.contextWindow) ? taskRemaining : undefined)
    : Math.min(config.maxTokens, taskRemaining);
  // Only fit an explicit ceiling to the estimated space if the visible-output
  // reserve still fits. Otherwise ask for compaction before generation.
  const needsRoom = ceiling !== undefined && remaining < Math.ceil(ceiling / 4);
  const needsCompaction = needsRoom || input >= config.contextWindow * resolveCompressAt(null, config.compressAt) / 100;
  const maxTokens = ceiling === undefined || needsRoom ? ceiling : Math.min(ceiling, remaining);
  const tight = remaining <= config.contextWindow * 0.2 || (taskLimit !== undefined && taskRemaining <= taskLimit * 0.2);
  const decision = config.effort === 'auto' && task
    ? chooseReasoning(config, task, usage, tight || (maxTokens !== undefined && maxTokens < 1024))
    : undefined;
  return { maxTokens, needsCompaction, decision } as const;
}

function chooseReasoning(config: ProviderConfig, task: {prompt: string; retry: boolean; depth?: "low" | "medium" | "high"; stage?: ReasoningStage},
  usage: RunBudgetUsage, tight: boolean): ReasoningStageDecision | undefined {
  const recommendation = recommendReasoningEffort({
    ...task, limits: config.limits, tight, steps: usage.steps, consecutiveFailures: usage.consecutiveFailures,
  });
  if (!recommendation) return undefined;
  const { stage, effort, reason } = recommendation;
  return { stage, effort, reason, modelId: config.model, autoSelected: true };
}

/** Advisory only. The runtime consults this policy exclusively for auto effort. */
export function recommendReasoningEffort(params: {
  prompt: string;
  retry?: boolean;
  consecutiveFailures?: number;
  steps?: number;
  tight?: boolean;
  limits?: ModelLimits;
  depth?: "low" | "medium" | "high";
  stage?: ReasoningStage;
}) {
  const { retry, consecutiveFailures, steps, tight, limits } = params;
  if (params.depth && !tight && !retry && !consecutiveFailures) {
    const effort = resolveAutoEffort(limits, params.depth);
    const stage: ReasoningStage = params.stage ?? (params.depth === 'low' ? 'trivial' : 'plan');
    return effort ? { stage, level: params.depth, effort, reason: 'AI ' + params.depth } : undefined;
  }
  const text = params.prompt.trim();
  const complex = text.length >= 600 || /重构|架构|多步|证明|迁移|\b(refactor|architecture|prove|migration)\b/i.test(text);
  const stage: ReasoningStage = retry ? 'verify' :
    consecutiveFailures ? 'debug' : params.stage ??
    (/排查|排障|调试|根因|报错|\b(debug|diagnose|troubleshoot)\b/i.test(text) ? 'debug'
    : /验收|重跑|回归|验证|\b(verify|rerun|validate)\b/i.test(text) ? 'verify'
    : /规划|计划|方案|设计|架构|\b(plan|design|architecture)\b/i.test(text) && !steps ? 'plan'
    : complex || text.length > 80 || /实现|修复|编写|编码|分析|测试|\b(implement|fix|analyze|code|build)\b/i.test(text) ? 'implement'
    : 'trivial');
  const [level, reason]: ['low' | 'medium' | 'high', string] = tight ? ['low', '预算余量较少'] :
    retry ? ['high', '验收失败后重跑'] :
    consecutiveFailures ? ['high', '工具失败后排障'] :
    stage === 'debug' || complex ? ['high', '复杂任务'] :
    stage === 'plan' ? ['high', '规划方案'] :
    stage === 'implement' ? ['medium', '编码或分析'] :
    stage === 'verify' ? ['medium', '执行验收'] : ['low', '简单只读请求'];
  const effort = resolveAutoEffort(limits, level);
  return effort ? { stage, level, effort, reason } : undefined;
}
