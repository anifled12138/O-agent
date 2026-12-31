import type { ExecutionEvidence } from '@harness/protocol';
import { fileDependencies } from './history.js';

export type InvalidationCause =
  | { kind: 'step' | 'artifact'; id: string }
  | { kind: 'capability' | 'wiki' | 'immunity' | 'note'; id: string; digest: string };

type ResourceEvidence = Pick<ExecutionEvidence,
  'stepId' | 'consumedArtifactIds' | 'producedArtifactIds' | 'usedCapabilities' | 'consumedKnowledge'>;

/** A plan step may own several calls. Link artifacts in execution order, never by filename alone. */
export function indexResourceDependencies(history: ResourceEvidence[], cause: InvalidationCause) {
  const producers = new Map<string, string>();
  const seeds = new Set<string>();
  const parents = new Map<string, Set<string>>();
  for (const h of history) {
    for (const id of h.consumedArtifactIds) {
      const producer = producers.get(id);
      if (!producer) throw new Error('Missing upstream artifact: ' + id);
      if (producer === h.stepId) continue;
      const deps = parents.get(h.stepId) ?? new Set<string>();
      deps.add(producer);
      parents.set(h.stepId, deps);
    }
    for (const id of h.producedArtifactIds) {
      if (producers.has(id)) throw new Error('Duplicate artifact: ' + id);
      producers.set(id, h.stepId);
    }
    if (cause.kind === 'step' ? cause.id === h.stepId :
        cause.kind === 'artifact' ? h.producedArtifactIds.includes(cause.id) :
        cause.kind === 'capability' ? h.usedCapabilities.some(k => k.id === cause.id && k.digest === cause.digest) :
        h.consumedKnowledge.some(k => k.kind === cause.kind && k.id === cause.id && k.digest === cause.digest)) {
      seeds.add(h.stepId);
    }
  }
  return { seeds, parents };
}

/** Keep dependency paths through retired producers without adding them back to the plan. */
export function currentPlanParents(stepId: string, declared: string[], current: Set<string>, deps: Map<string, Set<string>>) {
  const pending = new Set([...declared, ...(deps.get(stepId) ?? [])]);
  const parents: string[] = [];
  // Set iteration visits newly added ancestors once, even across repeated step IDs.
  for (const parent of pending) {
    if (parent === stepId) continue;
    if (current.has(parent)) parents.push(parent);
    else for (const upstream of deps.get(parent) ?? []) pending.add(upstream);
  }
  return parents;
}

/** One execution per ID, in commit order. Artifacts have immutable, unique IDs. */
export function executionClosure(history: ExecutionEvidence[], cause: InvalidationCause) {
  const deps = fileDependencies(history);
  if (deps.size !== history.length) throw new Error('Duplicate execution ID');
  const { seeds: invalid, parents: artifactParents } = indexResourceDependencies(history, cause);
  const children = new Map<string, Set<string>>();
  for (const h of history) {
    const parents = deps.get(h.stepId)!;
    for (const id of h.dependsOn) parents.add(id);
    for (const id of artifactParents.get(h.stepId) ?? []) parents.add(id);
    for (const parent of parents) {
      if (!deps.has(parent)) throw new Error('Missing dependency: ' + parent);
      const next = children.get(parent) ?? new Set<string>();
      next.add(h.stepId);
      children.set(parent, next);
    }
  }
  if (!invalid.size) throw new Error('No matching execution evidence');
  // Set iteration also visits descendants added during traversal.
  for (const id of invalid) for (const child of children.get(id) ?? []) invalid.add(child);
  const blocked = history.filter(h => invalid.has(h.stepId) && h.outcome !== 'not_started' &&
    h.effectClass !== 'read_only' && h.effectClass !== 'idempotent');
  return { invalidated: [...invalid], needsReconciliation: blocked.map(h => h.stepId) };
}
