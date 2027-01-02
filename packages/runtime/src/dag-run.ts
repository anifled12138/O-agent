import { computeDigest, newId, type ModelUsage, type RunRecord, type RunStatus,
  isTerminalRunStatus, type RunBudget, type TerminalRunStatus, type VerificationReport } from '@harness/protocol';
import { applySteering, writeBlock } from './steering-intent.js';
import { createInitialTaskState } from './context-manager.js';
import { runVerificationGate } from './failure-verifier.js';
import { consumeSteering, publishSteering, steeringContent } from './pipeline/prompt-assembler.js';
import { acquireRunLease } from './pipeline/run-lifecycle.js';
import { verificationEvidence, verificationFailureDigest } from './pipeline/verification-loop.js';
import type { RuntimeHookRegistry } from './hooks.js';
import type { RuntimePersistencePort } from './ports.js';
import { linearRuntimeStrategy, type RunAgentParams, type RunAgentResult } from './runner.js';
import { BudgetTracker, RunStateMachine } from './state-machine.js';

const now = () => new Date().toISOString();

// Only the parent owns and renews the session lease. Each node keeps its own
// turns private and journals tool intents under the parent before dispatch.
function nodePersistence(parent: RuntimePersistencePort, runId: string, nodeId: string, paths: Set<string>) {
  let record: RunRecord | undefined;
  const turns: ReturnType<RuntimePersistencePort['listTurnsByRun']> = [];
  const local: RuntimePersistencePort = {
    acquireRunLease(lease) {
      const owner = parent.getRun(runId);
      return lease.runId === nodeId && owner?.status === 'running' && owner.sessionId === lease.sessionId
        && owner.ownerRuntimeId === lease.ownerRuntimeId && owner.ownerPid === lease.ownerPid;
    },
    heartbeatRunLease() {}, releaseRunLease() {},
    saveRun: r => { record = r; },
    getRun: id => record?.id === id ? record : undefined,
    listRunsBySession: () => record ? [record] : [],
    appendTurn: turn => turns.push(turn),
    listTurnsBySession: () => turns, listTurnsByRun: () => turns,
    saveToolInvocation: inv => parent.saveToolInvocation({ ...inv, runId, turnId: undefined }),
    listToolInvocationsByRun: () => parent.listToolInvocationsByRun(runId),
    confirmedEffect: parent.confirmedEffect?.bind(parent),
    findArtifactId: parent.findArtifactId?.bind(parent),
    saveArtifact(artifact) {
      parent.saveArtifact({ ...artifact, runId });
      paths.add(artifact.relPath);
    },
    listArtifactsBySession: id => parent.listArtifactsBySession(id),
    saveVerification: report => parent.saveVerification({ ...report, runId }),
    listVerificationsByRun: () => parent.listVerificationsByRun(runId),
  };
  return local;
}

// Scope only the loop's event sink. Leases, capabilities and services belong to
// the host kernel. A child finishing must never publish task.completed.
function nodeKernel({ kernel }: RunAgentParams, parentRunId: string, nodeId: string) {
  const append: typeof kernel.events.append = event => kernel.events.append({
    ...event, nodeId,
    kind: event.kind.startsWith('task.') ? 'dag.node.state' : event.kind,
    payload: { ...event.payload, parentRunId, nodeId, event: event.kind },
  });
  const events = Object.assign(Object.create(kernel.events), { append });
  return Object.assign(Object.create(kernel), { events, acquireLease: kernel.acquireLease.bind(kernel) }) as typeof kernel;
}

function nodeHooks(hooks?: RuntimeHookRegistry): RuntimeHookRegistry | undefined {
  if (!hooks) return;
  const emit: RuntimeHookRegistry['emit'] = async (stage, ctx) => {
    if (stage !== 'onRunStart' && stage !== 'onRunEnd') await hooks.emit(stage, ctx);
  };
  const decide: RuntimeHookRegistry['decide'] = (stage, ctx) =>
    stage === 'beforeRunComplete' ? Promise.resolve(undefined) : hooks.decide(stage, ctx);
  return Object.assign(Object.create(hooks), { emit, decide });
}

export interface DagOutcome {
  status: TerminalRunStatus;
  budgetExhaustionReason?: RunRecord['budgetExhaustionReason'];
  reason?: string;
  finalText: string;
  completedSteps: string[];
  telemetry: Record<string, unknown>;
}

export interface DagExecution {
  runId: string;
  tracker: BudgetTracker;
  signal: AbortSignal;
  /** Includes artifacts durably written before a provider failure. */
  artifactPaths(nodeRunId: string): string[];
  runNode(id: string, stepId: string, prompt: string, budget: RunBudget): Promise<RunAgentResult>;
}

/** One admission, lease, user turn, verification gate and answer for the entire plan. */
export async function runDagTurn(
  params: RunAgentParams & { persistence: RuntimePersistencePort },
  execute: (ctx: DagExecution) => Promise<DagOutcome>,
): Promise<RunAgentResult> {
  const { kernel, persistence, sessionId, workspaceDir, modelClient, hooks, emit } = params;
  const runId = params.runId ?? newId('run');
  const branchId = params.branchId ?? 'main';
  const base = { runId, sessionId, workspaceDir, branchId, stepIndex: 0 };
  const tracker = new BudgetTracker(params.budget, undefined, params.interactive);
  const { budget, usage } = tracker;
  if (modelClient.config.taskTokens)
    budget.maxTotalTokens = Math.min(budget.maxTotalTokens ?? Infinity, modelClient.config.taskTokens);
  const generation = {
    runtimeStrategyId: 'react-dag', model: modelClient.config.model, provider: modelClient.config.id,
    systemPromptDigest: computeDigest(params.systemPrompt), budget, knowledge: params.knowledge ?? [],
    plugins: kernel.listPluginStates().filter(p => p.state === 'mounted').map(p => p.id).sort(),
    capabilitiesDigest: computeDigest([...kernel.listActiveCapabilities(params.branchId), ...(params.extraTools ?? [])]
      .filter(c => !params.excludeKernelTools?.has(c.name)).map(c => [c.id, c.version, c.digest]).sort()),
  };
  const createdAt = now();
  const owner = { ownerRuntimeId: kernel.runtimeId, ownerPid: process.pid };
  const taskState = createInitialTaskState(params.userPrompt, structuredClone(params.initialTaskState));
  const sm = new RunStateMachine();
  const run: RunRecord = {
    id: runId, sessionId, parentRunId: params.parentRunId ?? null, workspaceDir, ...owner,
    generation: { ...generation, id: computeDigest(generation) }, budget, usage,
    userPrompt: params.userPrompt, taskState, status: sm.current, createdAt, updatedAt: createdAt,
  };
  const record = (status: RunStatus, reason?: string) => {
    const from = sm.current;
    // Publish terminal events only after durable readback, even if a final save fails.
    run.status = status;
    run.updatedAt = now();
    if (isTerminalRunStatus(status)) {
      run.completedAt = run.updatedAt;
      run.stopReason = reason;
    }
    persistence.saveRun(run);
    if (persistence.getRun(runId)?.status !== status) throw new Error('DAG run readback failed');
    sm.transition(status, reason);
    kernel.events.append({ taskId: sessionId, kind: 'run.status_changed', payload: { runId, branchId, from, to: status } });
    emit?.({ type: 'run_status', runId, status, reason });
  };
  const stop = new AbortController();
  const signal = params.signal ? AbortSignal.any([params.signal, stop.signal]) : stop.signal;
  const release = acquireRunLease({ params, runRecord: run }, stop);
  let verification: VerificationReport | undefined;
  let nodeBudgetReason: RunRecord['budgetExhaustionReason'];
  let telemetry: DagOutcome['telemetry'] = {};
  let finalText = '';
  const invocations = new Map<string, RunAgentResult['invocations'][number]>();
  const artifacts = new Map<string, RunAgentResult['artifacts'][number]>();
  const onArtifact = (artifact: RunAgentResult['artifacts'][number]) => {
    persistence.saveArtifact(artifact);
    artifacts.set(artifact.id, artifact);
    emit?.({ type: 'artifact_created', artifact });
  };
  const excluded = new Set([...(params.excludeKernelTools ?? []), 'update_plan']);
  // The linear loop allows calls to unadvertised tools. Protect plan ownership
  // at dispatch too, and serialize side effects across concurrent model loops.
  let writes = Promise.resolve();
  const toolExecutor: NonNullable<RunAgentParams['toolExecutor']> = async (call, ctx) => {
    if (call.name === 'update_plan' || call.name === 'session.update_plan' || ctx.contract?.name === 'update_plan')
      throw new Error('The DAG scheduler owns plan updates');
    const invoke = () => {
      signal.throwIfAborted();
      const blocked = writeBlock(params, taskState, call.name, ctx.contract?.effectClass);
      if (blocked) throw blocked;
      return params.toolExecutor ? params.toolExecutor(call, ctx) : ctx.invokeKernel(call.name, call.arguments);
    };
    if (ctx.contract?.effectClass === 'read_only') return invoke();
    const previous = writes;
    let release!: () => void;
    writes = new Promise<void>(resolve => { release = resolve; });
    await previous;
    try { return await invoke(); } finally { release(); }
  };
  // Parent owns the inbox. A node sees all guidance committed before its launch.
  const guidance: string[] = [];
  const nodeArtifacts = new Map<string, Set<string>>();
  const collectSteering = (stepId: string) => {
    const items = consumeSteering(params, runId, branchId, usage.steps, () => stepId);
    if (items.length) {
      publishSteering(params, runId, items);
      for (const item of items) {
        const tools = [...invocations.values()].filter(i => i.status === 'done').map(i => i.toolName);
        if (applySteering(params, runId, usage.steps, taskState, item, tools)) guidance.push(steeringContent(item));
      }
      taskState.updatedAt = now();
    }
  };
  const runNode: DagExecution['runNode'] = async (id, stepId, userPrompt, budget) => {
    signal.throwIfAborted();
    collectSteering(stepId);
    const paths = new Set<string>();
    nodeArtifacts.set(id, paths);
    const local = nodePersistence(persistence, runId, id, paths);
    // A rejected request still consumes a request slot. A late provider reply
    // after cancellation must never enter the tool dispatch phase.
    let requests = 0;
    const request = async <T>(send: () => Promise<T>) => {
      signal.throwIfAborted();
      requests++;
      let abort!: () => void;
      const cancelled = new Promise<never>((_, reject) => {
        abort = () => reject(signal.reason);
        signal.addEventListener('abort', abort, { once: true });
      });
      try { return await Promise.race([send(), cancelled]); }
      finally { signal.removeEventListener('abort', abort); }
    };
    let result: RunAgentResult | undefined;
    try {
      result = await linearRuntimeStrategy.run({
        ...params, runId: id, parentRunId: runId, runtimeStrategyId: linearRuntimeStrategy.descriptor.id,
        modelClient: {
          config: modelClient.config,
          complete: input => request(() => modelClient.complete(input)),
          streamComplete: modelClient.streamComplete
            ? (input, callbacks) => request(() => modelClient.streamComplete!(input, callbacks)) : undefined,
        },
        kernel: nodeKernel(params, runId, stepId), persistence: local, hooks: nodeHooks(hooks),
        signal, budget, toolExecutor, resolveStepId: () => stepId, excludeKernelTools: excluded,
        priorMessages: guidance.map(content => ({ role: 'user', content })),
        initialTaskState: { ...createInitialTaskState(userPrompt), constraints: taskState.constraints,
          artifacts: taskState.artifacts, deletedFiles: taskState.deletedFiles ??= [],
          forbidWriteConstraint: taskState.forbidWriteConstraint },
        userPrompt, userMessage: undefined, userMessageId: undefined, initialGuidance: undefined,
        onContextReady: undefined, inboxIds: undefined, steeringQueue: undefined,
        verifiers: undefined, additionalChecks: undefined,
        emit(event) {
          if (event.type === 'tool_start' || event.type === 'tool_result') {
            const invocation = { ...event.invocation, runId, turnId: undefined };
            invocations.set(invocation.id, invocation);
            emit?.({ ...event, invocation });
            if (event.type === 'tool_result') collectSteering(stepId);
          } else if (event.type === 'artifact_created') {
            const artifact = { ...event.artifact, runId };
            artifacts.set(artifact.id, artifact);
            emit?.({ ...event, artifact });
          } else if (event.type === 'tool_output_delta') emit?.(event);
        },
      });
      const last = local.listTurnsByRun(id).at(-1);
      if (result.run.status === 'completed' && last?.role === 'assistant' && !last.content.trim())
        throw new Error('Missing node summary');
      return result;
    } finally {
      // Even a thrown provider error can follow successful tools and billable requests.
      const node = result?.run ?? local.getRun(id);
      if (node) {
        const tokens = result?.usage ?? node.usage;
        for (const key of ['promptTokens', 'completionTokens', 'cachedPromptTokens', 'totalTokens'] as const)
          usage[key] += tokens[key];
        usage.steps += node.usage.steps;
        usage.modelRequests += Math.max(requests, node.usage.modelRequests);
        if (tokens.estimated) usage.estimated = true;
        if (node.status === 'budget_exhausted') nodeBudgetReason = node.budgetExhaustionReason;
        for (const path of node.taskState?.artifacts ?? []) if (!taskState.artifacts.includes(path)) taskState.artifacts.push(path);
      }
      collectSteering(stepId);
      if (result) {
        for (const inv of result.invocations) invocations.set(inv.id, { ...inv, runId, turnId: undefined });
        for (const artifact of result.artifacts) artifacts.set(artifact.id, { ...artifact, runId });
      }
    }
  };
  try {
    kernel.events.append({ taskId: sessionId, kind: 'task.created',
      payload: { runId, branchId, runtimeStrategyId: generation.runtimeStrategyId, budget } });
    record('running');
    await hooks?.emit('onRunStart', { ...base, userPrompt: params.userPrompt });
    const appendUser = () => persistence.appendTurn({
      ...base, id: params.userMessageId ?? newId('turn'), role: params.initialGuidance ? 'guidance' : 'user',
      content: params.initialGuidance ?? params.userPrompt, createdAt,
    });
    if (params.inboxIds?.length) {
      if (!params.steeringQueue) throw new Error('Missing inbox persistence');
      params.steeringQueue.accept(sessionId, params.inboxIds, () => { params.persistInboxMessage?.(); appendUser(); });
      params.onInboxAccepted?.();
    } else appendUser();

    const outcome = await execute({ runId, tracker, signal, runNode,
      artifactPaths: id => [...(nodeArtifacts.get(id) ?? [])] });
    telemetry = outcome.telemetry;
    finalText = outcome.finalText;
    let { status, reason } = outcome;
    let budgetReason = outcome.budgetExhaustionReason ?? nodeBudgetReason;
    let attempt = 0;
    let lastFeedback: string | undefined;
    taskState.completedSteps = outcome.completedSteps;
    while (status === 'completed' && !signal.aborted) {
      record('verifying');
      const mutatedPaths = taskState.artifacts.filter(path => !params.initialTaskState?.artifacts.includes(path));
      await hooks?.emit('beforeVerification', { ...base, mutatedPaths, executedCommands: [] });
      verification = await runVerificationGate({
        ...base, attempt: ++attempt, signal, mutatedPaths,
        onArtifact,
        hasMutations: mutatedPaths.length > 0, deletedFiles: taskState.deletedFiles,
        specs: params.verifiers, additionalChecks: params.additionalChecks?.(mutatedPaths),
      });
      persistence.saveVerification(verification);
      emit?.({ type: 'verification_completed', report: verification });
      await hooks?.emit('afterVerification', { ...base, verification });
      const decision = await hooks?.decide('beforeRunComplete', { ...base, verification, answer: finalText, usage });
      const failed = verification.status === 'failed';
      const canRepair = params.interactive && (params.maxVerificationAttempts === undefined ||
        attempt < params.maxVerificationAttempts);
      if (decision?.action === 'reject' || (failed && !canRepair)) {
        status = 'failed';
        reason = decision?.action === 'reject' ? decision.reason : verification.summary;
        break;
      }
      if ((!failed && decision?.action !== 'continue') || signal.aborted) break;
      const digest = failed ? verificationFailureDigest(verification) : computeDigest(decision!.reason);
      // Re-enter only the unfinished review, never replay a successful DAG node's effects.
      tracker.recordStep({ allToolsFailed: failed, madeProgress: lastFeedback !== digest });
      lastFeedback = digest;
      const limit = tracker.checkBeforeStep();
      if (limit.exhausted) {
        status = 'budget_exhausted';
        reason = limit.message;
        budgetReason = limit.reason;
        break;
      }
      const feedback = failed ? (await verificationEvidence(params, verification, onArtifact)).inlineContent
        : decision!.reason;
      record('running', feedback);
      const prompt = [params.userPrompt, finalText, '[运行时验收反馈] ' + feedback].join('\n\n');
      const review = await runNode(newId('node'), newId('review'), prompt, {
        ...budget,
        maxSteps: budget.maxSteps && budget.maxSteps - usage.steps,
        maxModelRequests: budget.maxModelRequests && budget.maxModelRequests - usage.modelRequests,
        maxTotalTokens: budget.maxTotalTokens && budget.maxTotalTokens - usage.totalTokens,
        maxWallClockMs: budget.maxWallClockMs && budget.maxWallClockMs - usage.elapsedMs,
      });
      if (!isTerminalRunStatus(review.run.status)) throw new Error('DAG review did not finish');
      status = review.run.status;
      reason = review.run.stopReason;
      finalText = review.finalText;
      budgetReason = review.run.budgetExhaustionReason;
    }
    if (stop.signal.aborted) throw stop.signal.reason;
    if (signal.aborted) { status = 'cancelled'; reason = 'Cancelled'; }
    if (status !== 'completed') finalText += '\n\n' + status + ': ' + (reason ?? '');
    tracker.refreshElapsed();
    const tokens: ModelUsage = { ...(usage.estimated && { estimated: true }), promptTokens: usage.promptTokens, completionTokens: usage.completionTokens,
      cachedPromptTokens: usage.cachedPromptTokens, totalTokens: usage.totalTokens };
    const answer = { ...base, id: newId('turn'), role: 'assistant' as const, stepIndex: usage.steps + 1,
      content: finalText, usage: tokens, createdAt: now() };
    persistence.appendTurn(answer);
    if (!persistence.listTurnsByRun(runId).some(t => t.id === answer.id && t.content === finalText))
      throw new Error('DAG answer readback failed');
    if (status === 'budget_exhausted') run.budgetExhaustionReason = budgetReason;
    record(status, reason);
    emit?.({ type: 'text_delta', delta: finalText });
    return { run, finalText, usage: tokens, invocations: [...invocations.values()], artifacts: [...artifacts.values()], verification };
  } catch (error) {
    if (!sm.isTerminal) {
      delete run.budgetExhaustionReason;
      finalText = String(error);
      record(stop.signal.aborted ? 'interrupted' : signal.aborted ? 'cancelled' : 'failed', finalText);
    }
    throw error;
  } finally {
    const status = run.status as TerminalRunStatus;
    try {
      kernel.events.append({ taskId: sessionId,
        kind: status === 'completed' ? 'dag.completed' : status === 'cancelled' ? 'dag.cancelled' : 'dag.failed',
        payload: { ...telemetry, runId, status, stopReason: run.stopReason } });
      kernel.events.append({ taskId: sessionId, kind: `task.${status}`,
        payload: { runId, branchId, runtimeStrategyId: generation.runtimeStrategyId, status, stopReason: run.stopReason, usage } });
      emit?.({ type: 'run_finished', run, finalText, verification });
    } finally {
      release?.();
      await hooks?.emit('onRunEnd', { ...base, status, stopReason: run.stopReason, verification });
    }
  }
}
