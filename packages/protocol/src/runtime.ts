import type { EffectClass } from './capability.js';
import type { ModelUsage, ToolCallRequest } from './events.js';
import type { ReasoningStageDecision } from './api/agents.js';

export type RunStatus =
  | 'created'
  | 'queued'
  | 'running'
  | 'waiting_approval'
  | 'waiting_user'
  | 'paused'
  | 'verifying'
  | 'completed'
  | 'budget_exhausted'
  | 'interrupted'
  | 'needs_reconciliation'
  | 'failed'
  | 'cancelled';

export type TerminalRunStatus =
  | 'completed'
  | 'budget_exhausted'
  | 'interrupted'
  | 'needs_reconciliation'
  | 'failed'
  | 'cancelled';

export const TERMINAL_RUN_STATUSES: ReadonlySet<RunStatus> = new Set<RunStatus>([
  'completed',
  'budget_exhausted',
  'interrupted',
  'needs_reconciliation',
  'failed',
  'cancelled',
]);

export function isTerminalRunStatus(status: RunStatus): status is TerminalRunStatus {
  return TERMINAL_RUN_STATUSES.has(status);
}

export const BUDGET_EXHAUSTION_REASONS = [
  'max_steps',
  'max_model_requests',
  'max_total_tokens',
  'model_output_limit',
  'context_limit',
  'max_wall_clock',
  'max_consecutive_failures',
  'max_no_progress',
] as const;
export type BudgetExhaustionReason = typeof BUDGET_EXHAUSTION_REASONS[number];

export interface RunBudget {
  maxSteps?: number;
  maxModelRequests?: number;
  maxTotalTokens?: number;
  maxWallClockMs?: number;
  maxConsecutiveFailures?: number;
  maxNoProgressSteps?: number;
}

export interface RunBudgetUsage extends ModelUsage {
  reasoningDecision?: { effort: string; reason: string };
  reasoningSteps?: Array<ReasoningStageDecision & { step: number }>;
  steps: number;
  modelRequests: number;
  elapsedMs: number;
  consecutiveFailures: number;
  noProgressSteps: number;
}

export const DEFAULT_RUN_BUDGET: RunBudget = {
  maxSteps: 120,
  maxModelRequests: 160,
  maxWallClockMs: 30 * 60 * 1000,
  maxConsecutiveFailures: 8,
  maxNoProgressSteps: 10,
};

export type RuntimeFailureClass =
  | 'invalid_args'
  | 'permission_denied'
  | 'transient_network'
  | 'not_found'
  | 'conflict'
  | 'context_overflow'
  | 'timeout'
  | 'external_unavailable'
  | 'verification_failed'
  | 'execution_error';

export interface TaskState {
  goal: string;
  acceptanceCriteria: string[];
  constraints: string[];
  completedSteps: string[];
  artifacts: string[];
  failedApproaches: string[];
  openQuestions: string[];
  activatedTools?: string[];
  activeFiles?: string[];
  nextAction?: string;
  updatedAt: string;
}

export interface RunGeneration {
  id: string;
  /** Absent on runs recorded before strategy selection was introduced. */
  runtimeStrategyId?: string;
  model: string;
  provider: string;
  systemPromptDigest: string;
  capabilitiesDigest: string;
  knowledge: import('./execution-evidence.js').KnowledgeUse[];
  plugins: string[];
  budget: RunBudget;
}

export interface RunRecord {
  generation?: RunGeneration;
  id: string;
  sessionId: string;
  parentRunId?: string | null;
  status: RunStatus;
  stopReason?: string;
  budgetExhaustionReason?: BudgetExhaustionReason;
  budget: RunBudget;
  usage: RunBudgetUsage;
  ownerRuntimeId: string;
  ownerPid: number;
  workspaceDir: string;
  userPrompt: string;
  finalMessageId?: string;
  taskState?: TaskState;
  createdAt: string;
  updatedAt: string;
  completedAt?: string;
}

export interface TurnRecord {
  id: string;
  runId: string;
  sessionId: string;
  stepIndex: number;
  stepId?: string;
  branchId?: string;
  role: 'user' | 'assistant' | 'tool' | 'steering' | 'guidance' | 'verification';
  content: string;
  reasoning?: string;
  toolCalls?: ToolCallRequest[];
  toolCallId?: string;
  toolName?: string;
  attachments?: import('./events.js').MessageAttachment[];
  providerMetadata?: Record<string, unknown>;
  usage?: ModelUsage;
  finishReason?: 'stop' | 'tool_calls' | 'length' | 'context_overflow';
  createdAt: string;
}

export interface InvocationEvidence {
  outputDigest?: string;
  modelTokensShare?: number;
  epoch: number;
  capability?: import('./execution-evidence.js').ResourceRevision;
  knowledge: import('./execution-evidence.js').KnowledgeUse[];
  producedArtifactId?: string;
  consumedArtifactId?: string;
  outcome: import('./execution-evidence.js').ExecutionEvidence['outcome'];
}

export interface ToolInvocationRecord {
  id: string;
  runId: string;
  sessionId: string;
  turnId?: string;
  stepId?: string;
  branchId?: string;
  toolCallId: string;
  toolName: string;
  evidence?: InvocationEvidence;
  resolution?: { outcome: 'confirmed_success' | 'confirmed_failure'; note: string; at: string };
  argsDigest: string;
  argsJson: string;
  effectClass: EffectClass;
  status: 'pending' | 'running' | 'done' | 'error' | 'denied' | 'interrupted';
  failureClass?: RuntimeFailureClass;
  summary?: string;
  resultArtifactPath?: string;
  error?: string;
  durationMs?: number;
  startedAt: string;
  finishedAt?: string;
}

export interface RunArtifactRecord {
  id: string;
  runId: string;
  sessionId: string;
  toolCallId?: string;
  kind: 'tool_output' | 'ui_artifact' | 'verification_log' | 'file';
  name: string;
  relPath: string;
  bytes: number;
  digest: string;
  createdAt: string;
}

export interface VerificationCheckResult {
  id: string;
  name: string;
  kind: 'file_exists' | 'command' | 'custom';
  passed: boolean;
  summary: string;
  details?: string;
  durationMs: number;
}

export interface VerificationReport {
  id: string;
  runId: string;
  sessionId: string;
  attempt: number;
  status: 'passed' | 'failed' | 'skipped' | 'unverifiable';
  checks: VerificationCheckResult[];
  summary: string;
  createdAt: string;
}

export interface SteeringMessage {
  revision?: number;
  priority?: number;
  source?: 'async' | 'user';
  id: string;
  sessionId: string;
  runId?: string;
  mode: 'steer' | 'follow_up';
  content: string;
  createdAt: string;
  consumedAt?: string;
}

export interface RunLeaseRecord {
  runId: string;
  sessionId: string;
  ownerRuntimeId: string;
  ownerPid: number;
  acquiredAt: string;
  heartbeatAt: string;
  expiresAt: string;
}

export type RecoveryPolicyId =
  | 'policy:full-restart'
  | 'policy:checkpoint-only'
  | 'policy:selective-joint';

export interface ContextRecoveryReport {
  policyId: RecoveryPolicyId;
  targetStepId: string;
  invalidatedStepIds: string[];
  preservedStepIds: string[];
  preservedFiles: string[];
  originalTurnCount: number;
  retainedPrefixTurns: number;
  prunedTurns: number;
  foldedPreservedTurns: number;
  beforeEstimatedTokens: number;
  afterEstimatedTokens: number;
  savedTokens: number;
}
