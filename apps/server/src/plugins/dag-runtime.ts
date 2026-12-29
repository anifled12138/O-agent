import { newId, type EventKind, type RunBudget } from '@harness/protocol';
import { linearRuntimeStrategy, runDagTurn, type DagOutcome, type RunAgentParams } from '@harness/runtime';
import { captureWorkspaceSnapshot } from '@harness/dag';
import type { DagNode, DagTransition } from '../store-dag.js';
import { computeStepInvalidationClosure } from '../step-graph.js';
import type { HarnessStore, PlanStep, StoredCheckpoint } from '../store.js';
import { runContexts } from './meta-tools.js';

const maxParallel = 3;
const maxNodeRetries = 1;
const concise = (text: string) => text.trim().slice(0, 1200);

const satisfied = (step: Pick<DagNode, 'status'>) => step.status === 'done' || step.status === 'skipped';

export function shouldUseDagExecution(planSteps: PlanStep[] | undefined, resuming = false): boolean {
  if (!planSteps?.length || (!resuming && planSteps.filter(s => s.status !== 'done').length < 2)) return false;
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
  if (!resuming && !children.size && roots.filter(s => s.status !== 'done').length < 2) return false;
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

function nodePrompt(step: DagNode, byId: Map<string, DagNode>, goal: string, failure?: string) {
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
  const durable = store.dag.listDagNodes(sessionId);
  const linear = () => linearRuntimeStrategy.run({ ...params, runtimeStrategyId: linearRuntimeStrategy.descriptor.id });
  if (!session || session.workspaceDir !== workspaceDir || session.activeBranchId || (params.branchId && params.branchId !== 'main') ||
      !shouldUseDagExecution(session.planSteps, durable.length > 0)) return linear();

  // The host binds the run before supplying its live compaction callback.
  // Standalone strategy clients have no chat context to mirror.
  const registry = runContexts(kernel);
  const host = params.runId && params.onContextReady && !params.signal?.aborted
    ? registry.require({ runId: params.runId, sessionId, workspaceDir, taskId: sessionId, toolCallId: 'dag',
      nodeId: kernel.runtimeId, runtimeId: kernel.runtimeId, epoch: kernel.currentEpoch }) : undefined;
  if (host?.priorMessagesOverride !== undefined || host?.taskMode === 'new') return linear();
  // A fresh chat after a finished plan still needs an answer to the new message.
  if (host && durable.length && durable.every(satisfied) && host.taskMode !== 'continue' &&
      !params.initialTaskState) return linear();

  let current = session;
  const steps = store.dag.graph(session, durable).nodes;
  const byId = new Map(steps.map(step => [step.id, step]));
  const persist = (step: DagNode, change: DagTransition) => {
    const saved = store.dag.apply(current, step.id, change);
    current = saved.session;
    // Publish only after the complete transaction has been read back.
    for (const node of saved.nodes) Object.assign(byId.get(node.id)!, node);
    if (host) {
      host.session.planSteps = current.planSteps;
      host.emit({ type: 'plan_update', steps: current.planSteps });
    }
  };

  return runDagTurn({ ...params, persistence: params.persistence ?? store.runtime }, async ctx => {
    if (durable.some(step => step.status === 'running')) throw new Error('DAG node still running');
    const counts = new Map<string, number>();
    const retried = new Set<string>();
    const preserved = new Set(steps.filter(satisfied).map(s => s.id));
    const { tracker, signal, runId } = ctx;
    const event = (kind: EventKind, step: DagNode, extra?: Record<string, unknown>) => {
      kernel.events.append({ taskId: sessionId, nodeId: step.id, kind, payload: {
        runId, nodeId: step.id, status: step.status, revision: current.planSteps.find(s => s.id === step.id)?.revision,
        failureReason: step.failureReason, ...extra,
      } });
    };

    const attempt = async (step: DagNode, budget: RunBudget): Promise<Pick<DagOutcome, 'status' | 'reason'>> => {
      if (signal.aborted) return { status: 'cancelled' };
      const retry = counts.has(step.id);
      const failure = step.failureReason;
      const id = newId('node');
      const userPrompt = nodePrompt(step, byId, params.userPrompt, failure);
      const previous = current.planSteps.find(s => s.id === step.id)!;
      const revision = (previous.revision ?? 1) + Number(step.attemptCount > 0 || step.status === 'failed');
      persist(step, { status: 'running', revision });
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
      const artifacts = ctx.artifactPaths(id);
      let checkpoint: StoredCheckpoint | undefined;
      if (status === 'completed' && !signal.aborted && params.isWorkspaceLocal !== false) {
        try {
          const snapshot = await captureWorkspaceSnapshot(workspaceDir);
          if (snapshot.captureStatus !== 'complete') throw new Error('未能完整捕获节点检查点');
          checkpoint = { id: newId('ckpt'), sessionId, workspaceTreeHash: snapshot.workspaceTreeHash,
            snapshot: { ...snapshot.workspaceSnapshot }, createdAt: new Date().toISOString() };
        } catch (error) {
          // A snapshot failure must not automatically replay a successful tool loop.
          persist(step, { status: 'failed', artifacts, failureReason: String(error) });
          event('dag.node_failed', step);
          throw error;
        }
      }
      if (signal.aborted || status === 'cancelled') {
        persist(step, { status: 'pending', artifacts });
        event('dag.node_cancelled', step);
        return { status: 'cancelled' };
      }
      if (status === 'completed') {
        persist(step, { status: 'done', summary, checkpoint, artifacts });
        event('dag.node_completed', step);
        return { status };
      }

      const closure = computeStepInvalidationClosure(current.planSteps, step.id);
      for (const key of closure.preservedDoneIds) preserved.add(key);
      const invalidated = new Set(closure.invalidatedIds.filter(key => !satisfied(byId.get(key)!)));
      for (const key of invalidated) preserved.delete(key);
      persist(step, { status: status === 'interrupted' ? 'interrupted' : 'failed',
        failureReason: reason || status, artifacts, invalidated });
      event('dag.node_failed', step, { invalidatedIds: [...invalidated] });
      return { status, reason: step.failureReason };
    };

    let status: DagOutcome['status'] = 'completed';
    let budgetExhaustionReason: DagOutcome['budgetExhaustionReason'];
    let reason: string | undefined;
    while (!signal.aborted && steps.some(step => !satisfied(step))) {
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
      const ready = steps.filter(step => !satisfied(step) &&
        (step.dependsOn ?? []).every(id => satisfied(byId.get(id)!))).slice(0, width);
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
      finalText: steps.filter(satisfied).map(s =>
        `[${s.id}] ${s.title}${s.status === 'skipped' ? ' (skipped)' : ''}\n${s.summary ?? ''}`.trim()).join('\n\n'),
      telemetry: { executedNodeIds: [...counts.keys()], retriedNodeIds: [...retried],
        preservedUpstreamIds: [...preserved], nodeRunCounts: Object.fromEntries(counts) },
    };
  });
}
