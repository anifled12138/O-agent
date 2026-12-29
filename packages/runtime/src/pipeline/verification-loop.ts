import { newId, type ChatMessage, type VerificationReport } from '@harness/protocol';
import type { CompletionResponse } from '@harness/provider';
import { runVerificationGate } from '../failure-verifier.js';
import type { RunContext, ToolJournal } from './types.js';

export function createVerificationLoop(ctx: RunContext, journal: ToolJournal) {
  const { params, runRecord, branchId, getActiveStepId, budgetTracker, transitionTo, taskState, monitor } = ctx;
  const runId = runRecord.id;
  const { mutatedPaths, executedCommands, expectedDigests, commandFailures } = journal;
  let lastVerification: VerificationReport | undefined;
  let verificationAttempt = 0;
  let failedVerifications = 0;
  let pluginContinuations = 0;
  const decide = async (
    stepIndex: number, stage: 'beforeStep' | 'beforeRunComplete', report?: VerificationReport, answer?: string,
  ) => {
    const decision = await params.hooks?.decide(stage, {
      runId, branchId, sessionId: params.sessionId, workspaceDir: params.workspaceDir, stepIndex,
      stepId: getActiveStepId(), usage: Object.freeze({ ...budgetTracker.usage }),
      verification: report && structuredClone(report), answer,
    });
    if (decision) params.kernel.events.append({
      taskId: params.sessionId, kind: 'run.hook_decision',
      payload: { runId, branchId, stepIndex, stage, hookId: decision.hookId, action: decision.action },
    });
    return decision;
  };
  const maxVerificationAttempts = Math.max(1, params.maxVerificationAttempts ?? 2);

  async function verify(
    stepIndex: number, currentStepId: string, llmMessages: ChatMessage[],
    response: Pick<CompletionResponse, 'content' | 'reasoning'>,
  ) {
    transitionTo('verifying', '执行独立验证检查');
    params.kernel.events.append({
      taskId: params.sessionId,
      kind: 'task.verifying',
      payload: { runId, branchId, stepIndex, attempt: verificationAttempt + 1, pathCount: mutatedPaths.length },
    });
    await params.hooks?.emit('beforeVerification', {
      runId,
      sessionId: params.sessionId,
      workspaceDir: params.workspaceDir,
      stepIndex, stepId: currentStepId, branchId,
      mutatedPaths,
      executedCommands,
    });

    verificationAttempt += 1;
    const report = await runVerificationGate({
      runId,
      sessionId: params.sessionId,
      attempt: verificationAttempt,
      workspaceDir: params.workspaceDir,
      mutatedPaths,
      hasMutations: journal.hasMutations,
      specs: params.verifiers,
      additionalChecks: params.additionalChecks?.(),
      commandFailures: [...commandFailures.values()],
      expectedDigests,
      signal: params.signal,
    });
    lastVerification = report;
    params.persistence?.saveVerification(report);
    params.emit?.({ type: 'verification_completed', report });
    params.kernel.events.append({
      taskId: params.sessionId,
      kind: 'verification.completed',
      payload: { runId, branchId, stepIndex, status: report.status, attempt: report.attempt },
    });

    await params.hooks?.emit('afterVerification', {
      runId, sessionId: params.sessionId, workspaceDir: params.workspaceDir,
      stepIndex, stepId: currentStepId, branchId, verification: structuredClone(report),
    });
    if (params.signal?.aborted) return transitionTo('cancelled', '用户已停止运行');
    if (report.status === 'passed' || report.status === 'skipped' || report.status === 'unverifiable') {
      const decision = await decide(stepIndex, 'beforeRunComplete', report, response.content);
      if (params.signal?.aborted) {
        transitionTo('cancelled', '用户已停止运行');
        return;
      }
      if (decision?.action === 'reject') {
        transitionTo('failed', decision.reason);
        return;
      }
      const steeringPending = params.steeringQueue?.listPending(params.sessionId).some(m => m.mode === 'steer');
      if (steeringPending || decision?.action === 'continue') {
        // Fresh user input takes precedence over plugin continuations.
        if (!steeringPending && ++pluginContinuations > 2) {
          transitionTo('failed', '插件连续要求补充执行，已达两次续跑上限');
          return;
        }
        llmMessages.push({ role: 'assistant', content: response.content, reasoning: response.reasoning });
        if (!steeringPending && decision) {
          const content = '[运行时验收反馈] ' + decision.reason;
          llmMessages.push({ role: 'user', content });
          params.persistence?.appendTurn({
            id: newId('turn'), sessionId: params.sessionId, runId, stepIndex,
            stepId: currentStepId, branchId, role: 'guidance', content, createdAt: new Date().toISOString(),
          });
          params.emit?.({ type: 'run_guidance', runId, stepIndex, reason: 'plugin', message: decision.reason });
        }
        monitor.resetSequence();
        transitionTo('running');
        return;
      }
      transitionTo('completed');
      return;
    }

    // Only re-enter with concrete evidence and remaining budget.
    const failedDetails = report.checks
      .filter((c) => !c.passed)
      .map((c) => `- ${c.name}: ${c.summary}${c.details ? `\n  ${c.details.slice(0, 800)}` : ''}`)
      .join('\n');
    taskState.failedApproaches.push(`验证未通过(第${verificationAttempt}次): ${report.summary}`);
    monitor.resetSequence();
    budgetTracker.recordStep({ allToolsFailed: true, madeProgress: false });

    const limit = budgetTracker.checkBeforeStep();
    if (limit.exhausted) {
      runRecord.budgetExhaustionReason = limit.reason;
      transitionTo('budget_exhausted', limit.message);
      return;
    }
    if (++failedVerifications < maxVerificationAttempts) {
      transitionTo('running', '验证未通过，回灌失败证据继续修复');
      const feedback = `独立验证未通过，不能结束交付：\n${failedDetails}\n\n请根据上述失败证据定位原因并修复，然后再次验证。`;
      llmMessages.push({ role: 'assistant', content: response.content, reasoning: response.reasoning });
      llmMessages.push({ role: 'user', content: `[独立验证反馈]\n${feedback}` });
      params.persistence?.appendTurn({
        id: newId('turn'),
        runId,
        sessionId: params.sessionId,
        stepIndex, stepId: currentStepId, branchId,
        role: 'verification',
        content: feedback,
        createdAt: new Date().toISOString(),
      });
      return;
    }

    transitionTo('failed', report.summary);
  }

  return {
    beforeStep: (stepIndex: number) => decide(stepIndex, 'beforeStep'),
    verify,
    get retry() { return failedVerifications > 0; },
    get lastReport() { return lastVerification; },
  };
}
