export interface EnvFingerprint {
  os: string;
  arch: string;
  nodeVersion: string;
  runtimeKind: 'cloud' | 'local';
  installedCapabilitiesDigest: string;
  workspaceLockHash?: string;
}

export interface WikiSOPStep {
  order: number;
  title: string;
  goal: string;
  recommendedCapability?: string;
  effectClass: 'read_only' | 'idempotent' | 'compensatable' | 'irreversible';
  dependsOnOrders: number[];
  verifierHint?: string;
}

export interface WikiAntiPattern {
  id: string;
  trigger: string;
  invalidAttempt: string;
  recoveryAction: string;
  defenseAssertion: string;
}

export interface WikiEntry {
  id: string;
  slug: string;
  title: string;
  domain: string;
  intentTags: string[];
  envConstraints: {
    os?: string[];
    runtimeKind?: Array<'cloud' | 'local'>;
    requiredCapabilities?: string[];
  };
  preconditions: string[];
  sopSteps: WikiSOPStep[];
  antiPatterns: WikiAntiPattern[];
  evidenceRefs: Array<{
    taskId: string;
    outcome: 'succeeded' | 'recovered' | 'failed';
    recordedAt: string;
  }>;
  confidence: number;
  status: 'candidate' | 'stable' | 'deprecated';
  version: number;
  branchName: string;
  gitCommit?: string;
  updatedAt: string;
}

export interface WikiRetrievalResult {
  entry: WikiEntry;
  score: number;
  envCompatible: boolean;
  useFastPath: boolean;
  matchedTags: string[];
}

export interface AblationFlags {
  enableThreeTierBootstrap: boolean;
  enableEvidenceReplayGate: boolean;
  enablePermissionBroker: boolean;
  enableDomainWiki: boolean;
  enableFastPathSOP: boolean;
  enableDagParallel: boolean;
  enableDagLocalRecovery: boolean;
  enableEffectProtocol: boolean;
}

export const DEFAULT_FULL_ABLATION: AblationFlags = {
  enableThreeTierBootstrap: true,
  enableEvidenceReplayGate: true,
  enablePermissionBroker: true,
  enableDomainWiki: true,
  enableFastPathSOP: true,
  enableDagParallel: true,
  enableDagLocalRecovery: true,
  enableEffectProtocol: true,
};

export interface AgentGeneration {
  id: string;
  name: string;
  digest: string;
  parentId: string | null;
  systemPromptTemplate: string;
  loopPluginId: string;
  plannerPolicy: {
    maxSteps: number;
    maxParallelNodes: number;
    fastPathConfidenceThreshold: number;
  };
  ablationFlags: AblationFlags;
  status: 'candidate' | 'stable' | 'superseded';
  createdAt: string;
}

export interface EvalCase {
  id: string;
  domain: 'Search' | 'Office' | 'General';
  sourceBenchmark: string;
  title: string;
  goal: string;
  expectedKeywords?: string[];
  injectFault?: {
    atStep: number;
    kind: 'transient_tool' | 'local_compensatable' | 'upstream_pollution' | 'capability_gap';
  };
}

export interface EvalTrialResult {
  caseId: string;
  generationId: string;
  arm: 'baseline' | 'candidate';
  succeeded: boolean;
  score: number;
  totalTokens: number;
  cachedTokens: number;
  stepsExecuted: number;
  repeatedSteps: number;
  preservedStepsAfterFault: number;
  durationMs: number;
  securityViolations: number;
}

export interface EvalExperimentReport {
  id: string;
  title: string;
  baselineGenerationId: string;
  candidateGenerationId: string;
  status: 'queued' | 'running' | 'completed' | 'failed';
  trials: EvalTrialResult[];
  summary?: {
    baselinePassRate: number;
    candidatePassRate: number;
    passRateDelta: number;
    bootstrapCi95: [number, number];
    tokenReductionRatio: number;
    pairedRegressions: number;
    passDeltaCi95: [number, number];
    tokenSavingsCi95: [number, number];
    recommendation: 'promote' | 'reject' | 'insufficient_evidence';
  };
  createdAt: string;
  completedAt?: string;
}
