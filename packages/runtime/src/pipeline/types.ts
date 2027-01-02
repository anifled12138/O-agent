import type { RuntimeTaskState as TaskState } from '../steering-intent.js';
import type {
  CapabilityContract, ChatMessage, EffectClass, ModelUsage, KnowledgeUse, RunArtifactRecord,
  RunBudget, RunRecord, RunStatus, SteeringMessage, ToolCallRequest, ToolInvocationRecord,
} from '@harness/protocol';
import type { Microkernel } from '@harness/kernel';
import type { ModelClient } from '@harness/provider';
import type { VerificationSpec, RuntimeVerificationReport as VerificationReport } from '../failure-verifier.js';
import type { RuntimeHookRegistry } from '../hooks.js';
import type { CompactionOptions, CompactionResult, RuntimePersistencePort } from '../ports.js';
import type { BudgetTracker } from '../state-machine.js';
import type { StepGuidance, StepMonitor } from '../step-monitor.js';
import type { SteeringQueue } from '../steering.js';

export type RuntimeEvent =
  | { type: 'run_status'; runId: string; status: RunStatus; reason?: string }
  | ({ type: 'run_guidance'; runId: string; stepIndex: number } & StepGuidance)
  | { type: 'steering_injected'; runId: string; messages: SteeringMessage[] }
  | { type: 'context_compacted'; runId: string; beforeTokens: number; afterTokens: number; summary: string }
  | { type: 'context_usage'; runId: string; promptTokens: number; contextWindow: number }
  | { type: 'reasoning_delta'; delta: string }
  | { type: 'text_delta'; delta: string }
  | { type: 'stream_rewind'; text: number; reasoning: number }
  | { type: 'tool_output_delta'; toolCallId: string; toolName: string; stream: 'stdout' | 'stderr'; chunk: string }
  | { type: 'tool_start'; invocation: ToolInvocationRecord }
  | { type: 'tool_result'; invocation: ToolInvocationRecord; output?: unknown }
  | { type: 'artifact_created'; artifact: RunArtifactRecord }
  | { type: 'verification_completed'; report: VerificationReport }
  | { type: 'run_finished'; run: RunRecord; finalText: string; verification?: VerificationReport };

export interface RuntimeToolExecResult {
  output: unknown;
  summary?: string;
  mutatedPath?: string;
  effectClass?: EffectClass;
  llmOverrideOutput?: unknown;
  artifactOutput?: string;
}

export interface RunAgentParams {
  runId?: string;
  /** Host-selected strategy, preserved when delegating to the standard loop. */
  runtimeStrategyId?: string;
  parentRunId?: string | null;
  branchId?: string;
  resolveStepId?: () => string;
  sessionId: string;
  workspaceDir: string;
  userPrompt: string;
  userMessage?: ChatMessage;
  userMessageId?: string;
  systemPrompt: string;
  knowledge?: KnowledgeUse[];
  priorMessages?: ChatMessage[];
  initialTaskState?: TaskState;
  resolveSessionCompressAt?: () => number | null | undefined;
  onContextReady?: (compact: (options: CompactionOptions) => Promise<CompactionResult>) => void;
  modelClient: ModelClient;
  kernel: Microkernel;
  /** Interactive hosts opt out of all default budgets, including failure and no-progress limits. */
  interactive?: boolean;
  budget?: Partial<RunBudget>;
  persistence?: RuntimePersistencePort;
  inboxIds?: string[];
  initialGuidance?: string;
  /** Synchronous host write inside the same transaction as admission. */
  persistInboxMessage?: () => void;
  onInboxAccepted?: () => void;
  /** Synchronous bubble write inside inbox acceptance. Publish only after commit. */
  onSteeringConsumed?: (item: SteeringMessage) => unknown;
  steeringQueue?: SteeringQueue;
  hooks?: RuntimeHookRegistry;
  conversationScope?: import('../conversation-scope.js').ConversationScope;
  verifiers?: VerificationSpec[];
  additionalChecks?: (paths: readonly string[]) => VerificationSpec[];
  // A transient observation is included in the next request only, never in durable turns.
  observeTools?: (tools: ReadonlySet<string>) => Promise<ChatMessage | undefined>;
  maxVerificationAttempts?: number;
  extraTools?: CapabilityContract[];
  excludeKernelTools?: ReadonlySet<string>;
  parallelReadOnlyTools?: ReadonlySet<string>;
  canRunToolWithoutApproval?: (toolCall: ToolCallRequest) => boolean;
  approvalGate?: (
    toolCall: ToolCallRequest,
    ctx: { runId: string; sessionId: string; stepIndex: number },
  ) => Promise<{ allowed: boolean; reason?: string }>;
  toolExecutor?: (
    toolCall: ToolCallRequest,
    ctx: {
      runId: string;
      sessionId: string;
      workspaceDir: string;
      stepIndex: number;
      signal?: AbortSignal;
      contract?: CapabilityContract;
      invokeKernel: (name: string, args: Record<string, unknown>) => Promise<RuntimeToolExecResult>;
    },
  ) => Promise<RuntimeToolExecResult>;
  isWorkspaceLocal?: boolean;
  verifyRemoteFiles?: typeof import('../consumer-verifier.js').runConsumerAcceptanceChecks;
  allowOutsideWorkspace?: boolean | (() => boolean);
  signal?: AbortSignal;
  emit?: (event: RuntimeEvent) => void;
}

export interface RunAgentResult {
  run: RunRecord;
  finalText: string;
  reasoning?: string;
  usage: ModelUsage;
  invocations: ToolInvocationRecord[];
  artifacts: RunArtifactRecord[];
  verification?: VerificationReport;
}

/** Per-run references. Step identity is captured separately, once the turn lease is acquired. */
export interface RunContext {
  params: RunAgentParams;
  runRecord: RunRecord;
  taskState: TaskState;
  branchId: string;
  getActiveStepId: () => string;
  transitionTo: (status: RunStatus, reason?: string) => void;
  budgetTracker: BudgetTracker;
  monitor: StepMonitor;
}

export interface StepContext extends RunContext {
  stepIndex: number;
  currentStepId: string;
}

/** Compaction and rebuild hooks can replace the message array even inside a tool batch. */
export interface Conversation {
  messages: ChatMessage[];
  completedTools: Set<string>;
  effortPrompt: string;
  calibration: import('../request-budget.js').TokenCalibration;
  anchor: string;
  tools?: CapabilityContract[];
  observation?: ChatMessage;
  effort?: string;
}

export class ToolJournal {
  readonly invocations: ToolInvocationRecord[] = [];
  readonly artifacts: RunArtifactRecord[] = [];
  readonly mutatedPaths: string[] = [];
  readonly executedCommands: string[] = [];
  readonly expectedDigests = new Map<string, string>();
  readonly commandFailures = new Map<string, string>();
  hasMutations = false;
}
