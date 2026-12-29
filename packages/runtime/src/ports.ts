import type {
  ChatMessage,
  TaskState,
  RunArtifactRecord,
  RunLeaseRecord,
  RunRecord,
  ToolInvocationRecord,
  TurnRecord,
  VerificationReport,
} from '@harness/protocol';

/**
 * Storage port consumed by `@harness/runtime`, decoupling core agent execution from SQLite.
 */
export interface RuntimePersistencePort {
  saveRun(run: RunRecord): void;
  getRun(runId: string): RunRecord | undefined;
  listRunsBySession(sessionId: string, limit?: number): RunRecord[];

  appendTurn(turn: TurnRecord): void;
  listTurnsBySession(sessionId: string, limit?: number): TurnRecord[];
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
  modelClient: import('@harness/provider').ModelClient;
  contextWindow: number;
  compressAt?: number | null;
  force?: boolean;
  priorSummary?: string;
  taskState?: TaskState;
  beforeCompaction?: (estimatedTokens: number) => void | Promise<void>;
  signal?: AbortSignal;
}

export interface CompactionResult {
  compacted: boolean;
  messages: ChatMessage[];
  beforeTokens: number;
  afterTokens: number;
  summary?: string;
  method?: 'model' | 'local' | 'fallback';
}

/** Both durable history and live tool spans use the same policy and summary engine. */
export interface ContextCompactorService {
  estimate(messages: ChatMessage[]): number;
  shouldCompact(tokens: number, contextWindow: number, compressAt?: number | null): boolean;
  compact(request: CompactionRequest): Promise<CompactionResult>;
}
