import { newId, type EventKind, type RunBudget } from '@harness/protocol';
import { linearRuntimeStrategy, runDagTurn, type DagOutcome, type RunAgentParams } from '@harness/runtime';
import { computeStepInvalidationClosure } from '../step-graph.js';
import type { HarnessStore, PlanStep } from '../store.js';
import { runContexts } from './meta-tools.js';

const maxParallel = 3;
const maxNodeRetries = 1;
const concise = (text: string) => text.trim().slice(0, 1200);

export function shouldUseDagExecution(planSteps: PlanStep[] | undefined): boolean {
  if (!planSteps || planSteps.filter(s => s.status !== 'done').length < 2) return false;
  const degrees = new Map(planSteps.map(s => [s.id, s.dependsOn?.length ?? 0]));
  if (degrees.size !== planSteps.length || degrees.has('')) return false;
  const children = new Map<string, string[]>();
  for (const step of planSteps) {
    for (const dep of step.dependsOn ?? []) {
      if (!degrees.has(dep)) return false;
      const list = children.get(dep) ?? [];
      list.push(step.id);
      children.set(dep, list);
    }
  }
  const roots = planSteps.filter(s => !degrees.get(s.id));
  if (!children.size && roots.filter(s => s.status !== 'done').length < 2) return false;
  const queue = roots.map(s => s.id);
  for (const id of queue) {
    for (const child of children.get(id) ?? []) {
      const remaining = degrees.get(child)! - 1;
      degrees.set(child, remaining);
      if (!remaining) queue.push(child);
    }
  }
  return queue.length === planSteps.length;
}

function nodePrompt(step: PlanStep, byId: Map<string, PlanStep>, goal: string, failure?: string) {
  return [
    `[${step.id}] ${step.title}`, step.goal,
    ...(step.dependsOn ?? []).map(id => {
      const parent = byId.get(id)!;
      return `[${id}] ${concise(parent.summary || parent.title)}`;
    }),
    'Original goal: ' + goal,
    failure && 'Previous attempt failed: ' + concise(failure),
  ].filter(Boolean).join('\n');
}

export async function runSmartDag(params: RunAgentParams, store: HarnessStore) {
  const { sessionId, kernel, workspaceDir } = params;
  const session = store.getSession(sessionId);
  const linear = () => linearRuntimeStrategy.run({ ...params, runtimeStrategyId: linearRuntimeStrategy.descriptor.id });
  if (!session || session.workspaceDir !== workspaceDir || session.activeBranchId || (params.branchId && params.branchId !== 'main') ||
      !shouldUseDagExecution(session.planSteps)) return linear();

  // The host binds the run before supplying its live compaction callback.
  // Standalone strategy clients have no chat context to mirror.
  const registry = runContexts(kernel);
  const host = params.runId && params.onContextReady && !params.signal?.aborted
    ? registry.require({ runId: params.runId, sessionId, workspaceDir, taskId: sessionId, toolCallId: 'dag',
      nodeId: kernel.runtimeId, runtimeId: kernel.runtimeId, epoch: kernel.currentEpoch }) : undefined;
  if (host?.priorMessagesOverride !== undefined) return linear();

  const steps = session.planSteps;
  const byId = new Map(steps.map(step => [step.id, step]));
  // Stage each transition privately so a concurrent sibling cannot re-save a
  // transition whose transaction rolled back.
  const persist = (step: PlanStep, patch: Partial<PlanStep>, invalidated?: Set<string>) => {
    const updatedAt = new Date().toISOString();
    const next = steps.map(s => {
      if (s === step) return { ...step, ...patch, updatedAt };
      if (!invalidated?.has(s.id)) return s;
      return { ...s, status: 'invalidated' as const, summary: undefined, checkpointId: undefined,
        failureReason: undefined, updatedAt };
    });
    const saved = store.withSessionWrite(() => {
      const current = store.getSession(sessionId);
      if (!current || JSON.stringify(current.planSteps) !== JSON.stringify(steps))
        throw new Error('DAG plan changed during execution');
      store.saveSession({ ...current, planSteps: next, updatedAt });
      const verified = store.getSession(sessionId);
      if (!verified || JSON.stringify(verified.planSteps) !== JSON.stringify(next))
        throw new Error('DAG plan readback failed');
      return verified;
    });
    next.forEach((s, i) => { if (s !== steps[i]) Object.assign(steps[i], s); });
    if (host) {
      host.session.planSteps = saved.planSteps;
      host.emit({ type: 'plan_update', steps: saved.planSteps });
    }
  };

  return runDagTurn({ ...params, persistence: params.persistence ?? store.runtime }, async ctx => {
    const counts = new Map<string, number>();
    const retried = new Set<string>();
    const preserved = new Set(steps.filter(s => s.status === 'done').map(s => s.id));
    const { tracker, signal, runId } = ctx;
    const event = (kind: EventKind, step: PlanStep, extra?: Record<string, unknown>) => {
      kernel.events.append({ taskId: sessionId, nodeId: step.id, kind, payload: {
        runId, nodeId: step.id, status: step.status, revision: step.revision,
        failureReason: step.failureReason, ...extra,
      } });
    };

    const attempt = async (step: PlanStep, budget: RunBudget): Promise<Pick<DagOutcome, 'status' | 'reason'>> => {
      if (signal.aborted) return { status: 'cancelled' };
      const retry = counts.has(step.id);
      const failure = step.failureReason;
      const id = newId('node');
      const userPrompt = nodePrompt(step, byId, params.userPrompt, failure);
      const revision = (step.revision ?? 1) + Number(retry || step.status === 'failed');
      persist(step, { status: 'in_progress', revision, summary: undefined, checkpointId: undefined });
      if (retry) {
        retried.add(step.id);
        event('dag.node_retried', step);
      }
      let status: DagOutcome['status'] = 'cancelled';
      let reason: string | undefined;
      let summary: string | undefined;
      if (!signal.aborted) {
        counts.set(step.id, (counts.get(step.id) ?? 0) + 1);
        event('dag.node_started', step, { nodeRunId: id });
        const unbind = host && registry.bind(id, { ...host, signal, userContent: userPrompt, priorMessages: [] });
        try {
          const result = await ctx.runNode(id, step.id, userPrompt, budget);
          switch (result.run.status) {
            case 'completed':
              status = 'completed';
              summary = concise(result.finalText);
              break;
            case 'budget_exhausted': case 'needs_reconciliation': case 'interrupted': case 'cancelled':
              status = result.run.status;
              break;
            default: status = 'failed';
          }
          reason = result.run.stopReason ?? result.finalText;
        } catch (error) {
          status = 'failed';
          reason = error instanceof Error ? error.message : String(error);
        } finally { unbind?.(); }
      }
      if (signal.aborted || status === 'cancelled') {
        persist(step, { status: 'pending' });
        event('dag.node_cancelled', step);
        return { status: 'cancelled' };
      }
      if (status === 'completed') {
        persist(step, { status: 'done', summary, failureReason: undefined });
        event('dag.node_completed', step);
        return { status };
      }

      const closure = computeStepInvalidationClosure(steps, step.id);
      for (const key of closure.preservedDoneIds) preserved.add(key);
      for (const key of closure.invalidatedIds) preserved.delete(key);
      persist(step, { status: 'failed', failureReason: reason || status }, new Set(closure.invalidatedIds));
      event('dag.node_failed', step, { invalidatedIds: closure.invalidatedIds });
      return { status, reason: step.failureReason };
    };

    let status: DagOutcome['status'] = 'completed';
    let budgetExhaustionReason: DagOutcome['budgetExhaustionReason'];
    let reason: string | undefined;
    while (!signal.aborted && steps.some(step => step.status !== 'done')) {
      const limit = tracker.checkBeforeStep();
      if (limit.exhausted) {
        status = 'budget_exhausted';
        budgetExhaustionReason = limit.reason;
        reason = limit.message;
        break;
      }
      const { budget, usage } = tracker;
      const remaining = {
        maxSteps: budget.maxSteps && budget.maxSteps - usage.steps,
        maxModelRequests: budget.maxModelRequests && budget.maxModelRequests - usage.modelRequests,
        maxTotalTokens: budget.maxTotalTokens && budget.maxTotalTokens - usage.totalTokens,
      };
      const width = Math.min(maxParallel, remaining.maxSteps ?? Infinity, remaining.maxModelRequests ?? Infinity,
        remaining.maxTotalTokens ?? Infinity);
      const ready = steps.filter(step => step.status !== 'done' &&
        (step.dependsOn ?? []).every(id => byId.get(id)?.status === 'done')).slice(0, width);
      if (!ready.length) throw new Error('DAG has no ready nodes');
      const share: RunBudget = { ...budget, maxWallClockMs: budget.maxWallClockMs && budget.maxWallClockMs - usage.elapsedMs };
      for (const key of ['maxSteps', 'maxModelRequests', 'maxTotalTokens'] as const) {
        const value = remaining[key];
        if (value !== undefined) share[key] = Math.max(1, Math.floor(value / ready.length));
      }
      const results = await Promise.allSettled(ready.map(step => attempt(step, share)));
      const failedWrite = results.find(r => r.status === 'rejected');
      if (failedWrite) throw failedWrite.reason;
      for (const [index, result] of results.entries()) {
        if (result.status !== 'fulfilled') continue;
        const outcome = result.value;
        if (outcome.status === 'completed') continue;
        if (outcome.status === 'failed' && counts.get(ready[index].id)! <= maxNodeRetries) continue;
        status = outcome.status;
        reason = outcome.reason;
        break;
      }
      if (status !== 'completed') break;
    }
    if (signal.aborted) status = 'cancelled';
    const done = steps.filter(s => s.status === 'done');
    return {
      status, reason, budgetExhaustionReason, completedSteps: done.map(s => s.id),
      finalText: done.map(s => `[${s.id}] ${s.title}\n${s.summary ?? ''}`.trim()).join('\n\n'),
      telemetry: { executedNodeIds: [...counts.keys()], retriedNodeIds: [...retried],
        preservedUpstreamIds: [...preserved], nodeRunCounts: Object.fromEntries(counts) },
    };
  });
}
