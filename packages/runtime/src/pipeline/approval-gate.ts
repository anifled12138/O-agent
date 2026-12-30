import { computeDigest, type ToolCallRequest } from '@harness/protocol';
import type { StepContext } from './types.js';

type ToolGateResult =
  | { allowed: true; args: ToolCallRequest['arguments'] }
  | { allowed: false; args: ToolCallRequest['arguments']; summary: string; reason?: string;
      failureClass: 'permission_denied' | 'invalid_args' };

async function suspended<T>(
  ctx: StepContext, status: 'waiting_approval' | 'waiting_user', reason: string, wait: () => Promise<T>,
) {
  ctx.transitionTo(status, reason);
  try {
    return await wait();
  } finally {
    if (ctx.runRecord.status === status) ctx.transitionTo('running');
  }
}

export function withUserQuestion<T>(ctx: StepContext, execute: () => Promise<T>) {
  return suspended(ctx, 'waiting_user', '等待用户回复', execute);
}

/** Evaluate policy against the final hook-modified arguments, before writing execution intent. */
export async function evaluateApproval(
  ctx: StepContext, tc: ToolCallRequest, stepId: string,
): Promise<ToolGateResult> {
  const { params, runRecord: { id: runId }, branchId, stepIndex } = ctx;
  const { sessionId, workspaceDir, approvalGate } = params;
  const hook = await params.hooks?.runBeforeToolCall({
    runId, sessionId, workspaceDir, stepIndex, stepId, branchId, toolCall: tc,
  });
  if (hook && !hook.allowed) return {
    allowed: false, args: tc.arguments, failureClass: 'permission_denied',
    summary: `已被运行时钩子拦截：${tc.name}`, reason: hook.reason,
  };
  const args = hook?.args ?? tc.arguments;
  if (typeof args._parseError === 'string') return {
    allowed: false, args, failureClass: 'invalid_args',
    summary: `参数解析失败：${tc.name}`, reason: `工具参数 JSON 解析失败：${args._parseError}`,
  };
  if (params.persistence?.confirmedEffect?.(sessionId, tc.name, computeDigest(args))) {
    const reason = '已人工核实该操作生效，禁止重复执行：' + tc.name;
    return { allowed: false, args, failureClass: 'permission_denied', summary: reason, reason };
  }
  if (approvalGate) {
    const effectiveCall = { ...tc, arguments: args };
    // Avoid emitting bogus waiting_approval status transitions when the policy already auto-allows.
    const fastAllowed = params.canRunToolWithoutApproval?.(effectiveCall) === true;
    const approval = fastAllowed
      ? await approvalGate(effectiveCall, { runId, sessionId, stepIndex })
      : await suspended(ctx, 'waiting_approval', `等待确认执行 ${tc.name}`, () =>
          approvalGate(effectiveCall, { runId, sessionId, stepIndex }));
    if (!approval.allowed) return {
      allowed: false, args, failureClass: 'permission_denied',
      summary: `已拒绝执行 ${tc.name}`, reason: approval.reason ?? '用户拒绝了该操作',
    };
  }
  return { allowed: true, args };
}
