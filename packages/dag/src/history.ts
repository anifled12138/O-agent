import type { DAGGraph } from '@harness/protocol';

export function graphWorkspace(graph: DAGGraph) {
  const g = graph as DAGGraph & { workspace?: { head?: WorkspaceManifest; history: StepEvidence[] } };
  return (g.workspace ??= { history: [] } as { head?: WorkspaceManifest; history: StepEvidence[] });
}
import { type WorkspaceManifest, WorkspaceCAS, manifestHash } from './cas.js';
export interface StepEvidence {
  stepId: string;
  readCompleteness?: import('@harness/protocol').ReadCompleteness;
  reads: string[];
  writes: string[];
  effects: { path: string; before?: string; after?: string }[];
  evidence: { before: string; after: string };
}

export function recordStep(
  stepId: string,
  before: WorkspaceManifest,
  after: WorkspaceManifest,
  reads: Iterable<string>,
): StepEvidence {
  for (const m of [before, after]) {
    if (m.captureStatus !== 'complete' || manifestHash(m.files) !== m.workspaceTreeHash)
      throw new Error('Incomplete step evidence');
  }
  const writes = [...new Set([...Object.keys(before.files), ...Object.keys(after.files)])].filter(
    (p) => before.files[p] !== after.files[p],
  );
  return {
    stepId,
    reads: [...new Set(reads)],
    writes,
    effects: writes.map((path) => ({ path, before: before.files[path], after: after.files[path] })),
    evidence: { before: before.workspaceTreeHash, after: after.workspaceTreeHash },
  };
}

// History is ordered by commit, independently of UI plan order.
export function fileDependencies(history: Pick<StepEvidence, 'stepId' | 'reads' | 'writes' | 'readCompleteness'>[]) {
  const writers = new Map<string, string>();
  const deps = new Map<string, Set<string>>();
  for (const h of history) {
    const ids = deps.get(h.stepId) ?? new Set<string>();
    // Unobserved command reads can depend on any last writer, including deletions.
    if (h.readCompleteness && h.readCompleteness !== 'exact') {
      for (const writer of writers.values()) if (writer !== h.stepId) ids.add(writer);
    }
    for (const p of [...h.reads, ...h.writes]) {
      const writer = writers.get(p);
      if (writer && writer !== h.stepId) ids.add(writer);
    }
    deps.set(h.stepId, ids);
    for (const p of h.writes) writers.set(p, h.stepId);
  }
  return deps;
}

export async function revertSteps(
  cas: WorkspaceCAS,
  root: string,
  head: WorkspaceManifest,
  history: StepEvidence[],
  invalid: Set<string>,
  beforeApply?: (target: WorkspaceManifest, retained: StepEvidence[]) => void,
) {
  const files = Object.assign(Object.create(null), head.files);
  const original = Object.assign(Object.create(null), head.files);
  let cursor = head.workspaceTreeHash;
  for (const h of [...history].reverse()) {
    if (cursor !== h.evidence.after) throw new Error('Discontinuous history');
    for (const e of h.effects) {
      if (original[e.path] !== e.after) throw new Error('Inconsistent effect: ' + e.path);
      if (e.before) original[e.path] = e.before;
      else delete original[e.path];
      if (!invalid.has(h.stepId)) continue;
      if (files[e.path] !== e.after) throw new Error('Dependent write: ' + e.path);
      if (e.before) files[e.path] = e.before;
      else delete files[e.path];
    }
    cursor = manifestHash(original);
    if (cursor !== h.evidence.before) throw new Error('Invalid step digest');
  }
  const target = { ...head, files, workspaceTreeHash: manifestHash(files) };
  // Rebase retained evidence for subsequent independent rewrites.
  const retained: StepEvidence[] = [];
  for (const h of history) {
    if (invalid.has(h.stepId)) continue;
    const before = manifestHash(original);
    for (const e of h.effects) {
      if (original[e.path] !== e.before) throw new Error('Incomplete invalidation closure');
      if (e.after) original[e.path] = e.after;
      else delete original[e.path];
    }
    retained.push({ ...h, evidence: { before, after: manifestHash(original) } });
  }
  if (manifestHash(original) !== target.workspaceTreeHash) throw new Error('Retained branch mismatch');
  beforeApply?.(target, retained);
  await cas.apply(root, head, target);
  history.splice(0, history.length, ...retained);
  return target;
}
