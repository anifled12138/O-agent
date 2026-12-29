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
  PluginKvItem,
  PluginPublicSettingsView,
  PluginUpgradePreview,
  RuntimeLogEntry,
  RuntimeOpsMetrics,
  SubprocessKind,
  UiPanelTicketResponse,
  VaultRotateResult,
} from '@harness/api-contracts';
import { apiFetch, getAuthToken } from '../api';
import { isContractMockEnabled } from './contractMock';
import type { DataSourceKind, DomainResult } from './workbenchApi';
import { platformPreviewStore } from './platformMock';

async function fetchPlatformWithFallback<T>(
  fetcher: () => Promise<T>,
  previewFactory: () => T,
  emptyFallback: T,
): Promise<DomainResult<T>> {
  if (isContractMockEnabled()) {
    return { data: previewFactory(), source: 'contract_preview' };
  }
  try {
    const data = await fetcher();
    return { data, source: 'live' };
  } catch (err) {
    const msg = err instanceof Error ? err.message : '';
    if (msg.includes('Bearer required') || msg.includes('401') || msg.includes('Unauthorized')) {
      return { data: emptyFallback, source: 'auth_required' };
    }
    if (msg.includes('404') || msg.includes('Not Found')) {
      return { data: emptyFallback, source: 'unavailable' };
    }
    throw err;
  }
}

/* ============================================================================
 * Track 8 — Dynamic UI Plugin Host API
 * ========================================================================== */

export const uiPluginsApi = {
  async listPanels(): Promise<DomainResult<{ epoch: number; panels: MountedUiPanelView[] }>> {
    return fetchPlatformWithFallback(
      async () => {
        const res = await apiFetch<{ epoch: number; panels: MountedUiPanelView[] }>('/api/v2/ui-panels');
        return { epoch: res.epoch ?? 0, panels: res.panels ?? [] };
      },
      () => ({ epoch: 1, panels: [...platformPreviewStore.panels] }),
      { epoch: 0, panels: [] },
    );
  },

  /**
   * Subscribes to live `plugin_ui_changed` SSE pushes (`GET /api/v2/ui-panels/events`).
   * Uses fetch streaming so Bearer token headers work identically on Electron Desktop & Linux Cloud.
   */
  subscribePanelEvents(onUpdate: (payload: { epoch: number; panels?: MountedUiPanelView[] }) => void): () => void {
    if (isContractMockEnabled()) return () => {};
    let stopped = false;
    let ctrl: AbortController | null = null;
    let timer: ReturnType<typeof setTimeout> | null = null;

    const connect = async () => {
      if (stopped) return;
      ctrl = new AbortController();
      try {
        const token = getAuthToken();
        const headers: Record<string, string> = { Accept: 'text/event-stream' };
        if (token) headers.Authorization = `Bearer ${token}`;
        const res = await fetch('/api/v2/ui-panels/events', { headers, signal: ctrl.signal });
        if (!res.ok || !res.body) {
          // 404 before Track 8B backend merges — stop retrying silently
          if (res.status === 404 || res.status === 401) return;
          throw new Error(`SSE HTTP ${res.status}`);
        }
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buf = '';
        while (!stopped) {
          const { value, done } = await reader.read();
          if (done) break;
          buf += decoder.decode(value, { stream: true });
          let idx: number;
          while ((idx = buf.indexOf('\n\n')) >= 0) {
            const frame = buf.slice(0, idx);
            buf = buf.slice(idx + 2);
            const dataLine = frame
              .split(/\r?\n/)
              .filter((l) => l.startsWith('data:'))
              .map((l) => l.slice(5).trim())
              .join('\n');
            if (!dataLine) continue;
            try {
              const parsed = JSON.parse(dataLine) as { epoch: number; panels?: MountedUiPanelView[] };
              onUpdate(parsed);
            } catch {
              // ignore non-JSON heartbeat frames
            }
          }
        }
      } catch {
        if (!stopped) {
          timer = setTimeout(() => void connect(), 5000);
        }
      }
    };

    void connect();
    return () => {
      stopped = true;
      if (timer) clearTimeout(timer);
      ctrl?.abort();
    };
  },

  async mintTicket(pluginId: string, panelId: string): Promise<UiPanelTicketResponse> {
    if (isContractMockEnabled()) {
      return {
        ticket: `preview_${Date.now().toString(36)}`,
        entryUrl: 'about:srcdoc',
        expiresAt: new Date(Date.now() + 10 * 60_000).toISOString(),
        nonce: `nonce_${Math.random().toString(36).slice(2)}`,
      };
    }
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
    if (isContractMockEnabled()) {
      if (toolName === 'analyze_csv') {
        return {
          ok: true,
          summary: '已分析 sales_q4.csv（3 列，检出 4 处异常值）',
          output: {
            rows: [
              { col: 'revenue_usd', mean: '4,820.5', outliers: 2 },
              { col: 'discount_pct', mean: '11.4%', outliers: 1 },
              { col: 'latency_ms', mean: '142', outliers: 1 },
            ],
          },
        };
      }
      return {
        ok: true,
        summary: `已执行插件工具 ${toolName}（契约预览）`,
        output: { refreshedAt: new Date().toISOString(), args },
      };
    }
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
    if (isContractMockEnabled()) {
      return platformPreviewStore.kv.get(pluginId)?.get(key) ?? null;
    }
    const res = await apiFetch<{ item: PluginKvItem | null }>(
      `/api/v2/ui-panels/${encodeURIComponent(pluginId)}/kv/${encodeURIComponent(key)}`,
      panelId ? { headers: { 'X-O-Agent-Panel-Id': panelId } } : undefined,
    );
    return res.item ?? null;
  },

  async kvSet(pluginId: string, key: string, value: unknown, panelId?: string): Promise<PluginKvItem> {
    if (isContractMockEnabled()) {
      let map = platformPreviewStore.kv.get(pluginId);
      if (!map) {
        map = new Map();
        platformPreviewStore.kv.set(pluginId, map);
      }
      const item: PluginKvItem = {
        key,
        value,
        byteSize: JSON.stringify(value ?? null).length,
        updatedAt: new Date().toISOString(),
      };
      map.set(key, item);
      return item;
    }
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
    if (isContractMockEnabled()) {
      return platformPreviewStore.kv.get(pluginId)?.delete(key) ?? false;
    }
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
  async listLifecycles(): Promise<DomainResult<PluginBundleLifecycleSummary[]>> {
    return fetchPlatformWithFallback(
      async () => {
        const res = await apiFetch<{ items: PluginBundleLifecycleSummary[] }>('/api/v2/plugin-bundles/lifecycle');
        return res.items ?? [];
      },
      () => platformPreviewStore.lifecycles.map((x) => ({ ...x, versions: [...x.versions] })),
      [],
    );
  },

  async previewUpgrade(bundle: Record<string, unknown>): Promise<PluginUpgradePreview> {
    if (isContractMockEnabled()) {
      const m = (bundle.manifest ?? {}) as { id?: string; name?: string; version?: string };
      return {
        pluginId: m.id ?? 'ext.custom',
        pluginName: m.name ?? '自定义插件',
        currentVersion: '1.0.0',
        targetVersion: m.version ?? '1.1.0',
        compatible: true,
        requiresApproval: false,
        permissionDiff: {
          hasEscalation: false,
          addedFsReadPaths: [],
          addedFsWritePaths: [],
          addedNetHttpsHosts: [],
          addedSecretNames: [],
          tierUpgrades: [],
          addedUiPermissions: [],
          summary: '权限无扩张，可安全平滑升级。',
        },
      };
    }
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
    if (isContractMockEnabled()) {
      const m = (bundle.manifest ?? {}) as { id?: string; name?: string; version?: string };
      const id = m.id || `ext.bundle_${Date.now().toString(36)}`;
      const version = m.version || '1.0.0';
      const existing = platformPreviewStore.lifecycles.find((b) => b.id === id);
      if (existing) {
        existing.activeVersion = version;
        existing.versions.unshift({
          pluginId: id,
          version,
          digestSha256: 'preview00000000000000000000000000000000000000000000000000000000',
          status: 'active',
          installedAt: new Date().toISOString(),
          isActive: true,
        });
      } else {
        platformPreviewStore.lifecycles.unshift({
          id,
          name: m.name || id,
          activeVersion: version,
          compatible: true,
          versions: [
            {
              pluginId: id,
              version,
              digestSha256: 'preview00000000000000000000000000000000000000000000000000000000',
              status: 'active',
              installedAt: new Date().toISOString(),
              isActive: true,
            },
          ],
          hasSettingsSchema: false,
          kvBytesUsed: 0,
          kvQuotaBytes: 5 * 1024 * 1024,
        });
      }
      return { status: 'active' };
    }
    return apiFetch<{ status: 'active' | 'pending_approval'; preview?: PluginUpgradePreview }>(
      '/api/v2/plugin-bundles/install-version',
      { method: 'POST', body: JSON.stringify({ bundle, approveEscalation }) },
    );
  },

  async approveUpgrade(pluginId: string, version: string): Promise<void> {
    if (isContractMockEnabled()) {
      const target = platformPreviewStore.lifecycles.find((b) => b.id === pluginId);
      if (target) {
        target.activeVersion = version;
        target.pendingUpgrade = undefined;
        target.versions = target.versions.map((v) => ({
          ...v,
          isActive: v.version === version,
          status: v.version === version ? 'active' : 'archived',
        }));
      }
      return;
    }
    await apiFetch(`/api/v2/plugin-bundles/${encodeURIComponent(pluginId)}/approve-upgrade`, {
      method: 'POST',
      body: JSON.stringify({ version }),
    });
  },

  async rejectUpgrade(pluginId: string, version: string): Promise<void> {
    if (isContractMockEnabled()) {
      const target = platformPreviewStore.lifecycles.find((b) => b.id === pluginId);
      if (target) {
        target.pendingUpgrade = undefined;
        target.versions = target.versions.filter((v) => v.version !== version);
      }
      return;
    }
    await apiFetch(`/api/v2/plugin-bundles/${encodeURIComponent(pluginId)}/reject-upgrade`, {
      method: 'POST',
      body: JSON.stringify({ version }),
    });
  },

  async rollback(pluginId: string, version: string): Promise<void> {
    if (isContractMockEnabled()) {
      const target = platformPreviewStore.lifecycles.find((b) => b.id === pluginId);
      if (target) {
        target.activeVersion = version;
        target.versions = target.versions.map((v) => ({
          ...v,
          isActive: v.version === version,
          status: v.version === version ? 'active' : v.status === 'pending_approval' ? 'pending_approval' : 'archived',
        }));
      }
      return;
    }
    await apiFetch(`/api/v2/plugin-bundles/${encodeURIComponent(pluginId)}/rollback`, {
      method: 'POST',
      body: JSON.stringify({ version }),
    });
  },

  async getSettings(pluginId: string): Promise<PluginPublicSettingsView | null> {
    if (isContractMockEnabled()) {
      return platformPreviewStore.settings.get(pluginId) ?? null;
    }
    try {
      const res = await apiFetch<{ settings: PluginPublicSettingsView }>(
        `/api/v2/plugin-bundles/${encodeURIComponent(pluginId)}/settings`,
      );
      return res.settings;
    } catch {
      return null;
    }
  },

  async saveSettings(
    pluginId: string,
    values: Record<string, string | number | boolean>,
    secrets?: Record<string, string | null>,
  ): Promise<PluginPublicSettingsView> {
    if (isContractMockEnabled()) {
      const existing = platformPreviewStore.settings.get(pluginId);
      if (!existing) throw new Error('插件无设置 Schema');
      const nextHints = { ...existing.secretHints };
      for (const [k, v] of Object.entries(secrets ?? {})) {
        if (v === null) nextHints[k] = { configured: false };
        else if (v.trim()) nextHints[k] = { configured: true, hint: `${v.slice(0, 4)}••••${v.slice(-4)}` };
      }
      const next: PluginPublicSettingsView = {
        ...existing,
        values: { ...values },
        secretHints: nextHints,
        updatedAt: new Date().toISOString(),
      };
      platformPreviewStore.settings.set(pluginId, next);
      return next;
    }
    const res = await apiFetch<{ settings: PluginPublicSettingsView }>(
      `/api/v2/plugin-bundles/${encodeURIComponent(pluginId)}/settings`,
      { method: 'PUT', body: JSON.stringify({ values, secrets }) },
    );
    return res.settings;
  },

  async purgeData(pluginId: string): Promise<void> {
    if (isContractMockEnabled()) {
      platformPreviewStore.kv.delete(pluginId);
      const target = platformPreviewStore.lifecycles.find((b) => b.id === pluginId);
      if (target) target.kvBytesUsed = 0;
      return;
    }
    await apiFetch(`/api/v2/plugin-bundles/${encodeURIComponent(pluginId)}/data`, { method: 'DELETE' });
  },

  async uninstall(pluginId: string): Promise<void> {
    if (isContractMockEnabled()) {
      platformPreviewStore.kv.delete(pluginId);
      platformPreviewStore.settings.delete(pluginId);
      const idx = platformPreviewStore.lifecycles.findIndex((b) => b.id === pluginId);
      if (idx >= 0) platformPreviewStore.lifecycles.splice(idx, 1);
      return;
    }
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

export const opsApi = {
  async listChannels(): Promise<DomainResult<NotificationChannelView[]>> {
    return fetchPlatformWithFallback(
      async () => {
        const res = await apiFetch<{ channels: NotificationChannelView[] }>('/api/v2/ops/channels');
        return res.channels ?? [];
      },
      () => [...platformPreviewStore.channels],
      [],
    );
  },

  async saveChannel(input: SaveNotificationChannelInput): Promise<NotificationChannelView> {
    if (isContractMockEnabled()) {
      const now = new Date().toISOString();
      const targetSummary =
        input.kind === 'telegram'
          ? `Chat ID: ${input.chatId || '未填写'}`
          : (input.webhookUrl || '已配置 Webhook').replace(/^https?:\/\//, '').slice(0, 48);
      const record: NotificationChannelView = {
        id: input.id ?? `ch_${Date.now().toString(36)}`,
        name: input.name,
        kind: input.kind,
        enabled: input.enabled ?? true,
        events: input.events,
        targetSummary,
        hasSecret: Boolean(input.secret || input.botToken || input.webhookUrl),
        createdAt: now,
        updatedAt: now,
      };
      platformPreviewStore.channels.unshift(record);
      return record;
    }
    const url = input.id ? `/api/v2/ops/channels/${encodeURIComponent(input.id)}` : '/api/v2/ops/channels';
    const res = await apiFetch<{ channel: NotificationChannelView }>(url, {
      method: input.id ? 'PATCH' : 'POST',
      body: JSON.stringify(input),
    });
    return res.channel;
  },

  async toggleChannel(id: string, enabled: boolean): Promise<void> {
    if (isContractMockEnabled()) {
      const ch = platformPreviewStore.channels.find((c) => c.id === id);
      if (ch) ch.enabled = enabled;
      return;
    }
    await apiFetch(`/api/v2/ops/channels/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify({ enabled }),
    });
  },

  async deleteChannel(id: string): Promise<void> {
    if (isContractMockEnabled()) {
      platformPreviewStore.channels = platformPreviewStore.channels.filter((c) => c.id !== id);
      return;
    }
    await apiFetch(`/api/v2/ops/channels/${encodeURIComponent(id)}`, { method: 'DELETE' });
  },

  async testChannel(id: string): Promise<{ ok: boolean; error?: string }> {
    if (isContractMockEnabled()) {
      const ch = platformPreviewStore.channels.find((c) => c.id === id);
      const now = new Date().toISOString();
      if (ch) ch.lastSentAt = now;
      platformPreviewStore.notificationLogs.unshift({
        id: `nlog_${Date.now().toString(36)}`,
        channelId: id,
        channelName: ch?.name ?? id,
        event: 'run_completed',
        status: 'sent',
        summary: '契约预览测试消息发送成功',
        createdAt: now,
      });
      return { ok: true };
    }
    return apiFetch<{ ok: boolean; error?: string }>(`/api/v2/ops/channels/${encodeURIComponent(id)}/test`, {
      method: 'POST',
      body: JSON.stringify({}),
    });
  },

  async listNotificationLogs(): Promise<DomainResult<NotificationLogEntry[]>> {
    return fetchPlatformWithFallback(
      async () => {
        const res = await apiFetch<{ logs: NotificationLogEntry[] }>('/api/v2/ops/notifications/logs');
        return res.logs ?? [];
      },
      () => [...platformPreviewStore.notificationLogs],
      [],
    );
  },

  async listTriggers(): Promise<DomainResult<InboundTriggerView[]>> {
    return fetchPlatformWithFallback(
      async () => {
        const res = await apiFetch<{ triggers: InboundTriggerView[] }>('/api/v2/ops/triggers');
        return res.triggers ?? [];
      },
      () => [...platformPreviewStore.triggers],
      [],
    );
  },

  async saveTrigger(input: SaveInboundTriggerInput): Promise<{ trigger: InboundTriggerView; generatedSecret?: string }> {
    if (isContractMockEnabled()) {
      const id = input.id ?? `trg_${Date.now().toString(36)}`;
      const now = new Date().toISOString();
      const generatedSecret =
        input.kind !== 'file_watch' && !input.secret ? `whsec_preview_${Math.random().toString(36).slice(2, 14)}` : undefined;
      const trigger: InboundTriggerView = {
        id,
        name: input.name,
        kind: input.kind,
        enabled: input.enabled ?? true,
        workspaceDir: input.workspaceDir,
        promptTemplate: input.promptTemplate,
        webhookPath: input.kind !== 'file_watch' ? `/hooks/${id}` : undefined,
        hasSecret: Boolean(input.secret || generatedSecret),
        watchGlobs: input.watchGlobs,
        debounceMs: input.debounceMs,
        triggerCount: 0,
        createdAt: now,
        updatedAt: now,
      };
      platformPreviewStore.triggers.unshift(trigger);
      return { trigger, generatedSecret };
    }
    const url = input.id ? `/api/v2/ops/triggers/${encodeURIComponent(input.id)}` : '/api/v2/ops/triggers';
    return apiFetch<{ trigger: InboundTriggerView; generatedSecret?: string }>(url, {
      method: input.id ? 'PATCH' : 'POST',
      body: JSON.stringify(input),
    });
  },

  async toggleTrigger(id: string, enabled: boolean): Promise<void> {
    if (isContractMockEnabled()) {
      const t = platformPreviewStore.triggers.find((x) => x.id === id);
      if (t) t.enabled = enabled;
      return;
    }
    await apiFetch(`/api/v2/ops/triggers/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify({ enabled }),
    });
  },

  async deleteTrigger(id: string): Promise<void> {
    if (isContractMockEnabled()) {
      platformPreviewStore.triggers = platformPreviewStore.triggers.filter((x) => x.id !== id);
      return;
    }
    await apiFetch(`/api/v2/ops/triggers/${encodeURIComponent(id)}`, { method: 'DELETE' });
  },

  async getMetrics(): Promise<DomainResult<RuntimeOpsMetrics | null>> {
    return fetchPlatformWithFallback(
      () => apiFetch<RuntimeOpsMetrics>('/api/v2/ops/metrics'),
      () => platformPreviewStore.metrics(),
      null,
    );
  },

  async getLogs(level?: string, moduleName?: string): Promise<DomainResult<RuntimeLogEntry[]>> {
    const params = new URLSearchParams();
    if (level && level !== 'all') params.set('level', level);
    if (moduleName?.trim()) params.set('module', moduleName.trim());
    const qs = params.toString() ? `?${params.toString()}` : '';
    return fetchPlatformWithFallback(
      async () => {
        const res = await apiFetch<{ logs: RuntimeLogEntry[] }>(`/api/v2/ops/logs${qs}`);
        return res.logs ?? [];
      },
      () =>
        platformPreviewStore.logs.filter(
          (l) =>
            (!level || level === 'all' || l.level === level) &&
            (!moduleName?.trim() || l.module.toLowerCase().includes(moduleName.trim().toLowerCase())),
        ),
      [],
    );
  },

  async recycleSubprocess(kind: SubprocessKind, id: string): Promise<{ ok: boolean; message: string }> {
    if (isContractMockEnabled()) {
      return { ok: true, message: `已安全回收 ${kind} 进程 (${id})` };
    }
    const res = await apiFetch<{ ok: boolean; message?: string }>(
      `/api/v2/ops/subprocesses/${encodeURIComponent(kind)}/${encodeURIComponent(id)}/recycle`,
      { method: 'POST', body: JSON.stringify({}) },
    );
    return { ok: Boolean(res.ok), message: res.message ?? `已安全回收 ${kind} 进程` };
  },

  async listBackups(): Promise<DomainResult<BackupExportSummary[]>> {
    return fetchPlatformWithFallback(
      async () => {
        const res = await apiFetch<{ backups: BackupExportSummary[] }>('/api/v2/ops/backups');
        return res.backups ?? [];
      },
      () => [...platformPreviewStore.backups],
      [],
    );
  },

  async exportBackup(): Promise<BackupExportSummary> {
    if (isContractMockEnabled()) {
      const next: BackupExportSummary = {
        backupId: `bkp_${Date.now().toString(36)}`,
        createdAt: new Date().toISOString(),
        archivePath: `backups/o-agent-backup-${Date.now().toString(36)}`,
        sizeBytes: 18_910_000,
        engineVersion: '2.3.0',
        filesCount: 26,
        sha256: 'a81e7f3c90d441b8e2f6a9901d83c65e4120ab77c7d82a91e4f05518a20b34c9',
        verified: true,
      };
      platformPreviewStore.backups.unshift(next);
      return next;
    }
    const res = await apiFetch<{ backup: BackupExportSummary }>('/api/v2/ops/backup/export', {
      method: 'POST',
      body: JSON.stringify({}),
    });
    return res.backup;
  },

  async verifyBackup(backupId: string): Promise<{ ok: boolean; verifiedFiles: number; error?: string }> {
    if (isContractMockEnabled()) {
      return { ok: true, verifiedFiles: 26 };
    }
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
    if (isContractMockEnabled()) {
      return {
        ok: true,
        rotatedCount: 7,
        skippedCount: 2,
        verifiedAt: new Date().toISOString(),
      };
    }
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
    return fetchPlatformWithFallback(
      () => apiFetch<RuntimeStrategiesSnapshot>('/api/v2/runtime-strategies'),
      () => ({
        defaultStrategyId: 'linear',
        strategies: [
          {
            id: 'linear',
            name: '线性单循环运行时',
            description: '默认轻量单线工具循环，保护主对话 KV Cache 连续前缀。',
            capabilities: { streaming: true },
          },
          {
            id: 'dag',
            name: 'ReAct-DAG 并行状态图运行时',
            description: '按依赖边拆分多节点并行执行，失败时仅重跑最小失效闭包。',
            capabilities: { streaming: true, parallelNodes: true },
          },
        ],
      }),
      null,
    );
  },

  async setDefault(strategyId: string): Promise<RuntimeStrategiesSnapshot> {
    if (isContractMockEnabled()) {
      const current = await this.list();
      return {
        defaultStrategyId: strategyId,
        strategies: current.data?.strategies ?? [],
      };
    }
    const res = await apiFetch<{ ok: boolean } & RuntimeStrategiesSnapshot>('/api/v2/runtime-strategies/default', {
      method: 'PUT',
      body: JSON.stringify({ strategyId }),
    });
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
    return fetchPlatformWithFallback(
      async () => {
        const res = await apiFetch<{ protectVaultFiles?: boolean; settings?: ApprovalSettingsView }>(
          '/api/v2/settings/approval',
        );
        return res.settings ?? { protectVaultFiles: res.protectVaultFiles !== false };
      },
      () => ({ protectVaultFiles: true }),
      null,
    );
  },

  async update(patch: ApprovalSettingsView): Promise<ApprovalSettingsView> {
    if (isContractMockEnabled()) return patch;
    const res = await apiFetch<{ protectVaultFiles?: boolean; settings?: ApprovalSettingsView }>(
      '/api/v2/settings/approval',
      { method: 'PUT', body: JSON.stringify(patch) },
    );
    return res.settings ?? { protectVaultFiles: res.protectVaultFiles !== false };
  },
};

export type { DataSourceKind };
