import { executionClosure, type InvalidationCause } from '@harness/dag';
import type { ExecutionEvidence } from '@harness/protocol';

function step(stepId: string, fields: Partial<ExecutionEvidence> = {}): ExecutionEvidence {
  return { stepId, reads: [], writes: [], readCompleteness: 'exact', dependsOn: [],
    consumedArtifactIds: [], producedArtifactIds: [], usedCapabilities: [], consumedKnowledge: [],
    effectClass: 'read_only', outcome: 'confirmed_success', ...fields };
}

export function closureBenchmark() {
  const key = { id: 'normalize', version: '1', digest: 'v1' };
  const graph = [
    step('source', { writes: ['x'], usedCapabilities: [key] }),
    step('other', { writes: ['y'], usedCapabilities: [{ ...key, version: '2', digest: 'v2' }] }),
    step('consumer', { reads: ['x'], producedArtifactIds: ['table'] }),
    step('report', { consumedArtifactIds: ['table'], consumedKnowledge: [{ kind: 'wiki', ...key }] }),
    step('send', { dependsOn: ['report'], effectClass: 'irreversible', outcome: 'unknown' }),
    step('sibling', { usedCapabilities: [key] }),
    step('opaque', { readCompleteness: 'unknown' }),
  ];
  // Ground truth: opaque reads x only. A conservative algorithm should also suspect y.
  const fixtures: [InvalidationCause, string[]][] = [
    [{ kind: 'step', id: 'source' }, ['source', 'consumer', 'report', 'send', 'opaque']],
    [{ kind: 'step', id: 'other' }, ['other']],
    [{ kind: 'artifact', id: 'table' }, ['consumer', 'report', 'send']],
    [{ kind: 'wiki', ...key }, ['report', 'send']],
    [{ kind: 'capability', ...key }, ['source', 'consumer', 'report', 'send', 'sibling', 'opaque']],
  ];
  return fixtures.map(([cause, expected]) => {
    const result = executionClosure(graph, cause);
    const hits = expected.filter(id => result.invalidated.includes(id)).length;
    return { cause, expected, ...result, precision: hits / result.invalidated.length, recall: hits / expected.length };
  });
}
