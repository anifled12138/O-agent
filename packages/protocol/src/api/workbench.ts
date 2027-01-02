import type { JsonSchema, PermissionManifest } from '../capability.js';
import type { MessageAttachment, ModelUsage } from '../events.js';
import type { PermissionProfile } from '../permissions.js';
import type { ContextRecoveryReport, RunStatus, RuntimeFailureClass } from '../runtime.js';
import type { RuntimeNodeInfo } from '../sync.js';
import type { McpPromptView, McpResourceView } from './a2a.js';
import type { BrowserCheckProposal } from './browser.js';
import type { ClientExtensionManifestSpec } from './client-extensions.js';
import type { PluginSettingFieldSchema } from './plugin-lifecycle.js';
import type { PluginUiPanelSpec } from './ui-plugins.js';
export type { MessageAttachment } from '../events.js';
export type { ContextRecoveryReport, RunStatus } from '../runtime.js';
export type { RuntimeNodeInfo } from '../sync.js';

export interface ModelOption extends ModelPolicy {
  id: string;
  displayName?: string;
  enabled: boolean;
  contextWindow: number;
  supportsVision: boolean;
  supportsReasoning?: boolean;
  origin?: 'remote' | 'custom';
  missingUpstream?: boolean;
}

export interface ProviderItem {
  id: string;
  name: string;
  kind: 'deepseek' | 'openai' | 'anthropic' | 'ollama' | 'gemini' | 'openai-compatible' | 'mock';
  baseUrl: string;
  model: string;
  models: ModelOption[];
  enabledModels: string[];
  availableModels: string[];
  contextWindow: number;
  hasApiKey: boolean;
  isDefault: boolean;
}

export interface PlanStep {
  id: string;
  title: string;
  goal?: string;
  status: 'pending' | 'in_progress' | 'done' | 'failed' | 'invalidated';
  dependsOn?: string[];
  revision?: number;
  summary?: string;
  checkpointId?: string;
  failureReason?: string;
  updatedAt?: string;
}

export interface ToolCallTrace {
  position?: { text: number; reasoning: number };
  startedAt?: string;
  id: string;
  name: string;
  args: Record<string, unknown>;
  status: 'running' | 'done' | 'error';
  summary?: string;
  output?: unknown;
  streamOutput?: string;
  error?: string;
  durationMs?: number;
}

export interface PendingApproval {
  id: string;
  sessionId: string;
  toolCallId: string;
  toolName: string;
  args: Record<string, unknown>;
  reason: string;
  createdAt: string;
}

export interface PendingQuestion {
  id: string;
  sessionId: string;
  toolCallId: string;
  question: string;
  options: string[];
  allowCustom: boolean;
  createdAt: string;
}

export interface DiffLine {
  type: 'context' | 'add' | 'remove';
  oldLine?: number;
  newLine?: number;
  text: string;
}

export interface StructuredDiff {
  path: string;
  added: number;
  removed: number;
  truncated: boolean;
  lines: DiffLine[];
}

export interface UiArtifactPayload {
  title: string;
  html: string;
  height: number;
}

export interface TerminalPublicSettings {
  sandboxMode: 'auto' | 'bwrap' | 'host';
  networkIsolated: boolean;
  failClosed: boolean;
  bwrapAvailable: boolean;
  platform: string;
}

export interface WebSearchPublicSettings {
  provider: 'deepseek' | 'exa' | 'tavily' | 'custom';
  baseUrl: string;
  configured: boolean;
  hasDedicatedKey: boolean;
  usingSharedDeepSeekKey: boolean;
  keyHint?: string;
}

export interface WebFetchPublicSettings {
  mode: 'auto' | 'deepseek' | 'direct';
  deepseekAvailable: boolean;
  deepseekBaseUrl: string;
}

export interface SubstratePluginInfo {
  origin: 'system';
  version: string;
  id: string;
  name: string;
  description: string;
  category: 'workspace' | 'terminal' | 'web' | 'interaction' | 'runtime';
  enabled: boolean;
  lifecycleState?: 'mounted' | 'suspended' | 'unmounted';
  requires?: string[];
  replaceable: true;
  tools: string[];
  configurable?: boolean;
  requiresConfig?: boolean;
  configured?: boolean;
  webSearchSettings?: WebSearchPublicSettings;
  webFetchSettings?: WebFetchPublicSettings;
  terminalSettings?: TerminalPublicSettings;
}

export interface McpServerStatusView {
  id: string;
  name: string;
  transport: 'stdio' | 'http' | 'sse';
  command?: string;
  args?: string[];
  url?: string;
  hasSecrets: boolean;
  oauth: boolean;
  resources: McpResourceView[];
  prompts: McpPromptView[];
  enabled: boolean;
  status: 'connected' | 'disconnected' | 'error';
  error?: string;
  health: 'healthy' | 'reconnecting' | 'error' | 'disabled';
  reconnectCount: number;
  lastDisconnectedAt?: string;
  lastError?: string;
  tools: McpDiscoveredTool[];
  updatedAt: string;
}

export type SteeringMessageView = import('../runtime.js').SteeringMessage;

export type RunRecordView = import('../runtime.js').RunRecord;

export type ToolInvocationView = import('../runtime.js').ToolInvocationRecord;

export type RunArtifactView = import('../runtime.js').RunArtifactRecord;

export type VerificationReportView = import('../runtime.js').VerificationReport;

export type StagedBranchToolView = StagedBranchTool;

export type StagedBranchAutomationView = StagedBranchAutomation;

export type StagedBranchNoteView = StagedBranchNote;

export interface BranchDetailView extends ExplorationBranch {
  recoveryIssue?: string;
  stagedTools: StagedBranchTool[];
  stagedAutomations: StagedBranchAutomation[];
  stagedNotes: StagedBranchNote[];
}

export interface BranchFileDiff {
  available: boolean;
  reason?: string;
  added: string[];
  modified: string[];
  deleted: string[];
  /** -1 when unavailable. Never display as a count unless available. */
  totalChanged: number;
}

export interface BranchPreviewView {
  branchId: string;
  status: BranchDetailView['status'];
  revision?: string;
  workspaceDiff: BranchFileDiff;
  /** Live files → actual abort target, excluding protected external edits. */
  abortDiff: BranchFileDiff;
  stagedTools: Pick<StagedBranchToolView, 'name' | 'tier' | 'status'>[];
  stagedNotes: Pick<StagedBranchNoteView, 'title' | 'status'>[];
  stagedAutomations: (Pick<StagedBranchAutomationView, 'name' | 'status'> & { cronExpr: string })[];
  branchCheckpoints: { id: string; createdAt: string; fileCount: number }[];
  previousCheckpointId?: string;
  checkpointDiff?: BranchFileDiff;
}

export type AsyncTaskView = AsyncTaskRecord;

export type WorkspacePresetView = WorkspacePresetScript;

export type CrystallizationCandidateView = CrystallizationCandidate;

export type AcceptanceContractView = AcceptanceContractRecord;

export interface KernelEventRecord {
  id: string;
  seq: number;
  kind: string;
  taskId?: string;
  nodeId?: string;
  originRuntimeId?: string;
  runtimeId?: string;
  epoch?: number;
  timestamp: string;
  payload: Record<string, unknown>;
}

export interface LoadedPluginBundleView {
  id: string;
  name: string;
  version: string;
  apiVersion: 1 | 2;
  engineVersion?: string;
  description: string;
  author?: string;
  sourceDir: string;
  requires: string[];
  enabled: boolean;
  lifecycleState: 'mounted' | 'suspended' | 'unmounted';
  tools: string[];
  skills: Array<{ name: string; content: string; relPath: string }>;
  presets: WorkspacePresetScript[];
  client?: ClientExtensionManifestSpec;
  uiPanels: PluginUiPanelSpec[];
  settingsSchema: PluginSettingFieldSchema[];
  error?: string;
}

export type ImmunityCardView = ImmunityCard;

export interface ScheduledJob {
  id: string;
  name: string;
  cronExpression: string;
  prompt: string;
  sessionId?: string;
  workspaceDir?: string;
  providerId?: string;
  model?: string;
  enabled: boolean;
  lastRunAt?: string;
  lastStatus: 'idle' | 'running' | 'ok' | 'budget_exhausted' | 'interrupted' | 'error';
  lastOutput?: string;
  runCount: number;
  createdAt: string;
  updatedAt: string;
}

export interface ContextStats {
  compressAt: number;
  activeMessageCount: number;
  compactorEnabled: boolean;
  estimatedTokens: number;
  contextWindow: number;
  compacted: boolean;
}

export interface ChatSession {
  id: string;
  title: string;
  providerId: string | null;
  model: string | null;
  executionNodeId: string;
  workspaceDir: string;
  permissionProfile: PermissionProfile;
  compressAt?: number | null;
  compactedSummary?: string;
  compactedUpToMessageId?: string;
  activeBranchId?: string | null;
  lastPauseReason?: string | null;
  lastWorkspaceManifest?: WorkspaceManifest;
  status:
    | 'idle'
    | 'running'
    | 'waiting_approval'
    | 'waiting_user'
    | 'waiting_async'
    | 'verifying'
    | 'budget_exhausted'
    | 'interrupted'
    | 'needs_reconciliation'
    | 'error';
  planSteps: PlanStep[];
  messageCount?: number;
  createdAt: string;
  updatedAt: string;
}

export interface ChatMessageItem {
  runStatus?: string;
  steeringCuts?: { id: string; text: number; reasoning: number; tools: number; progress?: string }[];
  intermediate?: boolean;
  elapsedMs?: number;
  id: string;
  sessionId: string;
  role: 'user' | 'assistant';
  content: string;
  attachments?: MessageAttachment[];
  reasoning?: string;
  toolCalls: ToolCallTrace[];
  checkpointId?: string;
  usage?: ModelUsage;
  createdAt: string;
}

export type ToolPermissions = PermissionManifest;

export interface ToolVersionSnapshot {
  version: string;
  digest: string;
  tier: 'L1_FRAGMENT' | 'L2_CAPSULE' | 'L3_RELEASE';
  sourceCode: string;
  permissions: ToolPermissions;
  sampleInput: Record<string, unknown>;
  note?: string;
  savedAt: string;
}

export interface ToolItem {
  stats?: { successes: number; failures: number; consecutive?: number };
  trust?: string;
  suspendedForFailures?: boolean;
  id: string;
  name: string;
  version: string;
  tier: 'BUILTIN' | 'L1_FRAGMENT' | 'L2_CAPSULE' | 'L3_RELEASE';
  description: string;
  runtimeScope: string;
  effectClass: string;
  evidenceCount: number;
  enabled?: boolean;
  sourceCode?: string;
  sampleInput?: Record<string, unknown>;
  permissions?: ToolPermissions;
  versions?: ToolVersionSnapshot[];
  updatedAt?: string;
}

export interface ExperienceNote {
  version?: number;
  envConstraints?: import('../wiki.js').WikiEntry['envConstraints'];
  id: string;
  title: string;
  tags: string[];
  content: string;
  sourceSessionId?: string;
  enabled: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface WorkspaceFile {
  path: string;
  size: number;
  modifiedAt: string;
}

export interface CloudLinkStatus {
  enabled: boolean;
  cloudUrl: string;
  hasToken: boolean;
  deviceName: string;
  state: 'disconnected' | 'connecting' | 'connected' | 'error';
  cloudNodeName?: string;
  lastConnectedAt?: string;
  lastDisconnectedAt?: string;
  /** Retry attempts since the last configuration change, excluding the initial connection. */
  reconnectCount: number;
  lastError?: string;
}

export interface HealthInfo {
  ok: boolean;
  runtime: RuntimeNodeInfo;
  memoryMb: { rss: number; heapUsed: number };
  hasConfiguredProvider: boolean;
  authRequired: boolean;
}

export type ChatStreamEvent =
  | { type: 'user_message'; message: ChatMessageItem; steering?: boolean }
  | { type: 'checkpoint'; checkpointId: string }
  | { type: 'run_status'; runId: string; status: RunStatus; reason?: string }
  | { type: 'run_guidance'; runId: string; stepIndex: number; reason: string; message: string }
  | { type: 'steering_injected'; runId: string; messages: SteeringMessageView[] }
  | { type: 'steering_queue_updated'; pending: SteeringMessageView[] }
  | { type: 'context_compacted'; beforeTokens: number; afterTokens: number; summary: string }
  | { type: 'context_usage'; promptTokens: number; contextWindow: number }
  | { type: 'reasoning_delta'; delta: string }
  | { type: 'text_delta'; delta: string }
  | { type: 'stream_rewind'; text: number; reasoning: number }
  | { type: 'plan_update'; steps: PlanStep[] }
  | { type: 'approval_required'; approval: PendingApproval }
  | { type: 'approval_resolved'; approvalId: string; decision: string; permissionProfile?: PermissionProfile }
  | { type: 'question_required'; question: PendingQuestion }
  | { type: 'question_resolved'; questionId: string; answer: string }
  | { type: 'tool_start'; tool: ToolCallTrace }
  | { type: 'tool_output_delta'; toolCallId: string; toolName: string; stream: 'stdout' | 'stderr'; chunk: string }
  | { type: 'tool_result'; tool: ToolCallTrace }
  | { type: 'artifact_created'; artifact: RunArtifactView }
  | { type: 'verification_completed'; report: VerificationReportView }
  | { type: 'recovery_applied'; report: ContextRecoveryReport }
  | { type: 'async_task_started'; task: AsyncTaskView }
  | { type: 'async_task_completed'; task: AsyncTaskView }
  | { type: 'wakeup_triggered'; sessionId: string; summary: string }
  | { type: 'capability_created'; capability: import('../capability.js').CapabilityContract }
  | { type: 'done'; message: ChatMessageItem; runStatus?: RunStatus; runId?: string; runtimeStrategyId?: string }
  | { type: 'error'; error: string };

export interface WorkspaceManifest {
  files: Record<string, string>;
  captureStatus: 'complete' | 'partial';
  skipped: { path: string; reason: string }[];
  workspaceTreeHash: string;
}

export type SessionStatus = ChatSession['status'];
export type SessionSummary = ChatSession;
export type SessionView = ChatSession;
export type StoredMessage = ChatMessageItem;
export type ChatMessageView = ChatMessageItem;
export type ApprovalRequest = PendingApproval;
export type InteractionRequest = PendingQuestion;
export type CronJobView = ScheduledJob;

export interface ModelLimits {
  native?: number;
  deployed?: number;
  output?: number;
  vision?: boolean;
  reasoning?: boolean;
  thinkingMode?: 'adaptive' | 'budget' | 'level' | 'boolean';
  efforts?: string[];
  tools?: boolean;
}

export interface ModelPolicy {
  limits?: ModelLimits;
  maxTokens?: number;
  effort?: string;
  compressAt?: number;
  taskTokens?: number;
}

export interface McpDiscoveredTool {
  name: string;
  registeredName: string;
  description: string;
  inputSchema: JsonSchema;
}

export interface ExplorationBranch {
  id: string;
  sessionId: string;
  parentBranchId: string;
  title: string;
  baseManifest?: WorkspaceManifest;
  status: 'active' | 'committed' | 'aborted';
  summary?: string;
  createdAt: string;
  closedAt?: string;
}

export interface StagedBranchTool {
  id: string;
  branchId: string;
  sessionId: string;
  name: string;
  description: string;
  tier: 'L1_FRAGMENT' | 'L3_RELEASE';
  sourceCode: string;
  sampleInput: Record<string, unknown>;
  permissions: PermissionManifest;
  status: 'staged' | 'committed' | 'aborted';
  createdAt: string;
  updatedAt: string;
}

export interface StagedBranchAutomation {
  id: string;
  branchId: string;
  sessionId: string;
  name: string;
  cronExpression: string;
  prompt: string;
  workspaceDir?: string;
  providerId?: string;
  model?: string;
  status: 'pending_commit' | 'committed' | 'aborted';
  createdAt: string;
  updatedAt: string;
}

export interface StagedBranchNote {
  id: string;
  branchId: string;
  sessionId: string;
  title: string;
  tags: string[];
  content: string;
  status: 'staged' | 'committed' | 'aborted';
  createdAt: string;
  updatedAt: string;
}

export interface ImmunityCard {
  id: string;
  workspaceHash: string;
  toolName: string;
  commandPrefix?: string;
  errorPattern: string;
  failureClass: RuntimeFailureClass;
  avoidAction: string;
  recommendedFix: string;
  confidence: number;
  hits: number;
  falsePositives: number;
  confirmations: number;
  status: 'candidate' | 'active' | 'deprecated';
  createdAt: string;
  updatedAt: string;
  expiresAt?: string;
}

export type CrystallizationForm = 'preset_script' | 'skill' | 'l1_fragment' | 'l2_capsule';

export interface CrystallizationRoiBreakdown {
  observations?: { baseline: number; preset: number };
  expectedReuses: number;
  baselineTokensPerUse: number;
  crystallizedTokensPerUse: number;
  generationCostTokens: number;
  verificationCostTokens: number;
  maintenanceCostTokens: number;
  exposureCostTokens: number;
  netUtilityTokens: number;
}

export interface CrystallizationCandidate {
  id: string;
  workspaceHash: string;
  fingerprint: string;
  title: string;
  recommendedForm: CrystallizationForm;
  occurrences: number;
  sampleCommand?: string;
  sampleCwd?: string;
  toolSequence: string[];
  roi: CrystallizationRoiBreakdown;
  status: 'proposed' | 'materialized' | 'dismissed';
  materializedTarget?: string;
  createdAt: string;
  updatedAt: string;
}

export interface AcceptanceContractRecord {
  sessionId: string;
  goal: string;
  allowedPaths: string[];
  forbiddenPaths: string[];
  criteria: string[];
  requiredFiles: string[];
  verificationCommands: string[];
  browserCheck?: BrowserCheckProposal;
  status: 'active' | 'satisfied' | 'violated';
  lastViolation?: string;
  updatedAt: string;
}

export type AsyncTaskKind = 'command' | 'subagent' | 'timer';

export type AsyncTaskStatus = 'running' | 'completed' | 'failed' | 'killed' | 'interrupted';

export interface AsyncTaskRecord {
  id: string;
  sessionId: string;
  branchId?: string | null;
  kind: AsyncTaskKind;
  title: string;
  command?: string;
  role?: string;
  prompt?: string;
  isDaemon: boolean;
  status: AsyncTaskStatus;
  pid?: number;
  sandboxBackend?: 'host' | 'bwrap';
  cwd?: string;
  exitCode?: number;
  logRelPath?: string;
  resultSummary?: string;
  error?: string;
  notificationTimeoutSec?: number;
  wakePolicy?: 'wake' | 'notify' | 'failure';
  ownerRuntimeId: string;
  ownerPid: number;
  createdAt: string;
  updatedAt: string;
  endedAt?: string;
}

export interface WorkspacePresetScript {
  name: string;
  description: string;
  command: string;
  cwd?: string;
  sourceRevision?: string;
  category?: 'verify' | 'build' | 'package' | 'test' | 'custom';
  async?: boolean;
  waitMsBeforeAsync?: number;
  isDaemon?: boolean;
}
