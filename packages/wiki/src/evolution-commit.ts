import { computeDigest } from '@harness/protocol';
import { classifyEvolutionProposal, type EvolutionProposal } from './evolution-policy.js';

// Synchronous only. Run models before entering. File publishers own outer compensation.
export interface EvolutionChange {
  projectId: string;
  workspace: string;
  kind: string;
  subject: string;
  evidenceIds: readonly string[];
  expectedRevision: string;
  revision(): string;
  proposal: Omit<EvolutionProposal, 'runIds'>;
  apply(): { targetId: string; version: string };
  readVersion(targetId: string): string | undefined;
}

export interface EvolutionCommitPort {
  transaction<T>(work: () => T): T;
  privacy(): { autoLearnPaused: boolean; isolatedProjectIds: readonly string[] };
  recorded(key: string): boolean;
  record(key: string, targetId: string, version: string, evidenceCount: number): void;
}

export function learningAllowed(settings: ReturnType<EvolutionCommitPort['privacy']>, projectId: string) {
  return !!projectId.trim() && !settings.autoLearnPaused && !settings.isolatedProjectIds.includes(projectId);
}

export function commitEvolution(port: EvolutionCommitPort, change: EvolutionChange) {
  const evidence = [...new Set(change.evidenceIds.map(id => id.trim()).filter(Boolean))].sort();
  if (!evidence.length) return 'insufficient_evidence';
  const key = computeDigest([change.projectId, change.workspace, change.kind, change.subject, evidence]);
  return port.transaction(() => {
    const settings = port.privacy();
    if (!learningAllowed(settings, change.projectId)) return 'paused';
    if (port.recorded(key)) return 'duplicate';
    if (change.revision() !== change.expectedRevision) return 'stale';
    // Use exactly the evidence identities that will be recorded. Adapters cannot vote for themselves.
    const verdict = classifyEvolutionProposal({ ...change.proposal, runIds: evidence });
    if (verdict !== 'auto_activate') return verdict;
    const { targetId, version } = change.apply();
    if (!targetId || !version || change.readVersion(targetId) !== version)
      throw Error('Evolution target readback failed');
    port.record(key, targetId, version, evidence.length);
    if (!port.recorded(key)) throw Error('Evolution receipt missing');
    return 'applied';
  });
}
