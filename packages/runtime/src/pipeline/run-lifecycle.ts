import { computeDigest, type EventKind, type RunStatus, type VerificationReport } from '@harness/protocol';
import type { RunContext } from './types.js';

export class LeaseLost extends Error {}

export function acquireRunLease({ params, runRecord }: Pick<RunContext, 'params' | 'runRecord'>, stop: AbortController) {
  const { persistence, kernel } = params;
  if (!persistence) return;
  const { id: runId, createdAt: now } = runRecord;
  const expiresAt = () => new Date(Date.now() + 60_000).toISOString();
  if (!persistence.acquireRunLease({
    runId, sessionId: params.sessionId, ownerRuntimeId: kernel.runtimeId, ownerPid: process.pid,
    acquiredAt: now, heartbeatAt: now, expiresAt: expiresAt(),
  })) {
    throw new Error(`无法获取会话 ${params.sessionId} 的执行租约（已有活跃运行实例）`);
  }

  let validUntilMs = Date.now() + 60_000;
  const timer = setInterval(() => {
    try {
      const expiry = expiresAt();
      persistence.heartbeatRunLease(runId, kernel.runtimeId, expiry);
      if (persistence.getActiveLease) {
        const lease = persistence.getActiveLease(params.sessionId);
        if (lease?.runId !== runId || lease.ownerRuntimeId !== kernel.runtimeId || lease.expiresAt !== expiry)
          throw new Error('Lease renewal readback failed');
      }
      validUntilMs = Date.parse(expiry);
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      // Tolerate brief SQLite WAL lock contention as long as our lease still has comfortable margin.
      if (/SQLITE_BUSY|database is locked/i.test(msg) && Date.now() < validUntilMs - 5_000) {
        return;
      }
      clearInterval(timer);
      stop.abort(new LeaseLost('运行租约续期失败：' + String(error), { cause: error }));
    }
  }, 15_000);
  timer.unref();
  return () => {
    clearInterval(timer);
    persistence.releaseRunLease(runId, kernel.runtimeId);
  };
}

export async function startRun(ctx: RunContext, runtimeStrategyId: string) {
  const { params, branchId, runRecord, budgetTracker, transitionTo, getActiveStepId } = ctx;
  const runId = runRecord.id;
  params.kernel.events.append({
    taskId: params.sessionId, kind: 'task.created',
    payload: { runId, branchId, runtimeStrategyId, model: params.modelClient.config.model, budget: budgetTracker.budget },
  });
  const generation = {
    runtimeStrategyId, model: params.modelClient.config.model, provider: params.modelClient.config.id,
    systemPromptDigest: computeDigest(params.systemPrompt), budget: { ...budgetTracker.budget },
    knowledge: structuredClone(params.knowledge ?? []),
    plugins: params.kernel.listPluginStates().filter(p => p.state === 'mounted').map(p => p.id).sort(),
    capabilitiesDigest: computeDigest([...params.kernel.listActiveCapabilities(params.branchId), ...(params.extraTools ?? [])]
      .filter(c => !params.excludeKernelTools?.has(c.name)).map(c => [c.id, c.version, c.digest]).sort()),
  };
  runRecord.generation = { ...generation, id: computeDigest(generation) };
  transitionTo('running');
  await params.hooks?.emit('onRunStart', {
    runId,
    sessionId: params.sessionId,
    workspaceDir: params.workspaceDir,
    stepIndex: 0,
    stepId: getActiveStepId(),
    branchId,
    userPrompt: params.userPrompt,
  });
}

const terminalEvents: Partial<Record<RunStatus, EventKind>> = {
  completed: 'task.completed',
  budget_exhausted: 'task.budget_exhausted',
  cancelled: 'task.cancelled',
  needs_reconciliation: 'task.needs_reconciliation',
  interrupted: 'task.interrupted',
};

export async function finishRun(
  ctx: RunContext, runtimeStrategyId: string, stepIndex: number, toolCalls: number, verification?: VerificationReport,
) {
  const { params, runRecord, budgetTracker, branchId } = ctx;
  const runId = runRecord.id;
  runRecord.usage = { ...budgetTracker.usage };
  runRecord.completedAt = new Date().toISOString();
  runRecord.updatedAt = runRecord.completedAt;
  params.persistence?.saveRun(runRecord);
  if (params.persistence) {
    const saved = params.persistence.getRun(runId);
    if (saved?.status !== runRecord.status || saved.completedAt !== runRecord.completedAt) {
      throw new Error('Final run persistence failed');
    }
  }

  params.kernel.events.append({
    taskId: params.sessionId,
    kind: terminalEvents[runRecord.status] ?? 'task.failed',
    payload: {
      runId, branchId, stepIndex, runtimeStrategyId,
      status: runRecord.status,
      stopReason: runRecord.stopReason,
      budgetExhaustionReason: runRecord.budgetExhaustionReason,
      toolCalls,
      usage: runRecord.usage,
    },
  });

  await params.hooks?.emit('onRunEnd', {
    runId,
    sessionId: params.sessionId,
    workspaceDir: params.workspaceDir,
    stepIndex, branchId,
    status: runRecord.status,
    stopReason: runRecord.stopReason,
    verification,
  });
}
