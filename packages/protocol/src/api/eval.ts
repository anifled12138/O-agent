/**
 * Track 7 (Real-Model E2E Benchmarks + Desktop/Cloud Release Health) <-> Track 1 (Frontend) API contract.
 */

export interface EvalCaseOutcome {
  caseId: string;
  title: string;
  category: 'backend' | 'fullstack_browser' | 'recovery' | 'bootstrap' | 'multi_agent';
  passed: boolean;
  durationMs: number;
  promptTokens: number;
  cachedPromptTokens: number;
  completionTokens: number;
  totalTokens: number;
  failureReason?: string;
}

export interface EvalRunMetrics {
  runId: string;
  suiteId: string;
  mode: 'mock' | 'live_model';
  modelId: string;
  passRate: number;
  totalCases: number;
  passedCases: number;
  avgDurationMs: number;
  promptTokens: number;
  cachedPromptTokens: number;
  completionTokens: number;
  totalTokens: number;
  cacheHitRate: number;
  createdAt: string;
  cases: EvalCaseOutcome[];
}

export interface EvalSuiteSummary {
  id: string;
  name: string;
  description: string;
  caseCount: number;
  lastRun?: EvalRunMetrics;
}

export interface DeploymentHealthSummary {
  runtimeKind: 'desktop' | 'cloud';
  platform: string;
  nodeVersion: string;
  chromiumAvailable: boolean;
  bwrapAvailable: boolean;
  authEnabled: boolean;
  eventChainValid: boolean;
  uptimeSec: number;
}
