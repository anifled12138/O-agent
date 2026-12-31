import { currentPlanParents, fileDependencies, indexResourceDependencies, type InvalidationCause } from '@harness/dag';
import type { ToolInvocationRecord } from '@harness/protocol';
import type { ChatSession, HarnessStore } from './store.js';
import { computeStepInvalidationClosure } from './step-graph.js';

function blockedEffects(trace: ToolInvocationRecord[], current: Set<string>, invalid: Set<string>) {
  return trace.filter(i => i.effectClass === 'irreversible' && i.evidence?.outcome !== 'not_started' &&
    i.resolution?.outcome !== 'confirmed_failure' && (!i.stepId || !current.has(i.stepId) || invalid.has(i.stepId)))
    .map(i => i.id);
}

/** A batch can finish between plan revisions without any current step. */
export function hasHistoricalEffects(store: HarnessStore, session: ChatSession) {
  const ids = new Set(session.planSteps.map(s => s.id));
  return blockedEffects(store.runtime.listExecutionTrace(session.id), ids, new Set()).length > 0;
}

/** Plan IDs can span multiple invocations. Retain journal commit order for file versions. */
export function inspectRecovery(store: HarnessStore, session: ChatSession, cause: InvalidationCause) {
  const trace = store.runtime.listExecutionTrace(session.id);
  const history = store.workspace.retainedHistory(session.id);
  const deps = fileDependencies(history);
  const resources = trace.flatMap(inv => {
    const e = inv.evidence;
    if (!e || !inv.stepId || e.outcome === 'not_started') return [];
    return [{
      stepId: inv.stepId,
      usedCapabilities: e.capability ? [e.capability] : [],
      consumedKnowledge: e.knowledge,
      producedArtifactIds: e.producedArtifactId ? [e.producedArtifactId] : [],
      consumedArtifactIds: e.consumedArtifactId ? [e.consumedArtifactId] : [],
    }];
  });
  const { seeds, parents } = indexResourceDependencies(resources, cause);
  if (cause.kind === 'step') seeds.add(cause.id);
  for (const [child, producers] of parents) {
    deps.set(child, new Set([...(deps.get(child) ?? []), ...producers]));
  }
  const ids = new Set(session.planSteps.map(s => s.id));
  const historical = new Set<string>();
  for (const item of [...trace, ...history]) {
    if (item.stepId && !ids.has(item.stepId)) historical.add(item.stepId);
  }
  const steps = session.planSteps.map(s => ({ ...s, dependsOn: currentPlanParents(s.id, s.dependsOn ?? [], ids, deps) }));
  const activeSeeds = [...seeds].filter(id => ids.has(id));
  // Resource previews cannot report a safe empty closure for an unlocatable revision.
  if (cause.kind !== 'step' && (!activeSeeds.length || activeSeeds.length !== seeds.size)) {
    throw new Error('Missing plan step for execution evidence');
  }
  const certainty = !activeSeeds.length ? 'missing' : historical.size ? 'partial' : 'complete';
  const invalid = new Set(activeSeeds.flatMap(id => computeStepInvalidationClosure(steps, id).invalidatedIds));
  return { steps, invalidatedIds: [...invalid], blockedInvocationIds: blockedEffects(trace, ids, invalid),
    historicalStepIds: [...historical], certainty };
}
