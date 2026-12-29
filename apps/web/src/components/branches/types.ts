import type { DomainState } from '../../services/httpClient';

export type RecoveryView = { runId: string; action: 'review' | 'trim' | 'repair' | 'retry'; impactedSteps: number; costs: { expectedTokens: number }[] };

export type BranchSources = Partial<Record<
  'branches' | 'runs' | 'immunity' | 'tasks' | 'presets' | 'candidates' | 'contract', DomainState
>>;
