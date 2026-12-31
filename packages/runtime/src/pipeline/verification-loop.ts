import { estimateTextTokens, spillToolOutputIfNeeded, toolInlineChars } from '../context-manager.js';
import { computeDigest, newId, type RunArtifactRecord, type ChatMessage, type VerificationReport } from '@harness/protocol';
import type { CompletionResponse } from '@harness/provider';
import { runVerificationGate, type RuntimeVerificationReport } from '../failure-verifier.js';
import type { RunAgentParams, RunContext, ToolJournal } from './types.js';

export function verificationFailureDigest(report: VerificationReport) {
  // Verifier logs get fresh paths on each attempt. Compare their content hashes.
  return computeDigest(report.checks.filter(c => !c.passed).map(c =>
    [c.id, c.summary, c.kind === 'command' ? c.details?.split(' ').at(-1) : c.details]));
}

export async function verificationEvidence(params: RunAgentParams, report: VerificationReport,
  onArtifact: (artifact: RunArtifactRecord) => void) {
  const rawOutput = report.checks.filter(c => !c.passed)
    .map(c => `- ${c.name}: ${c.summary}${c.details ? `\n  ${c.details}` : ''}`).join('\n');
  const spill = await spillToolOutputIfNeeded({
    rawOutput, runId: report.runId, sessionId: report.sessionId, toolCallId: report.id, toolName: 'verification',
    workspaceDir: params.isWorkspaceLocal === false ? undefined : params.workspaceDir,
    maxInlineChars: toolInlineChars(params.modelClient.config.contextWindow,
      rawOutput.length / Math.max(1, estimateTextTokens(rawOutput))),
  });
  if (spill.artifact) onArtifact({ ...spill.artifact, kind: 'verification_log' });
  return spill;
}

export function createVerificationLoop(ctx: RunContext, journal: ToolJournal) {
  const { params, runRecord, branchId, getActiveStepId, budgetTracker, transitionTo, taskState, monitor } = ctx;
  const runId = runRecord.id;
  const { mutatedPaths, executedCommands, expectedDigests, commandFailures } = journal;
  let lastVerification: RuntimeVerificationReport | undefined;
  let verificationAttempt = 0;
  let failedVerifications = 0;
  let previousFailure: string | undefined;
  let previousFeedback: string | undefined;
  const onArtifact = (artifact: RunArtifactRecord) => {
    params.persistence?.saveArtifact(artifact);
    journal.artifacts.push(artifact);
    params.emit?.({ type: 'artifact_created', artifact });
  };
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


  async function verify(
    stepIndex: number, currentStepId: string, llmMessages: ChatMessage[],
    response: Pick<CompletionResponse, 'content' | 'reasoning'>, answer = response.content,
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
      expectedDigests, deletedFiles: taskState.deletedFiles, onArtifact,
      signal: params.signal,
    });
    if (report.status === 'passed' && taskState.unverifiedModifiedFiles) {
      const pending = new Set(report.deliveryEvidence?.unverifiedFiles);
      const verified = new Set(mutatedPaths.filter(path => !pending.has(path)));
      taskState.verifiedModifiedFiles = [...new Set([...taskState.verifiedModifiedFiles ?? [], ...verified])];
      taskState.unverifiedModifiedFiles = taskState.unverifiedModifiedFiles.filter(path => !verified.has(path));
    }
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
      const decision = await decide(stepIndex, 'beforeRunComplete', report, answer);
      if (params.signal?.aborted) {
        transitionTo('cancelled', '用户已停止运行');
        return;
      }
      if (decision?.action === 'reject') {
        transitionTo('failed', decision.reason);
        return;
      }
      // Inputs arriving after this check become continuations at normal run cleanup.
      const steeringPending = params.steeringQueue?.listPending(params.sessionId).some(m => m.mode === 'steer');
      if (steeringPending || decision?.action === 'continue') {
        // Fresh user input takes precedence over plugin continuations.
        if (!steeringPending && decision) {
          budgetTracker.recordStep({ allToolsFailed: false, madeProgress: previousFeedback !== decision.reason });
          previousFeedback = decision.reason;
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
    const digest = verificationFailureDigest(report);
    monitor.resetSequence();
    budgetTracker.recordStep({ allToolsFailed: true, madeProgress: digest !== previousFailure });
    previousFailure = digest;
    failedVerifications++;

    const limit = budgetTracker.checkBeforeStep();
    if (limit.exhausted) {
      runRecord.budgetExhaustionReason = limit.reason;
      transitionTo('budget_exhausted', limit.message);
      return;
    }
    if (params.maxVerificationAttempts === undefined || failedVerifications < params.maxVerificationAttempts) {
      transitionTo('running', '验证未通过，回灌失败证据继续修复');
      const spill = await verificationEvidence(params, report, onArtifact);
      const evidence = spill.artifact?.relPath ?? report.summary;
      if (!taskState.failedApproaches.includes(evidence)) taskState.failedApproaches.push(evidence);
      const feedback = `独立验证未通过，不能结束交付：\n${spill.inlineContent}\n\n请根据上述失败证据定位原因并修复，然后再次验证。`;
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
