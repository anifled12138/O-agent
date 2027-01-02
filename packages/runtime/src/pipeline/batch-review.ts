import { computeDigest, newId, type ChatMessage } from '@harness/protocol';
import { spillToolOutputIfNeeded } from '../context-manager.js';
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
  if (params.signal?.aborted) return transitionTo('cancelled', '用户已停止运行');
  const identicalBatches = monitor.observe(
    toolResults.map(({ tc, content }) => fingerprints.get(tc) ?? computeDigest([tc.name, tc.arguments, content])),
    canParallel,
  );
  budgetTracker.recordStep({ allToolsFailed, madeProgress: monitor.madeProgress });
  const limit = budgetTracker.checkBeforeStep();
  const stopReason = limit.reason;
  const cycle = monitor.cycle && Object.freeze({ ...monitor.cycle });
  const usage = Object.freeze({ ...budgetTracker.usage });
  params.kernel.events.append({
    taskId: params.sessionId,
    kind: 'run.step_reviewed',
    payload: { runId, branchId, stepId: currentStepId, stepIndex, identicalBatches, cycle, allToolsFailed, stopReason },
  });
  const advice: StepGuidance[] = [];
  const current = invocations.filter(i => i.turnId === turnId);
  const observations = current.every(i => i.effectClass === 'read_only' && i.status === 'done')
    ? toolResults.map(item => fingerprints.get(item.tc) ?? computeDigest([item.tc.name, item.content])) : [];
  const revisits = monitor.reviewReads(observations, current.some(i => i.effectClass !== 'read_only' && i.status === 'done'));
  if (revisits === 2 && !cycle && identicalBatches === 1) {
    advice.push({ reason: 'repetition', message: '最近两批只读操作没有产生新的结果。请根据目标判断还缺什么证据，选择能区分假设的验证，或直接交付已有结果。无需复述计划。' });
  }
  const failures = invocations.filter(i => i.turnId === turnId && (i.status === 'error' || i.status === 'denied'))
    .map(i => ({ id: i.toolCallId, kind: i.failureClass ?? 'execution_error' as const,
      effect: i.effectClass, chars: i.error?.length ?? 0 }));
  let shorten = false;
  await batchHooks.emit('afterToolBatch', {
    runId, sessionId: params.sessionId, workspaceDir: params.workspaceDir,
    stepIndex, stepId: currentStepId, branchId, usage, identicalBatches, cycle, allToolsFailed, stopReason,
    recovery: { budget: Object.freeze({ ...budgetTracker.budget }), failures,
      outcomes: current.map(i => ({ name: i.toolName, ok: i.status === 'done' })),
      shortenFailedOutputs: () => { shorten = true; } },
    advise: (message, reason = 'plugin') => {
      if (message.trim()) advice.push({ reason, message });
    },
  });
  // Decide the final representation before appending it to either history.
  for (const item of toolResults) {
    const failure = failures.find(f => f.id === item.tc.id);
    if (failure && !item.content.includes('.o-artifacts/')) {
      const spilled = await spillToolOutputIfNeeded({
        rawOutput: item.content, maxInlineChars: shorten ? 0 : batch.maxInlineChars,
        runId, sessionId: params.sessionId, toolCallId: item.tc.id, toolName: item.tc.name,
        workspaceDir: params.isWorkspaceLocal === false ? undefined : params.workspaceDir,
      });
      if (spilled.artifact) {
        journal.artifacts.push(spilled.artifact);
        params.persistence?.saveArtifact(spilled.artifact);
        params.emit?.({ type: 'artifact_created', artifact: spilled.artifact });
        item.content = '[' + failure.kind + '] ' + spilled.inlineContent;
      }
    }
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


  if (stopReason) {
    runRecord.budgetExhaustionReason = stopReason;
    transitionTo('budget_exhausted', limit.message);
    return;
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
