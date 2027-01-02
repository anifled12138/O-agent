import { apiFetch, subscribeAuthSse } from './services/httpClient';
export { apiFetch, getAuthToken, setAuthToken, clearAuthToken } from './services/httpClient';
import type { PermissionProfile } from '../../../packages/protocol/src/permissions';
export { DEFAULT_PERMISSION_PROFILE, PERMISSION_PROFILES, type PermissionProfile } from '../../../packages/protocol/src/permissions';

export interface DesktopBridge {
  isDesktop: boolean;
  platform: string;
  safeMode?: boolean;
  safeModeReason?: string;
  pickDirectory: () => Promise<string | null>;
  pickFile?: (options?: {
    title?: string;
    filters?: Array<{ name: string; extensions: string[] }>;
  }) => Promise<string | null>;
  openPath: (targetPath: string) => Promise<boolean>;
  openExternal: (url: string) => Promise<boolean>;
  getInfo: () => Promise<{ isDesktop: boolean; platform: string; dataDir: string; port: number }>;
  notify?: (payload: { title: string; body: string; sessionId?: string; silent?: boolean }) => Promise<boolean>;
  reportBootPhase?: (phase: string, meta?: Record<string, unknown>) => Promise<void>;
  setTitleBarTheme?: (payload: { dark: boolean; symbolColor?: string }) => Promise<boolean>;
}

declare global {
  interface Window {
    oDesktop?: DesktopBridge;
  }
}

export interface RuntimeNodeInfo {
  sessionTransfer?: boolean;
  nodeId: string;
  name: string;
  kind: 'cloud' | 'local';
  os: string;
  arch: string;
  status: 'online' | 'offline' | 'busy';
  workspaceRoot: string;
  activeTaskIds: string[];
  capabilityEpoch: number;
  lastHeartbeatAt: string;
}

export const effortNames: Record<string, string> = {
  adaptive: '智能',
  '': '默认',
  none: '关闭',
  off: '关闭',
  minimal: '最低',
  low: '低',
  medium: '中',
  high: '高',
  xhigh: '极高',
  max: '最大',
};

export function effortChoices(levels?: string[]): string[] | undefined {
  if (!levels?.length) return undefined;
  const concrete = levels.filter((e) => e && e !== 'auto');
  return concrete.length > 0 ? concrete : undefined;
}

export function recommendedEffortForModel(model?: ModelOption): string {
  if (!model?.supportsReasoning) return '';
  const choices = effortChoices(model.limits?.efforts);
  if (!choices?.length) return '';
  if (model.effort && model.effort !== 'auto' && choices.includes(model.effort)) return model.effort;
  if (choices.includes('medium')) return 'medium';
  if (choices.includes('high')) return 'high';
  const nonOff = choices.filter((e) => e !== 'none' && e !== 'off');
  return nonOff[Math.floor(nonOff.length / 2)] ?? choices[0];
}

export interface ModelOption {
  id: string;
  displayName?: string;
  enabled: boolean;
  contextWindow: number;
  supportsVision: boolean;
  supportsReasoning?: boolean;
  maxTokens?: number;
  effort?: string;
  compressAt?: number;
  taskTokens?: number;
  limits?: { native?: number; deployed?: number; output?: number; vision?: boolean; reasoning?: boolean; efforts?: string[]; tools?: boolean };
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

export interface EnabledModelEntry {
  key: string;
  providerId: string;
  providerName: string;
  providerKind: ProviderItem['kind'];
  isDefaultProvider: boolean;
  model: ModelOption;
  isProviderDefaultModel: boolean;
}

/**
 * Single source of truth for building the ordered list of all enabled models across all providers.
 * Used identically by GlobalModelsOverview and the Chat Composer dropdown.
 */
export function buildOrderedEnabledModels(
  providers: ProviderItem[],
  modelOrder: string[],
): EnabledModelEntry[] {
  const entries: EnabledModelEntry[] = [];
  for (const p of providers) {
    const list =
      p.models?.length > 0
        ? p.models.filter((m) => m.enabled)
        : (p.enabledModels?.length ? p.enabledModels : [p.model]).map((id) => ({
            id,
            enabled: true,
            contextWindow: p.contextWindow || 128000,
            supportsVision: false,
          }));
    for (const m of list) {
      entries.push({
        key: `${p.id}::${m.id}`,
        providerId: p.id,
        providerName: p.name,
        providerKind: p.kind,
        isDefaultProvider: p.isDefault,
        model: m,
        isProviderDefaultModel: p.model === m.id,
      });
    }
  }

  const orderIndex = new Map(modelOrder.map((k, idx) => [k, idx]));
  return entries.sort((a, b) => {
    const ia = orderIndex.get(a.key);
    const ib = orderIndex.get(b.key);
    if (ia !== undefined && ib !== undefined) return ia - ib;
    if (ia !== undefined) return -1;
    if (ib !== undefined) return 1;
    if (a.isDefaultProvider !== b.isDefaultProvider) return a.isDefaultProvider ? -1 : 1;
    if (a.isProviderDefaultModel !== b.isProviderDefaultModel) return a.isProviderDefaultModel ? -1 : 1;
    return 0;
  });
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

export const permissionLabels: Record<PermissionProfile, string> = {
  workspace_auto: '工作区自动',
  full_auto: '完全免审',
  ask_every_time: '每次确认',
};

export const permissionDescriptions: Record<PermissionProfile, string> = {
  workspace_auto: '工作区内修改自动放行，命令与越界写入需确认',
  full_auto: '读写、命令与外部工具免确认自动执行',
  ask_every_time: '仅只读放行，写入与命令逐次确认',
};

export interface MessageAttachment {
  id: string;
  name: string;
  mimeType: string;
  size: number;
  kind: 'image' | 'file';
  relPath: string;
  dataUrl?: string;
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
  hasDedicatedKey?: boolean;
  usingSharedDeepSeekKey?: boolean;
  keyHint?: string;
}

export interface WebFetchPublicSettings {
  mode: 'auto' | 'deepseek' | 'direct';
  deepseekAvailable: boolean;
  deepseekBaseUrl: string;
}

export interface SubstratePluginInfo {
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
  transport: 'stdio' | 'http';
  command?: string;
  args?: string[];
  url?: string;
  hasSecrets: boolean;
  enabled: boolean;
  status: 'connected' | 'disconnected' | 'error';
  error?: string;
  tools: Array<{ name: string; registeredName: string; description: string }>;
  updatedAt: string;
}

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

export interface SteeringMessageView {
  id: string;
  sessionId: string;
  mode: 'steer' | 'follow_up';
  content: string;
  createdAt: string;
  consumedAt?: string;
  revision?: number;
  priority?: number;
  source?: 'user' | 'async';
}

export interface RunRecordView {
  generation?: { id: string; model: string; plugins: string[]; knowledge: { id: string; version: string }[] };
  id: string;
  sessionId: string;
  parentRunId?: string | null;
  status: RunStatus;
  stopReason?: string;
  budgetExhaustionReason?: string;
  userPrompt: string;
  usage: {
    steps: number;
    modelRequests: number;
    reasoningDecision?: { effort: string; reason: string };
    promptTokens: number;
    completionTokens: number;
    cachedPromptTokens: number;
    totalTokens: number;
    elapsedMs: number;
    consecutiveFailures: number;
    noProgressSteps: number;
  };
  createdAt: string;
  updatedAt: string;
  completedAt?: string;
}

export interface ToolInvocationView {
  id: string;
  runId: string;
  sessionId: string;
  turnId?: string;
  stepId?: string;
  branchId?: string;
  toolCallId: string;
  toolName: string;
  status: 'pending' | 'running' | 'done' | 'error' | 'denied' | 'interrupted';
  effectClass: string;
  summary?: string;
  resultArtifactPath?: string;
  error?: string;
  failureClass?: string;
  durationMs?: number;
  startedAt: string;
  finishedAt?: string;
}

export interface RunArtifactView {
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

export interface VerificationReportView {
  id: string;
  runId: string;
  sessionId: string;
  attempt: number;
  status: 'passed' | 'failed' | 'skipped' | 'unverifiable';
  summary: string;
  checks: Array<{
    id: string;
    name: string;
    kind: string;
    passed: boolean;
    summary: string;
    details?: string;
    durationMs: number;
  }>;
  createdAt: string;
}

export interface ContextRecoveryReport {
  policyId: string;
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

export interface StagedBranchToolView {
  id: string;
  branchId: string;
  sessionId: string;
  name: string;
  description: string;
  tier: 'L1_FRAGMENT' | 'L3_RELEASE';
  status: 'staged' | 'committed' | 'aborted';
  createdAt: string;
}

export interface StagedBranchAutomationView {
  id: string;
  branchId: string;
  sessionId: string;
  name: string;
  cronExpression: string;
  prompt: string;
  status: 'pending_commit' | 'committed' | 'aborted';
  createdAt: string;
}

export interface StagedBranchNoteView {
  id: string;
  branchId: string;
  sessionId: string;
  title: string;
  tags: string[];
  content: string;
  status: 'staged' | 'committed' | 'aborted';
  createdAt: string;
}

export interface BranchDetailView {
  recoveryIssue?: string;
  id: string;
  sessionId: string;
  parentBranchId: string;
  title: string;
  status: 'active' | 'committed' | 'aborted';
  summary?: string;
  createdAt: string;
  closedAt?: string;
  stagedTools: StagedBranchToolView[];
  stagedAutomations: StagedBranchAutomationView[];
  stagedNotes: StagedBranchNoteView[];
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

export async function previewSessionBranch(sessionId: string, branchId: string): Promise<BranchPreviewView> {
  const view = await apiFetch<BranchPreviewView>(
    `/api/v2/sessions/${encodeURIComponent(sessionId)}/branches/${encodeURIComponent(branchId)}/preview`,
    { cache: 'no-store' },
  );
  if (view.branchId !== branchId || !view.workspaceDiff || !view.abortDiff) throw new Error('分支预览无效，请重试');
  return view;
}

export interface AsyncTaskView {
  id: string;
  sessionId: string;
  branchId?: string | null;
  kind: 'command' | 'subagent' | 'timer';
  title: string;
  command?: string;
  role?: string;
  isDaemon: boolean;
  status: 'running' | 'completed' | 'failed' | 'killed' | 'interrupted';
  exitCode?: number;
  logRelPath?: string;
  resultSummary?: string;
  error?: string;
  createdAt: string;
  updatedAt: string;
  endedAt?: string;
}

export interface WorkspacePresetView {
  name: string;
  description: string;
  command: string;
  category?: string;
  async?: boolean;
  isDaemon?: boolean;
}

export interface CrystallizationCandidateView {
  id: string;
  workspaceHash: string;
  fingerprint: string;
  title: string;
  recommendedForm: 'preset_script' | 'skill' | 'l1_fragment' | 'l2_capsule';
  occurrences: number;
  sampleCommand?: string;
  toolSequence: string[];
  roi: {
    observations?: { baseline: number; preset: number };
    expectedReuses: number;
    baselineTokensPerUse: number;
    crystallizedTokensPerUse: number;
    netUtilityTokens: number;
  };
  status: 'proposed' | 'materialized' | 'dismissed';
  materializedTarget?: string;
  updatedAt: string;
}

export interface AcceptanceContractView {
  sessionId: string;
  goal: string;
  allowedPaths: string[];
  forbiddenPaths: string[];
  criteria: string[];
  requiredFiles: string[];
  verificationCommands: string[];
  browserCheck?: { url:string; expected:string[] };
  status: 'active' | 'satisfied' | 'violated';
  lastViolation?: string;
  updatedAt: string;
}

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
  description: string;
  author?: string;
  sourceDir: string;
  requires: string[];
  enabled: boolean;
  lifecycleState: 'mounted' | 'suspended' | 'unmounted';
  tools: string[];
  skills: Array<{ name: string; content: string; relPath: string }>;
  presets: WorkspacePresetView[];
  error?: string;
}

export interface ImmunityCardView {
  id: string;
  workspaceHash: string;
  toolName: string;
  commandPrefix?: string;
  errorPattern: string;
  failureClass: string;
  avoidAction: string;
  recommendedFix: string;
  confidence: number;
  hits: number;
  falsePositives: number;
  confirmations: number;
  status: 'candidate' | 'active' | 'deprecated';
  createdAt: string;
  updatedAt: string;
}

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
  usage?: {
    promptTokens: number;
    completionTokens: number;
    cachedPromptTokens: number;
    totalTokens: number;
  };
  createdAt: string;
}

export interface ToolPermissions {
  fsReadPaths: string[];
  fsWritePaths: string[];
  netHttpsHosts: string[];
  secretNames: string[];
  trustedCommands: string[];
  maxMemoryMb: number;
  timeoutMs: number;
}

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
  envConstraints?: { os?: string[]; requiredCapabilities?: string[]; runtimeKind?: string[] };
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
  reconnectCount?: number;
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
  | { type: 'capability_created'; capability: ToolItem }
  | { type: 'done'; message: ChatMessageItem; runStatus?: RunStatus; runId?: string }
  | { type: 'error'; error: string };

export async function streamChatTurn(
  sessionId: string,
  payload: {
    content: string;
    attachments?: MessageAttachment[];
    providerId?: string;
    model?: string;
    effort?: string;
    taskMode?: 'continue' | 'new';
  },
  onEvent: (ev: ChatStreamEvent) => void,
  signal?: AbortSignal,
): Promise<void> {
  return subscribeAuthSse(`/api/v2/sessions/${sessionId}/chat`, onEvent, {
    method: 'POST',
    body: JSON.stringify(payload),
    signal,
  });
}

export async function streamStepRewrite(
  sessionId: string,
  stepId: string,
  payload: { instruction?: string; restoreCheckpoint?: boolean },
  onEvent: (ev: ChatStreamEvent) => void,
  signal?: AbortSignal,
): Promise<void> {
  return subscribeAuthSse(`/api/v2/sessions/${sessionId}/steps/${encodeURIComponent(stepId)}/rewrite`, onEvent, {
    method: 'POST',
    body: JSON.stringify(payload),
    signal,
  });
}

export async function subscribeSessionStream(
  sessionId: string,
  onEvent: (ev: ChatStreamEvent) => void,
  signal?: AbortSignal,
  fromIndex = 0,
): Promise<void> {
  return subscribeAuthSse(`/api/v2/sessions/${sessionId}/stream?from=${fromIndex}`, onEvent, { signal });
}

// Re-export browser-safe frozen API contracts for Track 1 frontend consumers
export type * from '@harness/api-contracts';
