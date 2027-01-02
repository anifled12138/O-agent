import { LoadStatus } from '../LoadStatus';
import { domainFailure, type DomainState } from '../../services/httpClient';
import type { ProfileImportWarning } from '../../services/platformApi';
import { useEffect, useRef, useState } from 'react';
import {
  Cloud,
  Laptop,
  Link2,
  Unlink,
  ExternalLink,
  Download,
  Upload,
  ShieldCheck,
  RefreshCw,
  CheckCircle2,
  AlertCircle,
  Loader2,
} from 'lucide-react';
import { apiFetch, type ChatSession, type CloudLinkStatus, type RuntimeNodeInfo } from '../../api';

export function CloudDevicesPane({
  runtimeKind,
  nodes,
  cloudLink,
  onRefresh,
  onPulledSession,
  onToast,
}: {
  runtimeKind: 'cloud' | 'local';
  nodes: RuntimeNodeInfo[];
  cloudLink: CloudLinkStatus | null;
  onRefresh: () => Promise<void>;
  onPulledSession: (sessionId: string) => void;
  onToast: (msg: string, err?: boolean) => void;
}) {
  const [cloudUrl, setCloudUrl] = useState(cloudLink?.cloudUrl || '');
  const [deviceName, setDeviceName] = useState(cloudLink?.deviceName || 'Windows 桌面端');
  const [token, setToken] = useState('');
  const [saving, setSaving] = useState(false);
  const [importWarnings, setImportWarnings] = useState<string[]>([]);
  const refreshTimer = useRef<number | undefined>(undefined);
  const mounted = useRef(false);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      window.clearTimeout(refreshTimer.current);
    };
  }, []);

  const [remoteSessions, setRemoteSessions] = useState<ChatSession[]>([]);
  const [loadingRemote, setLoadingRemote] = useState(false);
  const [pullingId, setPullingId] = useState<string | null>(null);
  const [auditFailure, setAuditFailure] = useState<DomainState>();
  const [auditInfo, setAuditInfo] = useState<{
    chain: { totalEvents: number; valid: boolean };
    stats: { totalTokens: number; totalCachedPromptTokens: number; cacheHitRate: number; totalEvents: number };
  } | null>(null);

  function loadAudit() {
    setAuditFailure(undefined);
    void apiFetch<{
      chain: { totalEvents: number; valid: boolean };
      stats: { totalTokens: number; totalCachedPromptTokens: number; cacheHitRate: number; totalEvents: number };
    }>('/api/v2/events?limit=1')
      .then((res) => setAuditInfo({ chain: res.chain, stats: res.stats }))
      .catch(err => setAuditFailure(domainFailure(err)));
  }

  useEffect(loadAudit, []);

  async function handleExportProfile() {
    try {
      const res = await apiFetch<{ profile: unknown }>('/api/v2/profile/export');
      const blob = new Blob([JSON.stringify(res.profile, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `o-agent-profile-${new Date().toISOString().slice(0, 10)}.json`;
      a.click();
      URL.revokeObjectURL(url);
      onToast('已导出不含密钥的声明式 Profile 配置包');
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), true);
    }
  }

  async function handleImportProfile(file: File) {
    setImportWarnings([]);
    try {
      const raw = await file.text();
      const profile = JSON.parse(raw) as unknown;
      const res = await apiFetch<{
        appliedPlugins: number;
        importedTools: number;
        importedNotes: number;
        importedAutomations: number;
        warnings?: string[] | ProfileImportWarning[];
      }>('/api/v2/profile/import', {
        method: 'POST',
        body: JSON.stringify({ profile }),
      });
      const warnings = (res.warnings ?? []).map(warning =>
        typeof warning === 'string' ? warning : `${warning.kind} / ${warning.name}：${warning.reason}`,
      );
      setImportWarnings(warnings);
      await onRefresh();
      onToast(
        `已导入 Profile（应用 ${res.appliedPlugins} 个插件、${res.importedTools} 个工具、${res.importedNotes} 条笔记、${res.importedAutomations} 个定时任务）` +
          (warnings.length > 0 ? `，有 ${warnings.length} 条警告` : ''),
        warnings.length > 0,
      );
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), true);
    }
  }

  useEffect(() => {
    if (cloudLink) {
      if (cloudLink.cloudUrl) setCloudUrl(cloudLink.cloudUrl);
      if (cloudLink.deviceName) setDeviceName(cloudLink.deviceName);
    }
  }, [cloudLink?.cloudUrl, cloudLink?.deviceName]);

  async function saveLink(enabled: boolean) {
    window.clearTimeout(refreshTimer.current);
    setSaving(true);
    try {
      const payload: Record<string, unknown> = {
        enabled,
        cloudUrl: cloudUrl.trim(),
        deviceName: deviceName.trim() || 'Windows 桌面端',
      };
      if (token.trim()) payload.token = token.trim();
      await apiFetch('/api/v2/cloud-link', {
        method: 'PUT',
        body: JSON.stringify(payload),
      });
      if (!mounted.current) return;
      setToken('');
      // Preserve the existing 700 ms follow-up while the cloud connection settles.
      refreshTimer.current = window.setTimeout(() => {
        void onRefresh().catch(err => onToast(err instanceof Error ? err.message : String(err), true));
      }, 700);
      await onRefresh();
      onToast(enabled ? '已保存配置并正在连接云端服务器…' : '已断开云端连接');
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), true);
    } finally {
      setSaving(false);
    }
  }

  async function loadRemoteSessions() {
    setLoadingRemote(true);
    try {
      const res = await apiFetch<{ sessions: ChatSession[] }>('/api/v2/cloud-link/remote-sessions');
      setRemoteSessions(res.sessions);
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), true);
    } finally {
      setLoadingRemote(false);
    }
  }

  async function pullSession(remoteSessionId: string) {
    setPullingId(remoteSessionId);
    try {
      const res = await apiFetch<{
        session: ChatSession;
        fileCount: number;
        messageCount: number;
        importedToolCount: number;
      }>('/api/v2/cloud-link/pull-session', {
        method: 'POST',
        body: JSON.stringify({ remoteSessionId }),
      });
      await onRefresh();
      onPulledSession(res.session.id);
      onToast(
        `已拉取云端会话到本地（${res.messageCount} 条消息、${res.fileCount} 个工作区文件${
          res.importedToolCount > 0 ? `、${res.importedToolCount} 个工具` : ''
        }）`,
      );
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), true);
    } finally {
      setPullingId(null);
    }
  }

  function openCloudInBrowser() {
    const url = (cloudLink?.cloudUrl || cloudUrl).trim();
    if (!url) return;
    if (window.oDesktop?.openExternal) {
      void window.oDesktop.openExternal(url);
    } else {
      window.open(url, '_blank', 'noopener,noreferrer');
    }
  }

  const state = cloudLink?.state ?? 'disconnected';

  return (
    <div className="space-y-5">
      {/* Desktop -> Cloud Tunnel Configuration Card */}
      {runtimeKind === 'local' && (
        <section className="rounded-2xl border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 p-6 space-y-5">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div>
              <div className="flex items-center gap-2">
                <h2 className="text-sm font-semibold text-zinc-900 dark:text-zinc-100">
                  连接云端
                </h2>
                {state === 'connected' ? (
                  <span className="inline-flex items-center gap-1 text-[11px] px-2 py-0.5 rounded-full bg-emerald-500/12 text-emerald-700 dark:text-emerald-300 font-medium">
                    <CheckCircle2 className="w-3 h-3" />
                    已连接{cloudLink?.cloudNodeName ? ` (${cloudLink.cloudNodeName})` : ''}
                  </span>
                ) : state === 'connecting' ? (
                  <span className="inline-flex items-center gap-1 text-[11px] px-2 py-0.5 rounded-full bg-zinc-200/80 dark:bg-zinc-800 text-zinc-700 dark:text-zinc-200 font-medium">
                    <Loader2 className="w-3 h-3 animate-spin" />
                    连接中
                  </span>
                ) : state === 'error' ? (
                  <span className="inline-flex items-center gap-1 text-[11px] px-2 py-0.5 rounded-full bg-rose-500/12 text-rose-600 dark:text-rose-300 font-medium">
                    <AlertCircle className="w-3 h-3" />
                    异常
                  </span>
                ) : (
                  <span className="text-[11px] px-2 py-0.5 rounded-full bg-zinc-100 dark:bg-zinc-800 text-zinc-500">
                    未连接
                  </span>
                )}
              </div>
              <p className="text-xs text-zinc-500 dark:text-zinc-400 mt-1">
                连接后可在云端远程操控本机工作区并同步会话。
              </p>
              {cloudLink && (cloudLink.lastConnectedAt || (cloudLink.reconnectCount ?? 0) > 0) && (
                <div className="mt-1.5 flex flex-wrap items-center gap-3 text-[11px] font-mono text-zinc-400 tabular-nums">
                  {cloudLink.lastConnectedAt && (
                    <span>最近连接: {new Date(cloudLink.lastConnectedAt).toLocaleString()}</span>
                  )}
                  {(cloudLink.reconnectCount ?? 0) > 0 && (
                    <span>自动重连次数: {cloudLink.reconnectCount}</span>
                  )}
                  {cloudLink.lastDisconnectedAt && (
                    <span>上次断开: {new Date(cloudLink.lastDisconnectedAt).toLocaleString()}</span>
                  )}
                </div>
              )}
            </div>

            {cloudLink?.cloudUrl && (
              <button
                type="button"
                onClick={openCloudInBrowser}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl border border-zinc-200 dark:border-zinc-700 text-xs text-zinc-700 dark:text-zinc-200 hover:bg-zinc-100 dark:hover:bg-zinc-800 transition shrink-0"
              >
                <ExternalLink className="w-3.5 h-3.5" />
                打开云端页面
              </button>
            )}
          </div>

          {cloudLink?.lastError && (
            <div className="rounded-xl border border-rose-200 dark:border-rose-800/60 bg-rose-50/70 dark:bg-rose-950/30 px-3.5 py-2.5 text-xs text-rose-700 dark:text-rose-300">
              {cloudLink.lastError}
            </div>
          )}

          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 text-xs">
            <div>
              <label className="block text-zinc-500 mb-1">云端服务器地址</label>
              <input
                value={cloudUrl}
                onChange={(e) => setCloudUrl(e.target.value)}
                placeholder="https://your-cloud-host:8787"
                className="w-full rounded-xl border border-zinc-200 dark:border-zinc-700 bg-zinc-50 dark:bg-zinc-950 px-3 py-2 font-mono"
              />
            </div>
            <div>
              <label className="block text-zinc-500 mb-1">本机显示名称</label>
              <input
                value={deviceName}
                onChange={(e) => setDeviceName(e.target.value)}
                placeholder="Windows 桌面端"
                className="w-full rounded-xl border border-zinc-200 dark:border-zinc-700 bg-zinc-50 dark:bg-zinc-950 px-3 py-2"
              />
            </div>
            <div>
              <label className="block text-zinc-500 mb-1">
                访问令牌 Token{cloudLink?.hasToken ? '（已保存，留空不变）' : '（可选）'}
              </label>
              <input
                type="password"
                value={token}
                onChange={(e) => setToken(e.target.value)}
                placeholder={cloudLink?.hasToken ? '••••••••' : '如云端设置了鉴权 Token'}
                className="w-full rounded-xl border border-zinc-200 dark:border-zinc-700 bg-zinc-50 dark:bg-zinc-950 px-3 py-2 font-mono"
              />
            </div>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
            <div className="flex items-center gap-2">
              <button
                type="button"
                disabled={saving || !cloudUrl.trim()}
                onClick={() => void saveLink(true)}
                className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl bg-zinc-900 dark:bg-zinc-100 text-white dark:text-zinc-900 text-xs font-medium hover:opacity-90 disabled:opacity-40 transition"
              >
                <Link2 className="w-3.5 h-3.5" />
                {state === 'connected' ? '更新并重连' : '保存并连接云端'}
              </button>
              {cloudLink?.enabled && (
                <button
                  type="button"
                  disabled={saving}
                  onClick={() => void saveLink(false)}
                  className="inline-flex items-center gap-1.5 px-3 py-2 rounded-xl border border-zinc-200 dark:border-zinc-700 text-xs text-zinc-600 dark:text-zinc-300 hover:bg-zinc-100 dark:hover:bg-zinc-800 transition"
                >
                  <Unlink className="w-3.5 h-3.5" />
                  断开连接
                </button>
              )}
            </div>

            {cloudLink?.cloudUrl && (
              <button
                type="button"
                disabled={loadingRemote}
                onClick={() => void loadRemoteSessions()}
                className="inline-flex items-center gap-1.5 px-3 py-2 rounded-xl border border-zinc-200 dark:border-zinc-700 bg-zinc-50 dark:bg-zinc-900 text-zinc-700 dark:text-zinc-200 text-xs font-medium hover:bg-zinc-100 dark:hover:bg-zinc-800 transition"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${loadingRemote ? 'animate-spin' : ''}`} />
                拉取云端会话
              </button>
            )}
          </div>

          {/* Cloud Sessions Pull List */}
          {remoteSessions.length > 0 && (
            <div className="pt-3 border-t border-zinc-200 dark:border-zinc-800 space-y-2">
              <div className="text-xs font-medium text-zinc-600 dark:text-zinc-300">
                云端已有会话（{remoteSessions.length}）
              </div>
              <div className="space-y-1.5 max-h-56 overflow-y-auto">
                {remoteSessions.map((rs) => (
                  <div
                    key={rs.id}
                    className="flex items-center justify-between gap-3 rounded-xl border border-zinc-200 dark:border-zinc-800 bg-zinc-50 dark:bg-zinc-950 px-3.5 py-2.5 text-xs"
                  >
                    <div className="min-w-0">
                      <div className="font-medium text-zinc-900 dark:text-zinc-100 truncate">{rs.title}</div>
                      <div className="text-[11px] text-zinc-400 mt-0.5">
                        更新于 {new Date(rs.updatedAt).toLocaleString()}
                      </div>
                    </div>
                    <button
                      type="button"
                      disabled={pullingId === rs.id}
                      onClick={() => void pullSession(rs.id)}
                      className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-zinc-900 hover:bg-zinc-800 dark:bg-zinc-100 dark:hover:bg-zinc-200 text-white dark:text-zinc-900 text-[11px] font-medium shrink-0 disabled:opacity-40 transition"
                    >
                      {pullingId === rs.id ? (
                        <Loader2 className="w-3 h-3 animate-spin" />
                      ) : (
                        <Download className="w-3 h-3" />
                      )}
                      拉取到本地
                    </button>
                  </div>
                ))}
              </div>
            </div>
          )}
        </section>
      )}

      {/* Connected Execution Nodes Overview */}
      <section className="rounded-2xl border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 p-6 space-y-4">
        <div className="flex items-center justify-between">
          <div>
            <h2 className="text-sm font-semibold text-zinc-900 dark:text-zinc-100">执行节点</h2>
            <p className="text-xs text-zinc-500 dark:text-zinc-400 mt-0.5">
              {runtimeKind === 'cloud'
                ? '在桌面端填入本服务器地址即可接入。'
                : '本机与已连接的云端执行节点。'}
            </p>
          </div>
          <button
            type="button"
            onClick={() => void onRefresh()}
            className="p-1.5 rounded-lg text-zinc-400 hover:text-zinc-700 dark:hover:text-zinc-200 hover:bg-zinc-100 dark:hover:bg-zinc-800"
            aria-label="刷新设备状态" data-oa-tip=""
          >
            <RefreshCw className="w-4 h-4" />
          </button>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          {nodes.map((n) => (
            <div
              key={n.nodeId}
              className="rounded-xl border border-zinc-200 dark:border-zinc-800 bg-zinc-50 dark:bg-zinc-950 p-4 flex items-start gap-3"
            >
              {n.kind === 'cloud' ? (
                <Cloud className="w-4 h-4 text-zinc-500 mt-0.5 shrink-0" />
              ) : (
                <Laptop className="w-4 h-4 text-zinc-500 mt-0.5 shrink-0" />
              )}
              <div className="min-w-0 flex-1 space-y-1">
                <div className="text-sm font-medium text-zinc-900 dark:text-zinc-100 flex items-center justify-between gap-2">
                  <span className="truncate">{n.name}</span>
                  <span
                    className={`text-[11px] shrink-0 ${
                      n.status === 'offline'
                        ? 'text-zinc-400'
                        : n.status === 'busy'
                          ? 'text-amber-500'
                          : 'text-emerald-600 dark:text-emerald-400'
                    }`}
                  >
                    {n.status === 'offline' ? '离线' : n.status === 'busy' ? '运行中' : '在线'}
                  </span>
                </div>
                <div className="text-[11px] text-zinc-400 font-mono truncate">{n.os} / {n.arch}</div>
                <div className="text-[11px] text-zinc-400 font-mono truncate" title={n.workspaceRoot}>
                  {n.workspaceRoot}
                </div>
              </div>
            </div>
          ))}
        </div>
      </section>

      {/* Audit Event Log Chain + Token Cache Stats + Declarative Profile Portability */}
      <section className="rounded-2xl border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 p-6 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="text-sm font-semibold text-zinc-900 dark:text-zinc-100">
              审计与 Profile 配置
            </h2>
            <p className="text-xs text-zinc-500 dark:text-zinc-400 mt-0.5">
              导出或导入不含密钥的插件与工具配置。
            </p>
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => void handleExportProfile()}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl border border-zinc-200 dark:border-zinc-700 text-xs font-medium text-zinc-700 dark:text-zinc-200 hover:bg-zinc-100 dark:hover:bg-zinc-800 transition"
            >
              <Download className="w-3.5 h-3.5" />
              导出 Profile
            </button>
            <label className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-zinc-900 dark:bg-zinc-100 text-white dark:text-zinc-900 text-xs font-medium hover:opacity-90 cursor-pointer transition">
              <Upload className="w-3.5 h-3.5" />
              导入 Profile
              <input
                type="file"
                accept="application/json,.json"
                className="hidden"
                onChange={(e) => {
                  const f = e.target.files?.[0];
                  if (f) void handleImportProfile(f);
                  e.target.value = '';
                }}
              />
            </label>
          </div>
        </div>

        {importWarnings.length > 0 && (
          <div
            role="alert"
            data-testid="cloud-profile-import-warnings"
            className="rounded-xl border border-amber-200 bg-amber-50 p-3 text-xs text-amber-900 dark:border-amber-800 dark:bg-amber-950 dark:text-amber-200"
          >
            <div className="flex items-center justify-between gap-2 font-medium">
              Profile 导入警告（{importWarnings.length}）
              <button type="button" onClick={() => setImportWarnings([])} className="hover:underline">
                关闭
              </button>
            </div>
            <ul className="mt-2 list-disc space-y-1 break-words pl-4">
              {importWarnings.map((warning, index) => <li key={index}>{warning}</li>)}
            </ul>
          </div>
        )}
        {auditFailure && <LoadStatus label="审计统计" state={auditFailure} retry={loadAudit} />}
        {auditInfo && (
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 text-xs">
            <div className="rounded-xl border border-zinc-200 dark:border-zinc-800 bg-zinc-50 dark:bg-zinc-950 p-3">
              <div className="text-zinc-400">累计 Token 消耗</div>
              <div className="font-mono text-sm font-semibold text-zinc-900 dark:text-zinc-100 mt-1">
                {auditInfo.stats.totalTokens.toLocaleString()}
              </div>
            </div>
            <div className="rounded-xl border border-zinc-200 dark:border-zinc-800 bg-zinc-50 dark:bg-zinc-950 p-3">
              <div className="text-zinc-400">前缀缓存命中率</div>
              <div className="font-mono text-sm font-semibold text-emerald-600 dark:text-emerald-400 mt-1">
                {(auditInfo.stats.cacheHitRate * 100).toFixed(1)}%
              </div>
            </div>
            <div className="rounded-xl border border-zinc-200 dark:border-zinc-800 bg-zinc-50 dark:bg-zinc-950 p-3">
              <div className="text-zinc-400">落盘审计事件</div>
              <div className="font-mono text-sm font-semibold text-zinc-900 dark:text-zinc-100 mt-1">
                {auditInfo.chain.totalEvents} 条
              </div>
            </div>
            <div className="rounded-xl border border-zinc-200 dark:border-zinc-800 bg-zinc-50 dark:bg-zinc-950 p-3">
              <div className="text-zinc-400">哈希链完整性</div>
              <div
                data-testid="audit-chain-status"
                className={`inline-flex items-center gap-1 font-medium mt-1 ${auditInfo.chain.valid
                  ? 'text-emerald-600 dark:text-emerald-400'
                  : 'text-rose-600 dark:text-rose-400'}`}
              >
                {auditInfo.chain.valid ? (
                  <><ShieldCheck className="w-3.5 h-3.5" />校验通过</>
                ) : (
                  <><AlertCircle className="w-3.5 h-3.5" />异常</>
                )}
              </div>
            </div>
          </div>
        )}
      </section>
    </div>
  );
}
