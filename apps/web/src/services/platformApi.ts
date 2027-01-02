import type {
  BackupExportSummary,
  InboundTriggerKind,
  InboundTriggerView,
  MountedUiPanelView,
  NotificationChannelKind,
  NotificationChannelView,
  NotificationEventKind,
  NotificationLogEntry,
  PluginBundleLifecycleSummary,
  PluginVersionRetentionPolicy, PluginVersionRetentionUpdate, PluginVersionDeprecation,
  PluginVersionPruneOptions, PluginVersionPruneResult,
  PluginKvItem,
  PluginPublicSettingsView,
  PluginUpgradePreview,
  RuntimeLogEntry,
  RuntimeOpsMetrics,
  SubprocessKind,
  UiPanelTicketResponse,
  VaultRotateResult,
} from '@harness/api-contracts';
import { apiFetch, fetchDomain, getDomain, subscribeAuthSse, type DomainResult } from './httpClient';

/* ============================================================================
 * Track 8 — Dynamic UI Plugin Host API
 * ========================================================================== */

export const uiPluginsApi = {
  async listPanels(): Promise<DomainResult<{ epoch: number; panels: MountedUiPanelView[] }>> {
    return fetchDomain(
      async () => {
        const res = await apiFetch<{ epoch: number; panels: MountedUiPanelView[] }>('/api/v2/ui-panels');
        return { epoch: res.epoch ?? 0, panels: res.panels ?? [] };
      },
      { epoch: 0, panels: [] },
    );
  },

  subscribePanelEvents(
    onUpdate: (event: { epoch: number; panels?: MountedUiPanelView[] }) => void,
    signal: AbortSignal,
  ): Promise<void> {
    return subscribeAuthSse('/api/v2/ui-panels/events', onUpdate, { signal });
  },

  async mintTicket(pluginId: string, panelId: string): Promise<UiPanelTicketResponse> {
    return apiFetch<UiPanelTicketResponse>(
      `/api/v2/ui-panels/${encodeURIComponent(pluginId)}/${encodeURIComponent(panelId)}/ticket`,
      { method: 'POST', body: JSON.stringify({}) },
    );
  },

  async invokeTool(
    pluginId: string,
    toolName: string,
    args: Record<string, unknown> = {},
    sessionId?: string | null,
    panelId?: string,
  ): Promise<{ ok: boolean; output: unknown; summary?: string }> {
    return apiFetch<{ ok: boolean; output: unknown; summary?: string }>(
      `/api/v2/ui-panels/${encodeURIComponent(pluginId)}/invoke/${encodeURIComponent(toolName)}`,
      {
        method: 'POST',
        headers: panelId ? { 'X-O-Agent-Panel-Id': panelId } : undefined,
        body: JSON.stringify({ sessionId: sessionId ?? undefined, args, ...(panelId ? { panelId } : {}) }),
      },
    );
  },

  async kvGet(pluginId: string, key: string, panelId?: string): Promise<PluginKvItem | null> {
    const res = await apiFetch<{ item: PluginKvItem | null }>(
      `/api/v2/ui-panels/${encodeURIComponent(pluginId)}/kv/${encodeURIComponent(key)}`,
      panelId ? { headers: { 'X-O-Agent-Panel-Id': panelId } } : undefined,
    );
    return res.item ?? null;
  },

  async kvSet(pluginId: string, key: string, value: unknown, panelId?: string): Promise<PluginKvItem> {
    const res = await apiFetch<{ item: PluginKvItem }>(
      `/api/v2/ui-panels/${encodeURIComponent(pluginId)}/kv/${encodeURIComponent(key)}`,
      {
        method: 'PUT',
        headers: panelId ? { 'X-O-Agent-Panel-Id': panelId } : undefined,
        body: JSON.stringify({ value, ...(panelId ? { panelId } : {}) }),
      },
    );
    return res.item;
  },

  async kvDelete(pluginId: string, key: string, panelId?: string): Promise<boolean> {
    const res = await apiFetch<{ ok: boolean }>(
      `/api/v2/ui-panels/${encodeURIComponent(pluginId)}/kv/${encodeURIComponent(key)}`,
      {
        method: 'DELETE',
        headers: panelId ? { 'X-O-Agent-Panel-Id': panelId } : undefined,
      },
    );
    return Boolean(res.ok);
  },
};

/* ============================================================================
 * Track 9 — Plugin Bundle Full Lifecycle, Version Governance & Settings API
 * ========================================================================== */

export const pluginLifecycleApi = {
  async getRetentionPolicy() {
    return (await apiFetch<{ policy: PluginVersionRetentionPolicy }>('/api/v2/plugin-bundles/retention-policy')).policy;
  },
  async updateRetentionPolicy(patch: PluginVersionRetentionUpdate) {
    return (await apiFetch<{ policy: PluginVersionRetentionPolicy }>('/api/v2/plugin-bundles/retention-policy',
      { method: 'PUT', body: JSON.stringify(patch) })).policy;
  },
  async dismissRetentionAlert(id: string) {
    return (await apiFetch<{ policy: PluginVersionRetentionPolicy }>(`/api/v2/plugin-bundles/${encodeURIComponent(id)}/retention-dismiss`,
      { method: 'POST' })).policy;
  },
  async deprecateVersion(id: string, version: string, options: PluginVersionDeprecation = {}) {
    return apiFetch<{ summary: PluginBundleLifecycleSummary }>(`/api/v2/plugin-bundles/${encodeURIComponent(id)}/versions/${encodeURIComponent(version)}/deprecate`,
      { method: 'POST', body: JSON.stringify(options) });
  },
  async restoreVersion(id: string, version: string) {
    return apiFetch<{ summary: PluginBundleLifecycleSummary }>(`/api/v2/plugin-bundles/${encodeURIComponent(id)}/versions/${encodeURIComponent(version)}/restore`,
      { method: 'POST' });
  },
  async deleteVersion(id: string, version: string) {
    return apiFetch<{ summary: PluginBundleLifecycleSummary | null; reclaimedBytes: number }>(`/api/v2/plugin-bundles/${encodeURIComponent(id)}/versions/${encodeURIComponent(version)}`,
      { method: 'DELETE' });
  },
  async pruneVersions(options: PluginVersionPruneOptions) {
    return apiFetch<PluginVersionPruneResult & { items: PluginBundleLifecycleSummary[] }>('/api/v2/plugin-bundles/prune',
      { method: 'POST', body: JSON.stringify(options) });
  },
  async listLifecycles(): Promise<DomainResult<PluginBundleLifecycleSummary[]>> {
    return fetchDomain(
      async () => {
        const res = await apiFetch<{ items: PluginBundleLifecycleSummary[] }>('/api/v2/plugin-bundles/lifecycle');
        return res.items ?? [];
      },
      [],
    );
  },

  async previewUpgrade(bundle: Record<string, unknown>): Promise<PluginUpgradePreview> {
    const res = await apiFetch<{ preview: PluginUpgradePreview }>('/api/v2/plugin-bundles/preview-upgrade', {
      method: 'POST',
      body: JSON.stringify({ bundle }),
    });
    return res.preview;
  },

  async installVersion(
    bundle: Record<string, unknown>,
    approveEscalation = false,
  ): Promise<{ status: 'active' | 'pending_approval'; preview?: PluginUpgradePreview }> {
    return apiFetch<{ status: 'active' | 'pending_approval'; preview?: PluginUpgradePreview }>(
      '/api/v2/plugin-bundles/install-version',
      { method: 'POST', body: JSON.stringify({ bundle, approveEscalation }) },
    );
  },

  async approveUpgrade(pluginId: string, version: string): Promise<void> {
    await apiFetch(`/api/v2/plugin-bundles/${encodeURIComponent(pluginId)}/approve-upgrade`, {
      method: 'POST',
      body: JSON.stringify({ version }),
    });
  },

  async rejectUpgrade(pluginId: string, version: string): Promise<void> {
    await apiFetch(`/api/v2/plugin-bundles/${encodeURIComponent(pluginId)}/reject-upgrade`, {
      method: 'POST',
      body: JSON.stringify({ version }),
    });
  },

  async rollback(pluginId: string, version: string): Promise<void> {
    await apiFetch(`/api/v2/plugin-bundles/${encodeURIComponent(pluginId)}/rollback`, {
      method: 'POST',
      body: JSON.stringify({ version }),
    });
  },

  async getSettings(pluginId: string): Promise<DomainResult<PluginPublicSettingsView | null>> {
    return fetchDomain(async () => {
      const res = await apiFetch<{ settings: PluginPublicSettingsView }>(
        `/api/v2/plugin-bundles/${encodeURIComponent(pluginId)}/settings`,
      );
      return res.settings;
    }, null);
  },

  async saveSettings(
    pluginId: string,
    values: Record<string, string | number | boolean>,
    secrets?: Record<string, string | null>,
  ): Promise<PluginPublicSettingsView> {
    const res = await apiFetch<{ settings: PluginPublicSettingsView }>(
      `/api/v2/plugin-bundles/${encodeURIComponent(pluginId)}/settings`,
      { method: 'PUT', body: JSON.stringify({ values, secrets }) },
    );
    const saved = res.settings;
    if (saved.pluginId !== pluginId ||
        Object.entries(values).some(([key, value]) => saved.values[key] !== value) ||
        Object.entries(secrets ?? {}).some(([key, value]) => Boolean(saved.secretHints[key]?.configured) !== (value !== null))) {
      throw new Error('插件配置回读不一致');
    }
    return saved;
  },

  async purgeData(pluginId: string): Promise<void> {
    await apiFetch(`/api/v2/plugin-bundles/${encodeURIComponent(pluginId)}/data`, { method: 'DELETE' });
  },

  async uninstall(pluginId: string): Promise<void> {
    await apiFetch(`/api/v2/plugin-bundles/${encodeURIComponent(pluginId)}`, { method: 'DELETE' });
  },

  async migrateLegacyTools(): Promise<{ ok: boolean; migrated: number; skipped: number }> {
    return apiFetch<{ ok: boolean; migrated: number; skipped: number }>(
      '/api/v2/plugin-bundles/migrate-legacy-tools',
      { method: 'POST', body: JSON.stringify({}) },
    );
  },

  async getBundleSource(pluginId: string): Promise<{ files: Record<string, string> }> {
    return apiFetch<{ files: Record<string, string> }>(
      `/api/v2/plugin-bundles/${encodeURIComponent(pluginId)}/source`,
    );
  },
};

/* ============================================================================
 * Track 10 — Unattended Cloud Triggers, IM Notifications, Observability & Backup API
 * ========================================================================== */

export interface SaveNotificationChannelInput {
  id?: string;
  name: string;
  kind: NotificationChannelKind;
  enabled?: boolean;
  events: NotificationEventKind[];
  webhookUrl?: string;
  secret?: string;
  botToken?: string;
  chatId?: string;
  callbackBaseUrl?: string;
}

export interface SaveInboundTriggerInput {
  workflow?: InboundTriggerView['workflow'];
  id?: string;
  name: string;
  kind: InboundTriggerKind;
  enabled?: boolean;
  workspaceDir?: string;
  sessionId?: string;
  promptTemplate: string;
  secret?: string;
  watchGlobs?: string[];
  debounceMs?: number;
}

export interface V5Diagnostics {
  storage?: { journalMode: string; pageSizeBytes: number; pageCount: number; estimatedBytes: number; walActive: boolean };
  goalPromises?: { active: number; healthy: number; degraded: number };
  activeRuns?: { total: number; staleCount: number; staleRunIds: string[] };
  evolutionInboxPending: number;
  immunityCards: { active: number; candidate: number; deprecated: number };
  compactionCheckpoints: { count: number; totalBytes: number; maxBytes: number };
  pluginBindings: { systemOverrides: number; degradedPlugins: number };
  recentHookErrors: { total: number; topFingerprints: { message: string; count: number; latestAt: string }[] };
  unavailableTables: string[];
  warnings: string[];
}

export interface HeartbeatConfig {
  enabled: boolean;
  intervalMinutes: number;
  activeHoursEnabled: boolean;
  activeStart: string;
  activeEnd: string;
  timezone?: string;
  suppressOk: boolean;
  autoConsolidateMemory: boolean;
  workspaceDir?: string;
}

export interface HeartbeatRun {
  id: string;
  triggeredBy: 'manual' | 'scheduled';
  outcome: 'outside_active_hours' | 'ok_skipped' | 'ok' | 'alert' | 'error';
  suppressed: boolean;
  summary: string;
  error: string | null;
  tokensUsed: number;
  durationMs: number;
  createdAt: string;
}

export interface HeartbeatState {
  config: HeartbeatConfig;
  checklist: string;
  checklistPath: string;
  workspaceChecklistPath: string | null;
  running: boolean;
  nextRunAt: string | null;
  runs: HeartbeatRun[];
}

const heartbeatPath = '/api/v2/ops/heartbeat';
const readHeartbeat = () => apiFetch<HeartbeatState>(heartbeatPath);

export const heartbeatApi = {
  getState: readHeartbeat,

  async updateConfig(patch: Partial<HeartbeatConfig>) {
    // PUT replaces the configuration, including fields outside the editor.
    const config = { ...(await readHeartbeat()).config, ...patch };
    await apiFetch(heartbeatPath, { method: 'PUT', body: JSON.stringify(config) });
    const state = await readHeartbeat();
    if ((Object.keys(config) as (keyof HeartbeatConfig)[]).some(key => state.config[key] !== config[key])) {
      throw new Error('心跳配置回读不一致，请核对后重试');
    }
    return state;
  },

  async saveChecklist(content: string) {
    const saved = await apiFetch<{ checklistPath: string; content: string }>(heartbeatPath + '/checklist', {
      method: 'PUT', body: JSON.stringify({ content }),
    });
    const state = await readHeartbeat();
    if (state.checklistPath !== saved.checklistPath || state.checklist !== content) {
      throw new Error('心跳清单回读不一致，请核对后重试');
    }
    return state;
  },

  async runNow() {
    const result = await apiFetch<{ run: HeartbeatRun }>(heartbeatPath + '/run', { method: 'POST' });
    const state = await readHeartbeat();
    const run = state.runs.find(item => item.id === result.run.id && item.triggeredBy === 'manual');
    if (!run || run.outcome !== result.run.outcome) throw new Error('未能核实本次手动巡检记录');
    return { state, run };
  },
};

export interface GoalPromise {
  id: string;
  sessionId: string;
  goalSummary: string;
  checkKind: 'file_exists' | 'file_contains' | 'capability_active' | 'extension_active';
  checkTarget: string;
  expectedValue: string | null;
  runtimeVersion: string | null;
  status: 'active' | 'healthy' | 'degraded' | 'cancelled';
  lastCheckedAt: string | null;
  lastResult: string | null;
  undoHint: string | null;
  createdAt: string;
  updatedAt: string;
}

const promisesPath = '/api/v2/ops/promises';

export const promisesApi = {
  async list(status?: GoalPromise['status']) {
    const { promises } = await apiFetch<{ promises: GoalPromise[] }>(promisesPath);
    // The ledger route filters by session only.
    return status ? promises.filter(row => row.status === status) : promises;
  },

  async cancel(id: string) {
    await apiFetch<{ promise: GoalPromise }>(promisesPath + '/' + encodeURIComponent(id) + '/cancel', { method: 'POST' });
    const rows = await promisesApi.list();
    if (!rows.some(row => row.id === id && row.status === 'cancelled')) {
      throw new Error('未能核实承诺已取消');
    }
    return rows;
  },
};

export interface CasStorageStats {
  objectCount: number;
  totalBytes: number;
  orphanTempCount: number;
  orphanTempBytes: number;
}

export interface CasPruneResult {
  ok: true;
  removedCount: number;
  freedBytes: number;
  stats: CasStorageStats;
}

export interface ProfileImportWarning {
  kind: 'plugin' | 'tool' | 'note' | 'automation' | 'mcp';
  name: string;
  reason: string;
}

export interface ProfileImportResult {
  ok: true;
  appliedPlugins: number;
  importedTools: number;
  importedNotes: number;
  importedAutomations: number;
  skippedCount: number;
  warnings: ProfileImportWarning[];
}

export interface DeclarativeProfileExportResponse {
  ok: true;
  profile: Record<string, unknown>;
}

export const opsApi = {
  exportProfile() {
    return apiFetch<DeclarativeProfileExportResponse>('/api/v2/profile/export');
  },
  importProfile(payload: unknown) {
    return apiFetch<ProfileImportResult>('/api/v2/profile/import', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  },
  getCasStats() {
    return fetchDomain(async () => (await apiFetch<{ stats: CasStorageStats }>('/api/v2/ops/cas-stats')).stats, null);
  },
  pruneCasTemps(minAgeMs?: number) {
    return apiFetch<CasPruneResult>('/api/v2/ops/cas/prune-temps', {
      method: 'POST',
      body: JSON.stringify(minAgeMs === undefined ? {} : { minAgeMs }),
    });
  },
  getV5Diagnostics() {
    return fetchDomain(() => apiFetch<V5Diagnostics>('/api/v2/ops/v5-diagnostics'), null);
  },
  reconcileEvolution() {
    return apiFetch<{ pendingHumanApprovalCount: number }>('/api/v2/evolution/reconcile', { method: 'POST' });
  },
  async listChannels(): Promise<DomainResult<NotificationChannelView[]>> {
    return fetchDomain(
      async () => {
        const res = await apiFetch<{ channels: NotificationChannelView[] }>('/api/v2/ops/channels');
        return res.channels ?? [];
      },
      [],
    );
  },

  async saveChannel(input: SaveNotificationChannelInput): Promise<NotificationChannelView> {
    const url = input.id ? `/api/v2/ops/channels/${encodeURIComponent(input.id)}` : '/api/v2/ops/channels';
    const res = await apiFetch<{ channel: NotificationChannelView }>(url, {
      method: input.id ? 'PATCH' : 'POST',
      body: JSON.stringify(input),
    });
    return res.channel;
  },

  async toggleChannel(id: string, enabled: boolean): Promise<void> {
    await apiFetch(`/api/v2/ops/channels/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify({ enabled }),
    });
  },

  async deleteChannel(id: string): Promise<void> {
    await apiFetch(`/api/v2/ops/channels/${encodeURIComponent(id)}`, { method: 'DELETE' });
  },

  async testChannel(id: string): Promise<{ ok: boolean; error?: string }> {
    return apiFetch<{ ok: boolean; error?: string }>(`/api/v2/ops/channels/${encodeURIComponent(id)}/test`, {
      method: 'POST',
      body: JSON.stringify({}),
    });
  },

  async listNotificationLogs(): Promise<DomainResult<NotificationLogEntry[]>> {
    return fetchDomain(
      async () => {
        const res = await apiFetch<{ logs: NotificationLogEntry[] }>('/api/v2/ops/notifications/logs');
        return res.logs ?? [];
      },
      [],
    );
  },

  async listTriggers(): Promise<DomainResult<InboundTriggerView[]>> {
    return fetchDomain(
      async () => {
        const res = await apiFetch<{ triggers: InboundTriggerView[] }>('/api/v2/ops/triggers');
        return res.triggers ?? [];
      },
      [],
    );
  },

  async saveTrigger(input: SaveInboundTriggerInput): Promise<{ trigger: InboundTriggerView; generatedSecret?: string }> {
    const url = input.id ? `/api/v2/ops/triggers/${encodeURIComponent(input.id)}` : '/api/v2/ops/triggers';
    return apiFetch<{ trigger: InboundTriggerView; generatedSecret?: string }>(url, {
      method: input.id ? 'PATCH' : 'POST',
      body: JSON.stringify(input),
    });
  },

  async toggleTrigger(id: string, enabled: boolean): Promise<void> {
    await apiFetch(`/api/v2/ops/triggers/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify({ enabled }),
    });
  },

  async deleteTrigger(id: string): Promise<void> {
    await apiFetch(`/api/v2/ops/triggers/${encodeURIComponent(id)}`, { method: 'DELETE' });
  },

  async getMetrics(): Promise<DomainResult<RuntimeOpsMetrics | null>> {
    return getDomain<RuntimeOpsMetrics>('/api/v2/ops/metrics');
  },

  async getLogs(level?: string, moduleName?: string): Promise<DomainResult<RuntimeLogEntry[]>> {
    const params = new URLSearchParams();
    if (level && level !== 'all') params.set('level', level);
    if (moduleName?.trim()) params.set('module', moduleName.trim());
    const qs = params.toString() ? `?${params.toString()}` : '';
    return fetchDomain(
      async () => {
        const res = await apiFetch<{ logs: RuntimeLogEntry[] }>(`/api/v2/ops/logs${qs}`);
        return res.logs ?? [];
      },
      [],
    );
  },

  async recycleSubprocess(kind: SubprocessKind, id: string): Promise<{ ok: boolean; message: string }> {
    const res = await apiFetch<{ ok: boolean; message?: string }>(
      `/api/v2/ops/subprocesses/${encodeURIComponent(kind)}/${encodeURIComponent(id)}/recycle`,
      { method: 'POST', body: JSON.stringify({}) },
    );
    return { ok: Boolean(res.ok), message: res.message ?? (res.ok ? `已回收 ${kind} 进程` : `未能回收 ${kind} 进程`) };
  },

  async listBackups(): Promise<DomainResult<BackupExportSummary[]>> {
    return fetchDomain(
      async () => {
        const res = await apiFetch<{ backups: BackupExportSummary[] }>('/api/v2/ops/backups');
        return res.backups ?? [];
      },
      [],
    );
  },

  async exportBackup(): Promise<BackupExportSummary> {
    const res = await apiFetch<{ backup: BackupExportSummary }>('/api/v2/ops/backup/export', {
      method: 'POST',
      body: JSON.stringify({}),
    });
    return res.backup;
  },

  async verifyBackup(backupId: string): Promise<{ ok: boolean; verifiedFiles: number; error?: string }> {
    const res = await apiFetch<{
      ok?: boolean;
      verified?: boolean;
      verifiedFiles?: number;
      backup?: BackupExportSummary;
      error?: string;
    }>('/api/v2/ops/backup/verify', {
      method: 'POST',
      body: JSON.stringify({ backupId }),
    });
    return {
      ok: Boolean(res.ok ?? res.verified),
      verifiedFiles: res.verifiedFiles ?? res.backup?.filesCount ?? 0,
      error: res.error,
    };
  },

  async rotateVault(): Promise<VaultRotateResult> {
    return apiFetch<VaultRotateResult>('/api/v2/ops/vault/rotate', {
      method: 'POST',
      body: JSON.stringify({}),
    });
  },
};

export interface RuntimeStrategyDescriptorView {
  id: string;
  name: string;
  description: string;
  capabilities?: {
    streaming?: boolean;
    parallelNodes?: boolean;
    externalWorker?: boolean;
  };
}

export interface RuntimeStrategiesSnapshot {
  defaultStrategyId: string;
  strategies: RuntimeStrategyDescriptorView[];
}

export const runtimeStrategiesApi = {
  async list(): Promise<DomainResult<RuntimeStrategiesSnapshot | null>> {
    return getDomain<RuntimeStrategiesSnapshot>('/api/v2/runtime-strategies');
  },

  async setDefault(strategyId: string): Promise<RuntimeStrategiesSnapshot> {
    const res = await apiFetch<{ ok: boolean } & RuntimeStrategiesSnapshot>('/api/v2/runtime-strategies/default', {
      method: 'PUT',
      body: JSON.stringify({ strategyId }),
    });
    if (!res.ok || res.defaultStrategyId !== strategyId) throw new Error('运行时策略未生效');
    return {
      defaultStrategyId: res.defaultStrategyId,
      strategies: res.strategies,
    };
  },
};

export interface ApprovalSettingsView {
  protectVaultFiles: boolean;
}

export const approvalSettingsApi = {
  async get(): Promise<DomainResult<ApprovalSettingsView | null>> {
    return getDomain<ApprovalSettingsView>('/api/v2/settings/approval');
  },

  async update(patch: ApprovalSettingsView): Promise<ApprovalSettingsView> {
    const saved = await apiFetch<ApprovalSettingsView>('/api/v2/settings/approval', {
      method: 'PUT', body: JSON.stringify(patch),
    });
    if (saved.protectVaultFiles !== patch.protectVaultFiles) throw new Error('审批设置回读不一致');
    return saved;
  },
};

export interface DesktopNotificationSettingsView {
  notifyOnTaskComplete: boolean;
  notifyOnAskUser: boolean;
  notifySound: boolean;
}

export const notificationSettingsApi = {
  async get(): Promise<DomainResult<DesktopNotificationSettingsView | null>> {
    return getDomain<DesktopNotificationSettingsView>('/api/v2/settings/notifications');
  },

  async update(patch: Partial<DesktopNotificationSettingsView>): Promise<DesktopNotificationSettingsView> {
    const saved = await apiFetch<DesktopNotificationSettingsView>('/api/v2/settings/notifications', {
      method: 'PUT',
      body: JSON.stringify(patch),
    });
    for (const [key, value] of Object.entries(patch)) {
      if (value !== undefined && saved[key as keyof DesktopNotificationSettingsView] !== value) {
        throw new Error('通知设置回读不一致');
      }
    }
    return saved;
  },
};
