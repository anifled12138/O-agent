import type { ExecutionEvidence } from '@harness/protocol';
import { fileDependencies } from './history.js';

export type InvalidationCause =
  | { kind: 'step' | 'artifact'; id: string }
  | { kind: 'capability' | 'wiki' | 'immunity'; id: string; digest: string };

/** One execution per ID, in commit order. Artifacts have immutable, unique IDs. */
export function executionClosure(history: ExecutionEvidence[], cause: InvalidationCause) {
  const deps = fileDependencies(history);
  if (deps.size !== history.length) throw new Error('Duplicate execution ID');
  const producers = new Map<string, string>();
  const children = new Map<string, Set<string>>();
  const invalid = new Set<string>();
  for (const h of history) {
    const parents = deps.get(h.stepId)!;
    for (const id of h.dependsOn) parents.add(id);
    for (const id of h.consumedArtifactIds) {
      const producer = producers.get(id);
      if (!producer) throw new Error('Missing upstream artifact: ' + id);
      parents.add(producer);
    }
    for (const id of h.producedArtifactIds) {
      if (producers.has(id)) throw new Error('Duplicate artifact: ' + id);
      producers.set(id, h.stepId);
    }
    for (const parent of parents) {
      if (!deps.has(parent)) throw new Error('Missing dependency: ' + parent);
      const next = children.get(parent) ?? new Set<string>();
      next.add(h.stepId);
      children.set(parent, next);
    }
    if (cause.kind === 'step' ? cause.id === h.stepId :
        cause.kind === 'artifact' ? h.producedArtifactIds.includes(cause.id) :
        cause.kind === 'capability' ? h.usedCapabilities.some(k => k.id === cause.id && k.digest === cause.digest) :
        h.consumedKnowledge.some(k => k.kind === cause.kind && k.id === cause.id && k.digest === cause.digest)) {
      invalid.add(h.stepId);
    }
  }
  if (!invalid.size) throw new Error('No matching execution evidence');
  // Set iteration also visits descendants added during traversal.
  for (const id of invalid) for (const child of children.get(id) ?? []) invalid.add(child);
  const blocked = history.filter(h => invalid.has(h.stepId) && h.outcome !== 'not_started' &&
    h.effectClass !== 'read_only' && h.effectClass !== 'idempotent');
  return { invalidated: [...invalid], needsReconciliation: blocked.map(h => h.stepId) };
}
