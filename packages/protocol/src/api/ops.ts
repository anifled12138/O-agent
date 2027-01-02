/**
 * Browser-safe Unattended Cloud Triggers, IM Notifications, Live Observability & Migration contracts (Phase 2 — Track 10).
 * Zero `node:*` imports allowed.
 */

/**
 * Primary notification channels prioritized by user:
 * - feishu: 飞书机器人 Webhook（含可选加签密钥）
 * - telegram: Telegram Bot API（Bot Token + Chat ID）
 * - wecom: 企业微信群机器人 / 微信推送 Webhook（WeCom Bot / 微信推送网关）
 * - webhook: 通用签名 JSON Webhook
 */
export type NotificationChannelKind = 'feishu' | 'telegram' | 'wecom' | 'webhook';

export type NotificationEventKind =
  | 'run_completed'
  | 'run_failed'
  | 'budget_exhausted'
  | 'approval_required'
  | 'question_required'
  | 'cron_failed';

export interface NotificationChannelView {
  id: string;
  name: string;
  kind: NotificationChannelKind;
  enabled: boolean;
  events: NotificationEventKind[];
  /** Non-secret display target (e.g. masked webhook host or Telegram chatId). */
  targetSummary: string;
  hasSecret: boolean;
  lastSentAt?: string;
  lastError?: string;
  createdAt: string;
  updatedAt: string;
}

export interface NotificationLogEntry {
  id: string;
  channelId: string;
  channelName: string;
  event: NotificationEventKind;
  status: 'sent' | 'failed';
  summary: string;
  error?: string;
  createdAt: string;
}

export type InboundTriggerKind = 'webhook' | 'github_webhook' | 'file_watch';

export interface InboundTriggerView {
  workflow?: { pluginId:string; name:string; moduleRevision:string };
  id: string;
  name: string;
  kind: InboundTriggerKind;
  enabled: boolean;
  workspaceDir?: string;
  sessionId?: string;
  promptTemplate: string;
  /** Public signed webhook path, e.g. `/hooks/<triggerId>` */
  webhookPath?: string;
  hasSecret: boolean;
  watchGlobs?: string[];
  debounceMs?: number;
  lastTriggeredAt?: string;
  triggerCount: number;
  createdAt: string;
  updatedAt: string;
}

export type SubprocessKind = 'browser' | 'lsp' | 'mcp' | 'async_task';

export interface SubprocessHealthItem {
  kind: SubprocessKind;
  id: string;
  label: string;
  sessionId?: string;
  status: 'running' | 'connected' | 'idle' | 'error';
  startedAt?: string;
  uptimeSec?: number;
  pid?: number;
  recyclable: boolean;
}

export interface ModelUsageBreakdownItem {
  providerId: string;
  model: string;
  runs: number;
  promptTokens: number;
  cachedPromptTokens: number;
  completionTokens: number;
  totalTokens: number;
  cacheHitRate: number;
}

export interface RuntimeOpsMetrics {
  generatedAt: string;
  uptimeSec: number;
  memoryMb: { rss: number; heapUsed: number };
  activeRuns: number;
  pendingApprovals: number;
  pendingQuestions: number;
  promptTokens24h: number;
  cachedPromptTokens24h: number;
  completionTokens24h: number;
  totalTokens24h: number;
  cacheHitRate24h: number;
  promptTokens7d: number;
  cachedPromptTokens7d: number;
  completionTokens7d: number;
  totalTokens7d: number;
  cacheHitRate7d: number;
  /** Last seven days by provider and model. Cache hits are a subset of prompt tokens. */
  usageByModel: ModelUsageBreakdownItem[];
  subprocesses: SubprocessHealthItem[];
}

export interface RuntimeLogEntry {
  id: string;
  timestamp: string;
  level: 'info' | 'warn' | 'error';
  module: string;
  message: string;
  meta?: Record<string, unknown>;
}

export interface BackupExportSummary {
  backupId: string;
  createdAt: string;
  archivePath: string;
  sizeBytes: number;
  engineVersion: string;
  filesCount: number;
  sha256: string;
  verified: boolean;
}

export interface VaultRotateResult {
  ok: boolean;
  rotatedCount: number;
  skippedCount: number;
  verifiedAt: string;
}
