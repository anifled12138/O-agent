import { computeDigest, newId, type ChatMessage } from '@harness/protocol';
import type { RuntimeHookRegistry } from '../hooks.js';
import type { StepGuidance } from '../step-monitor.js';
import type { dispatchTools } from './tool-dispatcher.js';
import type { StepContext, ToolJournal } from './types.js';

/** Store results in request order and review the complete batch before another model request. */
export async function reviewBatch(
  ctx: StepContext, journal: ToolJournal, llmMessages: ChatMessage[], turnId: string,
  batchHooks: RuntimeHookRegistry, batch: Awaited<ReturnType<typeof dispatchTools>>,
) {
  const { params, runRecord, branchId, stepIndex, currentStepId, monitor, budgetTracker, transitionTo } = ctx;
  const runId = runRecord.id;
  const { invocations } = journal;
  const { toolResults, fingerprints, canParallel, allToolsFailed } = batch;
  for (const item of toolResults) {
    llmMessages.push({
      role: 'tool',
      toolCallId: item.tc.id,
      toolName: item.tc.name,
      content: item.content,
    });
    params.persistence?.appendTurn({
      id: newId('turn'),
      runId,
      sessionId: params.sessionId,
      stepIndex,
      stepId: item.stepId ?? currentStepId,
      branchId,
      role: 'tool',
      toolCallId: item.tc.id,
      toolName: item.tc.name,
      content: item.content,
      createdAt: new Date().toISOString(),
    });
  }

  if (params.signal?.aborted) return transitionTo('cancelled', '用户已停止运行');
  const identicalBatches = monitor.observe(
    toolResults.map(({ tc, content }) => fingerprints.get(tc) ?? computeDigest([tc.name, tc.arguments, content])),
    canParallel,
  );
  budgetTracker.recordStep({ allToolsFailed, madeProgress: monitor.madeProgress });
  const limit = budgetTracker.checkBeforeStep();
  const repeatedFailure = allToolsFailed && identicalBatches >= 3;
  const stopReason = limit.reason ?? (repeatedFailure ? 'max_no_progress' : undefined);
  const cycle = monitor.cycle && Object.freeze({ ...monitor.cycle });
  const usage = Object.freeze({ ...budgetTracker.usage });
  params.kernel.events.append({
    taskId: params.sessionId,
    kind: 'run.step_reviewed',
    payload: { runId, branchId, stepId: currentStepId, stepIndex, identicalBatches, cycle, allToolsFailed, stopReason },
  });
  const advice: StepGuidance[] = [];
  const failures = invocations.filter(i => i.turnId === turnId && (i.status === 'error' || i.status === 'denied'))
    .map(i => ({ id: i.toolCallId, kind: i.failureClass ?? 'execution_error' as const,
      effect: i.effectClass, chars: i.error?.length ?? 0 }));
  let shorten = false;
  await batchHooks.emit('afterToolBatch', {
    runId, sessionId: params.sessionId, workspaceDir: params.workspaceDir,
    stepIndex, stepId: currentStepId, branchId, usage, identicalBatches, cycle, allToolsFailed, stopReason,
    recovery: { budget: Object.freeze({ ...budgetTracker.budget }), failures,
      shortenFailedOutputs: () => { shorten = true; } },
    advise: (message, reason = 'plugin') => {
      if (message.trim() && advice.length < 4) advice.push({ reason, message: message.trim().slice(0, 500) });
    },
  });
  if (stopReason) {
    runRecord.budgetExhaustionReason = stopReason;
    transitionTo('budget_exhausted', limit.message ?? '连续三步工具输入与失败结果相同，已停止重试');
    return;
  }
  if (shorten && failures.length) {
    // Only shorten this batch's failed outputs. Keep call IDs and durable turns intact.
    for (const msg of llmMessages.slice(-toolResults.length)) {
      if (msg.role === 'tool' && msg.content.length > 900 && failures.some(f => f.id === msg.toolCallId)) {
        msg.content = msg.content.slice(0, 420) + '\n[已省略失败日志中段]\n' + msg.content.slice(-420);
      }
    }
  }
  for (const { reason, message } of advice) {
    const content = `[运行时提示]\n${message}`;
    llmMessages.push({ role: 'user', content });
    params.persistence?.appendTurn({
      id: newId('turn'), runId, sessionId: params.sessionId, stepIndex, stepId: currentStepId,
      branchId, role: 'guidance', content, createdAt: new Date().toISOString(),
    });
    params.kernel.events.append({
      taskId: params.sessionId, kind: 'run.guidance',
      payload: { runId, branchId, stepId: currentStepId, stepIndex, reason, identicalBatches },
    });
    params.emit?.({ type: 'run_guidance', runId, stepIndex, reason, message });
  }
}
