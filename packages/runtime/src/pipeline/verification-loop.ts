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


  async function complete(
    stepIndex: number, currentStepId: string, llmMessages: ChatMessage[],
    response: Pick<CompletionResponse, 'content' | 'reasoning'>, answer: string, report?: VerificationReport,
  ) {
    const scope = params.conversationScope;
    const plan = scope?.plan;
    // A tool request, a plan or a write alone cannot establish an observed outcome.
    const completed = journal.invocations.filter(i => i.status === 'done' && i.evidence?.outcome === 'confirmed_success');
    const needsChange = plan?.acceptance === 'outcome' && plan.authority === 'change';
    const change = completed.findLastIndex(i => i.effectClass !== 'read_only' &&
      !['stage_skill', 'update_plan', 'ask_user'].includes(i.toolName));
    const observed = completed.some((i, index) => {
      if (needsChange && (change < 0 || index < change)) return false;
      if (['tool_search', 'load_skill', 'stage_skill', 'update_plan', 'ask_user'].includes(i.toolName)) return false;
      if (i.toolName === 'read_file' && i.argsJson.includes('.o-artifacts/skills/')) return false;
      if (plan?.proof && i.toolName !== plan.proof) return false;
      if (i.toolName === 'browser_control') {
        return ['inspect', 'wait_for_text', 'assert_visible'].includes(JSON.parse(i.argsJson).action);
      }
      if (needsChange && index === change) return false;
      return !!plan?.proof || (i.effectClass === 'read_only' &&
        (plan?.acceptance === 'evidence' || !['glob_files', 'list_files'].includes(i.toolName)));
    });
    const needsEvidence = plan && plan.acceptance !== 'answer' && !scope.promptedForEvidence &&
      !(report?.checks.length && report.checks.every(check => check.passed)) && !observed;
    const hook = await decide(stepIndex, 'beforeRunComplete', report, answer);
    if (!hook && needsEvidence) scope.promptedForEvidence = true;
    const decision = hook ?? (needsEvidence ? { action: 'continue' as const,
      reason: '尚未观察到与目标相关的证据。请在授权范围内查证或验收，如受阻请明确未验证项，不要宣称成功。' } : undefined);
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

  async function verify(
    stepIndex: number, currentStepId: string, llmMessages: ChatMessage[],
    response: Pick<CompletionResponse, 'content' | 'reasoning'>, answer = response.content,
  ) {
    const scope = params.conversationScope;
    if (scope && scope.stage !== 'delivery' && !journal.hasMutations && !mutatedPaths.length &&
        !commandFailures.size && !taskState.deletedFiles?.length && !taskState.unverifiedModifiedFiles?.length &&
        !params.verifiers?.length && !params.additionalChecks?.(mutatedPaths).length) {
      // Steering and completion policies still run. No synthetic verification or workspace evidence.
      return complete(stepIndex, currentStepId, llmMessages, response, answer);
    }
    await scope?.requireDelivery();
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
    const additionalChecks = params.additionalChecks?.(mutatedPaths);
    const report = await runVerificationGate({
      runId,
      sessionId: params.sessionId,
      attempt: verificationAttempt,
      workspaceDir: params.workspaceDir,
      mutatedPaths,
      hasMutations: journal.hasMutations,
      specs: params.verifiers,
      additionalChecks,
      commandFailures: [...commandFailures.values()],
      expectedDigests, deletedFiles: taskState.deletedFiles, onArtifact,
      remote: params.isWorkspaceLocal === false, verifyRemoteFiles: params.verifyRemoteFiles,
      externalWrites: params.isWorkspaceLocal === false ? undefined : new Map(taskState.externalWrites
        ?.filter(w => w.nodeId === params.kernel.runtimeId && w.sessionId === params.sessionId)
        .map(w => [w.target, w])),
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
      return complete(stepIndex, currentStepId, llmMessages, response, answer, report);
    }

    // Only re-enter with concrete evidence and remaining budget.
    const digest = computeDigest([verificationFailureDigest(report), [...expectedDigests].sort(),
      taskState.externalWrites?.map(w => [w.target, w.digest]).sort(), taskState.deletedFiles]);
    const blocked = report.deliveryEvidence?.failedAssertions.filter(a => a.kind !== 'verification');
    const waiting = [...params.verifiers ?? [], ...additionalChecks ?? []].some(spec =>
      spec.pauseOnUnchangedFailure && report.checks.some(check => !check.passed && check.id === spec.id));
    if (params.interactive && params.maxVerificationAttempts === undefined && previousFailure === digest &&
        (blocked?.length || waiting) &&
        !params.steeringQueue?.listPending(params.sessionId).some(m => m.mode === 'steer')) {
      const reason = '交付验收未取得进展，已保留现场。请核对目标文件、权限或内容后继续。' +
        (blocked?.map(a => a.target + ' ' + a.detail).join('\n') || report.summary);
      taskState.nextAction = reason;
      transitionTo('interrupted', reason);
      return;
    }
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
      const feedback = `独立验证未通过，不能结束交付：\n${spill.inlineContent}\n\n请根据上述失败证据定位原因并修复，然后再次验证。最终答复必须独立回答用户原问题，不要只汇报内部命令或验证过程。`;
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
