import {
  fileDependencies,
  revertSteps,
  type StepEvidence,
  type WorkspaceManifest,
  type WorkspaceCAS,
} from '@harness/dag';
import type { PlanStep } from './store.js';

export async function rewriteWorkspace(params: {
  root: string;
  cas: WorkspaceCAS;
  head: WorkspaceManifest;
  history: StepEvidence[];
  steps: PlanStep[];
  targetStepId: string;
  instruction: string;
  keepTarget?: boolean;
  beforeApply?: (head: WorkspaceManifest, retained: StepEvidence[], steps: PlanStep[], invalid: string[]) => void;
}) {
  const prepared = prepareSurgicalStepRewrite(params);
  for (const id of [...prepared.preservedDoneIds, ...prepared.invalidatedIds]) {
    if (
      params.steps.some((s) => s.id === id && s.status === 'done') &&
      !params.history.some((h) => h.stepId === id)
    )
      throw new Error('Missing step evidence: ' + id);
  }
  const invalidatedIds = prepared.invalidatedIds.filter((id) => !params.keepTarget || id !== params.targetStepId);
  const updatedSteps = !params.keepTarget ? prepared.updatedSteps : params.steps.map(step =>
    invalidatedIds.includes(step.id)
      ? { ...step, status: 'pending' as const, summary: undefined, checkpointId: undefined, updatedAt: new Date().toISOString() }
      : step);
  const head = await revertSteps(
    params.cas, params.root, params.head, params.history, new Set(invalidatedIds),
    (target, retained) => params.beforeApply?.(target, retained, updatedSteps, invalidatedIds),
  );
  return {
    ...prepared, head, invalidatedIds, updatedSteps,
    preservedDoneIds: params.keepTarget ? [...prepared.preservedDoneIds, params.targetStepId] : prepared.preservedDoneIds,
  };
}

export interface StepClosureResult {
  invalidatedIds: string[];
  preservedDoneIds: string[];
}

/**
 * Computes the Minimal Invalidation Closure over PlanStep dependencies.
 * Starting from `targetStepId`, finds every downstream step transitively depending on it
 * via `dependsOn`, while identifying all independent completed steps that remain 100% preserved.
 */
export function computeStepInvalidationClosure(
  steps: PlanStep[],
  targetStepId: string,
  history: StepEvidence[] = [],
): StepClosureResult {
  const fileDeps = fileDependencies(history);
  const dependents = new Map<string, string[]>();
  for (const s of steps) {
    for (const dep of new Set([...(s.dependsOn ?? []), ...(fileDeps.get(s.id) ?? [])])) {
      const list = dependents.get(dep) ?? [];
      list.push(s.id);
      dependents.set(dep, list);
    }
  }

  const visited = new Set<string>();
  const queue: string[] = [targetStepId];
  visited.add(targetStepId);

  while (queue.length > 0) {
    const curr = queue.shift()!;
    for (const next of dependents.get(curr) ?? []) {
      if (!visited.has(next)) {
        visited.add(next);
        queue.push(next);
      }
    }
  }

  const invalidatedIds = Array.from(visited);
  const preservedDoneIds = steps.filter((s) => s.status === 'done' && !visited.has(s.id)).map((s) => s.id);

  return { invalidatedIds, preservedDoneIds };
}

/**
 * Finds the nearest committed upstream checkpoint before `targetStepId` for surgical rollback.
 */
export function findNearestUpstreamCheckpoint(steps: PlanStep[], targetStepId: string): string | null {
  const byId = new Map(steps.map((s) => [s.id, s]));
  const target = byId.get(targetStepId);
  if (!target) return null;

  // Prefer direct upstream dependency with a committed checkpoint
  for (const depId of [...(target.dependsOn ?? [])].reverse()) {
    const dep = byId.get(depId);
    if (dep?.status === 'done' && dep.checkpointId) {
      return dep.checkpointId;
    }
  }

  // Fallback: latest done step occurring earlier in the list that is not invalidated
  const idx = steps.findIndex((s) => s.id === targetStepId);
  for (let i = idx - 1; i >= 0; i--) {
    if (steps[i].status === 'done' && steps[i].checkpointId) {
      return steps[i].checkpointId!;
    }
  }
  return null;
}

/**
 * Applies a surgical rewrite to `targetStepId`:
 * - Bumps target revision and sets it to `in_progress`
 * - Marks only downstream dependent steps as `invalidated`
 * - Preserves all independent completed steps & their checkpoints untouched
 * - Generates a focused continuation prompt instructing the LLM not to redo preserved steps
 */
export function prepareSurgicalStepRewrite(params: {
  steps: PlanStep[];
  targetStepId: string;
  instruction: string;
  history?: StepEvidence[];
}): {
  updatedSteps: PlanStep[];
  invalidatedIds: string[];
  preservedDoneIds: string[];
  upstreamCheckpointId: string | null;
  rewritePrompt: string;
} {
  const { steps, targetStepId, instruction } = params;
  const target = steps.find((s) => s.id === targetStepId);
  if (!target) {
    throw new Error(`步骤 "${targetStepId}" 不存在`);
  }

  const { invalidatedIds, preservedDoneIds } = computeStepInvalidationClosure(
    steps,
    targetStepId,
    params.history,
  );
  const invalidatedSet = new Set(invalidatedIds);
  const upstreamCheckpointId = params.history ? null : findNearestUpstreamCheckpoint(steps, targetStepId);
  const now = new Date().toISOString();

  const updatedSteps: PlanStep[] = steps.map((s) => {
    if (s.id === targetStepId) {
      return {
        ...s,
        goal: instruction.trim() || s.goal || s.title,
        status: 'in_progress',
        revision: (s.revision ?? 1) + 1,
        summary: undefined,
        checkpointId: undefined,
        failureReason: undefined,
        updatedAt: now,
      };
    }
    if (invalidatedSet.has(s.id)) {
      return {
        ...s,
        status: 'invalidated',
        summary: undefined,
        checkpointId: undefined,
        updatedAt: now,
      };
    }
    return s;
  });

  const preservedList = updatedSteps
    .filter((s) => preservedDoneIds.includes(s.id))
    .map((s) => `- [${s.id}] ${s.title}${s.summary ? `（已完成：${s.summary}）` : ''}`)
    .join('\n');

  const downstreamList = updatedSteps
    .filter((s) => s.id !== targetStepId && invalidatedSet.has(s.id))
    .map((s) => `- [${s.id}] ${s.title}`)
    .join('\n');

  const rewritePrompt = [
    `请对任务步骤 [${target.id}]「${target.title}」执行局部重写（第 ${(target.revision ?? 1) + 1} 版）。`,
    `用户修订要求：${instruction.trim() || '请重新审视并修正该步骤的实现'}`,
    preservedList ? `\n以下独立步骤已经验证完成，**请勿重复执行或破坏它们的成果**：\n${preservedList}` : '',
    downstreamList ? `\n完成当前步骤后，请顺次重新执行受影响的下游步骤：\n${downstreamList}` : '',
    '\n执行过程中请使用 update_plan 同步每步状态与完成摘要。',
  ]
    .filter(Boolean)
    .join('\n');

  return {
    updatedSteps,
    invalidatedIds,
    preservedDoneIds,
    upstreamCheckpointId,
    rewritePrompt,
  };
}
