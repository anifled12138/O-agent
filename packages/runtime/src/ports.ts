import type { RuntimeTaskState as TaskState } from './steering-intent.js';
import type {
  ChatMessage, CapabilityContract, ModelUsage,
  RunArtifactRecord,
  RunLeaseRecord,
  RunRecord,
  ToolInvocationRecord,
  TurnRecord,
  VerificationReport,
} from '@harness/protocol';
import type { RunAgentParams, RunAgentResult } from './runner.js';

export interface RuntimeStrategyDescriptor {
  id: string;
  name: string;
  description: string;
  capabilities: {
    parallelDag?: boolean;
    externalWorker?: boolean;
    streaming?: boolean;
  };
}

export interface AgentRuntimeStrategy {
  descriptor: RuntimeStrategyDescriptor;
  run: (params: RunAgentParams) => Promise<RunAgentResult>;
}

export interface RuntimeStrategyRegistryPort {
  /** Returns an idempotent disposer. The server also binds it to the registering plugin's scope. */
  register(strategy: AgentRuntimeStrategy): () => void;
  get(id: string): AgentRuntimeStrategy | undefined;
  list(): RuntimeStrategyDescriptor[];
  /** Missing preferences, including an unloaded default, fail explicitly. */
  resolve(preferredId?: string): AgentRuntimeStrategy;
  getDefaultId(): string;
  setDefaultId(id: string): void;
}

/**
 * Storage port consumed by `@harness/runtime`, decoupling core agent execution from SQLite.
 */
export interface RuntimePersistencePort {
  /** Records references actually dispatched in a model request; observational, never causal. */
  recordOutcomeExposure?(runId: string, uses: readonly { id: string; version: string; kind: string }[]): void;
  saveRun(run: RunRecord): void;
  getRun(runId: string): RunRecord | undefined;
  listRunsBySession(sessionId: string, limit?: number): RunRecord[];

  appendTurn(turn: TurnRecord): void;
  /** A negative limit requests all visible rows (SQLite LIMIT -1). */
  listTurnsBySession(sessionId: string, limit?: number): TurnRecord[];
  getTurnById?(sessionId: string, turnId: string): TurnRecord | undefined;
  readContextWindow?(sessionId: string, options?: { visibleBoundaryRowid?: number; branchId?: string | null }): {
    turns: TurnRecord[]; checkpointRowid: number | null; coveredUpToRowid: number;
  };
  listTurnsByRun(runId: string): TurnRecord[];

  saveToolInvocation(inv: ToolInvocationRecord): void;
  listToolInvocationsByRun(runId: string): ToolInvocationRecord[];

  confirmedEffect?(sessionId: string, name: string, argsDigest: string): boolean;
  findArtifactId?(sessionId: string, relPath: string, digest: string): string | undefined;
  saveArtifact(artifact: RunArtifactRecord): void;
  listArtifactsBySession(sessionId: string): RunArtifactRecord[];

  saveVerification(report: VerificationReport): void;
  listVerificationsByRun(runId: string): VerificationReport[];

  acquireRunLease(lease: RunLeaseRecord): boolean;
  /** Read back renewals when the host's conditional update may affect zero rows. */
  getActiveLease?(sessionId: string): RunLeaseRecord | undefined;
  heartbeatRunLease(runId: string, ownerRuntimeId: string, expiresAt: string): void;
  releaseRunLease(runId: string, ownerRuntimeId: string): void;
}

export interface CompactionOptions {
  focus?: string;
  keepRecentCount?: number;
  localOnly?: boolean;
}

export interface CompactionRequest extends CompactionOptions {
  messages: ChatMessage[];
  tools?: CapabilityContract[];
  promptCacheKey?: string;
  effort?: string;
  estimateInput?: (messages: ChatMessage[]) => number;
  /** Undefined means no task token budget. */
  remainingTokens?: number;
  onUsage?: (usage: ModelUsage) => void;
  /** Only an exact match with this closed prefix can advance a session cursor. */
  closedHistory?: ChatMessage[];
  /** Persistent session cursors require a summary, not a transient tool-output mask. */
  requireSummary?: boolean;
  onSummaryProgress?: (characters: number) => void;
  onRequestFailed?: () => void;
  workspaceDir?: string;
  runId?: string;
  sessionId?: string;
  onArtifact?: (artifact: RunArtifactRecord) => void;
  /** Transient observations participate in the fork but never in a checkpoint. */
  observation?: ChatMessage;
  modelClient: import('@harness/provider').ModelClient;
  contextWindow: number;
  compressAt?: number | null;
  force?: boolean;
  priorSummary?: string;
  taskState?: TaskState;
  /** Optional host recovery text. An exact rendering of taskState is deduplicated. */
  recovery?: string;
  /** Automatic overflow recovery must never publish a larger prompt. */
  requireSavings?: boolean;
  beforeCompaction?: (estimatedTokens: number) => void | Promise<void>;
  signal?: AbortSignal;
}

export interface CompactionResult {
  compacted: boolean;
  messages: ChatMessage[];
  beforeTokens: number;
  afterTokens: number;
  summary?: string;
  method?: 'model' | 'local' | 'fallback' | 'mask';
  error?: string;
  maskedCount?: number;
  audit?: import('./compaction-audit.js').CompactionAudit;
  summarizedClosedHistory?: boolean;
}

/** Both durable history and live tool spans use the same policy and summary engine. */
export interface ContextCompactorService {
  estimate(messages: ChatMessage[]): number;
  shouldCompact(tokens: number, contextWindow: number, compressAt?: number | null): boolean;
  compact(request: CompactionRequest): Promise<CompactionResult>;
}
