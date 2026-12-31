import type { RuntimePlanStep, RuntimeTaskState } from '../steering-intent.js';
import { classifySteeringIntent } from '../steering-intent.js';
import type { RunArtifactRecord } from '@harness/protocol';

// The session tool acknowledges a read-back with stepCount. Full submissions
// replace the plan, sparse submissions update by ID in existing order.
export function recordPlan(state: RuntimeTaskState, input: unknown, output: unknown) {
  const result = output as { ok?: boolean; error?: unknown; steps?: unknown; stepCount?: number } | null;
  if (result?.ok === false || result?.error) return;
  const steps = result?.steps ?? input;
  if (!Array.isArray(steps) || !steps.every(s => typeof s?.id === 'string')) return;
  const partial = steps.some(s => s.title === undefined || s.status === undefined);
  const plan = new Map((state.plan ?? []).map(s => [s.id, s]));
  const next = partial ? new Map(plan) : new Map<string, RuntimePlanStep>();
  for (const step of steps) {
    const prev = plan.get(step.id);
    const title = step.title ?? prev?.title;
    const status = step.status ?? prev?.status ?? 'pending';
    if (typeof title !== 'string' || !title.trim() || !['pending', 'in_progress', 'done', 'failed'].includes(status)) return;
    next.set(step.id, { id: step.id, title, status, goal: step.goal || prev?.goal });
  }
  if (result?.stepCount !== undefined && result.stepCount !== next.size) return;
  state.plan = [...next.values()];
  state.updatedAt = new Date().toISOString();
}

export function remaining(state: RuntimeTaskState) {
  return state.plan?.filter(s => s.status === 'in_progress' || s.status === 'pending') ?? [];
}

export function checkpoint(state: RuntimeTaskState, artifacts: RunArtifactRecord[]) {
  const unverified = state.unverifiedModifiedFiles ?? [];
  return structuredClone({
    remainingSteps: remaining(state),
    constraints: state.constraints,
    forbidWriteConstraint: state.forbidWriteConstraint,
    verifiedModifiedFiles: (state.verifiedModifiedFiles ?? []).filter(path => !unverified.includes(path)),
    unverifiedModifiedFiles: unverified,
    artifactPaths: [...new Set([...state.artifacts, ...state.artifactPaths ?? [], ...artifacts.map(a => a.relPath)])],
  });
}

export const stopRequest = /^(?:please\s+|请)?(?:stop|cancel|pause|abort|停止|停下|暂停|取消|别继续|不要继续)(?:\s+(?:now|the task|working)|执行|任务|运行|吧)?[.!。！\s]*$/i;
const userBoundaries = [
  /[?？]\s*["'”）)]*$/u,
  /\b(?:please (?:provide|confirm|approve|choose|sign in|log in|upload|grant)|(?:waiting for|need|awaiting) (?:you|your|user))\b/i,
  /\b(?:(?:cannot|can't|unable to) (?:proceed|continue)|blocked by|permission denied|access denied)\b/i,
  /\b(?:missing|invalid|required|without|no)\s+(?:an? |the )?(?:api[ _-]?key|credentials?|token|permissions?|environment variable)\b/i,
  /\b(?:api[ _-]?key|credentials?|token|environment variable|environment|network)\b.*\b(?:missing|required|not set|unavailable|offline)\b/i,
  /(?:请|需要|等待)(?:您|你|用户)?(?:先)?(?:提供|确认|授权|登录|选择|回复|批准|上传|操作)|无法继续|缺少(?:权限|凭据|密钥|环境变量)|权限不足|环境不可用/,
];
const readOnly = /^(?:read|review|inspect|check|analy[sz]e|summari[sz]e|explain|compare|list|audit|verify|search|find|grep|diagnose|investigate|trace|measure|profile|evaluate|survey|explore)\b|^(?:阅读|查看|检查|分析|总结|对比|审查|验证|搜索|查找|排查|调研|统计|评估|定位|追踪|梳理|核实)/i;
const write = /\b(?:write|edit|modify|delete|create|fix|implement|patch|update|save|commit|deploy)\b|修改|写入|删除|创建|修复|实现|保存|提交|部署/i;

export function planDecision(state: RuntimeTaskState, answer: string, nudges: number) {
  const steps = remaining(state);
  if (!steps.length) return;
  const forbid = state.forbidWriteConstraint || state.constraints.some(c => classifySteeringIntent(c) === 'forbid_constraint');
  if (forbid && steps.some(s => !readOnly.test(s.title.trim()) || write.test([s.title, s.goal].join(' '))))
    return { interrupt: '用户禁止写入，计划尚未完成' };
  if (userBoundaries.some(pattern => pattern.test(answer.trim()))) return { interrupt: '计划尚未完成，等待用户输入或外部条件' };
  // Two consecutive nudges without a tool call or plan progress confirm a
  // repeated fixed point. Stop spending tokens on the same request.
  if (nudges >= 2) return { interrupt: '连续两次提醒后计划仍无进展' };
  const list = steps.map(({ id, title }) => JSON.stringify({ id, title })).join('\n');
  return { guidance: '[运行时计划提醒] 请遵守用户约束，继续执行以下未完成步骤，用 update_plan 更新实际进度，完成验证后再总结。\n' + list };
}
