import { fileDependencies, indexResourceDependencies, type InvalidationCause } from '@harness/dag';
import type { ChatSession, HarnessStore } from './store.js';
import { computeStepInvalidationClosure } from './step-graph.js';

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
  const steps = session.planSteps.map(s => ({ ...s, dependsOn: [...new Set([...(s.dependsOn ?? []), ...(deps.get(s.id) ?? [])])] }));
  const ids = new Set(steps.map(s => s.id));
  if (!seeds.size || [...seeds].some(id => !ids.has(id))) throw new Error('Missing plan step for execution evidence');
  const invalid = new Set([...seeds].flatMap(id => computeStepInvalidationClosure(steps, id).invalidatedIds));
  const blocked = trace.filter(i => i.effectClass === 'irreversible' && i.evidence?.outcome !== 'not_started' &&
    i.resolution?.outcome !== 'confirmed_failure' && (!i.stepId || !ids.has(i.stepId) || invalid.has(i.stepId)));
  return { steps, invalidatedIds: [...invalid], blockedInvocationIds: blocked.map(i => i.id) };
}
