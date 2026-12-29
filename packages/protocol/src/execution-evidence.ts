import type { EffectClass } from './capability.js';

export type ReadCompleteness = 'exact' | 'declared' | 'inferred' | 'unknown';
export interface ResourceRevision {
  id: string;
  version: string;
  digest: string;
}
export interface KnowledgeUse extends ResourceRevision {
  kind: 'wiki' | 'immunity' | 'note';
}

/** Observed dependencies only. Free-form conversation is not a hard dependency. */
export interface ExecutionEvidence {
  stepId: string;
  dependsOn: string[];
  reads: string[];
  writes: string[];
  readCompleteness: ReadCompleteness;
  usedCapabilities: ResourceRevision[];
  consumedKnowledge: KnowledgeUse[];
  consumedArtifactIds: string[];
  producedArtifactIds: string[];
  effectClass: EffectClass | 'unknown';
  outcome: 'not_started' | 'accepted' | 'confirmed_success' | 'confirmed_failure' | 'unknown';
}
