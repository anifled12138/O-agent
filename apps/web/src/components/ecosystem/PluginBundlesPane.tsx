import { LoadStatus } from '../LoadStatus';
import { type DomainState } from '../../services/httpClient';
import { useCallback, useEffect, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Database,
  History,
  Layers,
  RefreshCw,
  RotateCcw,
  Settings2,
  ShieldAlert,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import type {
  MountedUiPanelView,
  PluginBundleLifecycleSummary,
  PluginUpgradePreview,
  PluginVersionRetentionPolicy,
  PluginVersionRetentionUpdate,
} from '@harness/api-contracts';
import { pluginLifecycleApi } from '../../services/platformApi';
import { PluginCleanupReminder, PluginRetentionPanel } from './PluginRetention';
import { VersionDiff } from './VersionDiff';
import { canOverride, usePluginRegistry } from '../../services/usePluginRegistry';
import { PermissionDiffModal } from './PermissionDiffModal';
import { PluginSettingsForm } from './PluginSettingsForm';

const lifecycleButton = 'rounded-lg border border-zinc-200 dark:border-zinc-700 px-2.5 py-1.5 hover:bg-zinc-100 dark:hover:bg-zinc-800 disabled:opacity-40';

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function formatRemainingDelete(deleteAfter?: string): string {
  if (!deleteAfter) return '待删除 | 仅手动';
  const diffMs = Date.parse(deleteAfter) - Date.now();
  if (!Number.isFinite(diffMs) || diffMs <= 0) return '待删除 | 已到期';
  const hours = Math.ceil(diffMs / (60 * 60 * 1000));
  if (hours < 24) return `待删除 | 剩余 ${hours} 小时`;
  return `待删除 | 剩余 ${Math.ceil(hours / 24)} 天`;
}

export function PluginBundlesPane({
  mountedPanels,
  onRefreshGlobal,
  onToast,
}: {
  mountedPanels: MountedUiPanelView[];
  onRefreshGlobal: () => Promise<void>;
  onToast: (msg: string, err?: boolean) => void;
}) {
  const [items, setItems] = useState<PluginBundleLifecycleSummary[]>([]);
  const [loadState, setLoadState] = useState<DomainState>();
  const [loading, setLoading] = useState(false);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [detailTab, setDetailTab] = useState<'versions' | 'settings' | 'ui'>('versions');
  const [importing, setImporting] = useState(false);
  const [importJson, setImportJson] = useState('');
  const [busyAction, setBusyAction] = useState(false);
  const [retentionPolicy, setRetentionPolicy] = useState<PluginVersionRetentionPolicy | null>(null);

  const { registry, refreshRegistry, operate } = usePluginRegistry(onRefreshGlobal);
  const [compareFrom, setCompareFrom] = useState<string>();

  // Permission Diff Approval modal state (either from pending upgrade OR live import preview)
  const [diffModal, setDiffModal] = useState<{
    mode: 'pending_upgrade' | 'import_preview';
    pluginId: string;
    pluginName: string;
    currentVersion?: string;
    targetVersion: string;
    diff: PluginUpgradePreview['permissionDiff'];
    rawBundle?: Record<string, unknown>;
  } | null>(null);

  const loadAll = useCallback(async () => {
    setLoading(true);
    try {
      const [res, , policy] = await Promise.all([
        pluginLifecycleApi.listLifecycles(),
        refreshRegistry(),
        pluginLifecycleApi.getRetentionPolicy().catch(() => null),
      ]);
      setCompareFrom(undefined);
      setItems(res.data);
      setLoadState(res);
      if (policy) setRetentionPolicy(policy);
      setSelectedId((prev) => (prev && res.data.some((b) => b.id === prev) ? prev : (res.data[0]?.id ?? null)));
      return res;
    } finally {
      setLoading(false);
    }
  }, [refreshRegistry]);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  const selected = items.find((b) => b.id === selectedId) ?? null;
  const selectedPanels = selected ? mountedPanels.filter((p) => p.pluginId === selected.id) : [];
  const activeAlert = items.find((b) => b.retentionAlert)?.retentionAlert ?? null;
  const alertRule = activeAlert && retentionPolicy
    ? { ...retentionPolicy.global, ...(retentionPolicy.overrides[activeAlert.pluginId] ?? {}) }
    : null;

  async function handleSaveRetentionPolicy(patch: PluginVersionRetentionUpdate) {
    setBusyAction(true);
    try {
      const updated = await pluginLifecycleApi.updateRetentionPolicy(patch);
      setRetentionPolicy(updated);
      await loadAll();
      onToast(patch.reset ? '已恢复默认版本保留策略' : '版本保留策略已保存');
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), true);
    } finally {
      setBusyAction(false);
    }
  }

  async function handleImmediatePrune() {
    if (!window.confirm('按当前已保存的策略立即永久删除符合条件的历史版本？此操作不可撤销。')) return;
    setBusyAction(true);
    try {
      const rule = selected && retentionPolicy
        ? { ...retentionPolicy.global, ...(retentionPolicy.overrides[selected.id] ?? {}) }
        : retentionPolicy?.global;
      const res = await pluginLifecycleApi.pruneVersions({
        pluginId: selected?.id,
        includeNormalArchived: rule?.autoMarkTargets.includes('excess_archived') ?? false,
        keepArchivedCount: rule?.keepArchivedCount,
        markOnly: false,
      });
      await loadAll();
      onToast(res.deleted.length
        ? `已清理 ${res.deleted.length} 个旧版本，释放 ${formatBytes(res.reclaimedBytes)}`
        : '当前没有符合清理条件的历史版本');
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), true);
    } finally {
      setBusyAction(false);
    }
  }

  async function handleDeprecateVersion(pluginId: string, version: string) {
    setBusyAction(true);
    try {
      await pluginLifecycleApi.deprecateVersion(pluginId, version, { disposition: 'unsatisfactory', reason: '用户手动标记待删除' });
      await loadAll();
      onToast(`已将 v${version} 标记为待删除`);
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), true);
    } finally {
      setBusyAction(false);
    }
  }

  async function handleRestoreVersion(pluginId: string, version: string) {
    setBusyAction(true);
    try {
      await pluginLifecycleApi.restoreVersion(pluginId, version);
      await loadAll();
      onToast(`已取消 v${version} 的待删除状态`);
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), true);
    } finally {
      setBusyAction(false);
    }
  }

  async function handleDeleteVersion(pluginId: string, version: string) {
    if (!window.confirm(`确定立即永久删除归档版本 v${version}？此操作不可撤销。`)) return;
    setBusyAction(true);
    try {
      const res = await pluginLifecycleApi.deleteVersion(pluginId, version);
      await loadAll();
      onToast(`已删除版本 v${version}（释放 ${formatBytes(res.reclaimedBytes)}）`);
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), true);
    } finally {
      setBusyAction(false);
    }
  }

  const meta = registry?.data.find(item => item.id === selectedId);
  const system = meta?.forkOf ? registry?.data.find(item => item.id === meta.forkOf) : undefined;
  const overriding = !!meta && system?.overrideBundleId === meta.id;

  async function handleLifecycle(action: 'deprecate' | 'enable' | 'override' | 'restore_system') {
    const target = action === 'override' || action === 'restore_system' ? system : meta;
    if (!meta || !target) return;
    setBusyAction(true);
    try {
      await operate(target, action, action === 'override' ? meta.id : undefined);
      onToast({ deprecate: '插件已标记废弃', enable: '插件已恢复启用',
        override: '已启用自定义覆盖', restore_system: '已恢复系统默认' }[action]);
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), true);
    } finally {
      setBusyAction(false);
    }
  }

  async function refreshVersion(id: string, version: string) {
    const result = await loadAll();
    await onRefreshGlobal();
    if (result.source !== 'live') throw new Error('无法确认当前插件版本，请刷新后检查');
    const current = result.data.find(item => item.id === id);
    if (current?.pendingUpgrade?.version === version) {
      onToast(`插件 ${id} v${version} 等待权限审批`);
    } else if (current?.activeVersion === version) {
      onToast(`当前插件版本为 ${id} v${version}`);
    } else {
      throw new Error('插件版本尚未生效');
    }
  }

  async function handlePreviewImport() {
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(importJson) as Record<string, unknown>;
    } catch {
      onToast('JSON 格式无效，请粘贴合法的 o-agent-plugin-bundle JSON', true);
      return;
    }
    setBusyAction(true);
    try {
      const preview = await pluginLifecycleApi.previewUpgrade(parsed);
      if (!preview.compatible) {
        onToast(`引擎或依赖不兼容：${preview.incompatibleReason ?? '版本不满足要求'}`, true);
        return;
      }
      if (preview.requiresApproval || preview.permissionDiff.hasEscalation) {
        setDiffModal({
          mode: 'import_preview',
          pluginId: preview.pluginId,
          pluginName: preview.pluginName,
          currentVersion: preview.currentVersion,
          targetVersion: preview.targetVersion,
          diff: preview.permissionDiff,
          rawBundle: parsed,
        });
        return;
      }
      await pluginLifecycleApi.installVersion(parsed, false);
      setImporting(false);
      setImportJson('');
      await refreshVersion(preview.pluginId, preview.targetVersion);
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), true);
    } finally {
      setBusyAction(false);
    }
  }

  async function handleApproveModal() {
    if (!diffModal) return;
    setBusyAction(true);
    try {
      if (diffModal.mode === 'pending_upgrade') {
        await pluginLifecycleApi.approveUpgrade(diffModal.pluginId, diffModal.targetVersion);
      } else if (diffModal.rawBundle) {
        await pluginLifecycleApi.installVersion(diffModal.rawBundle, true);
        setImporting(false);
        setImportJson('');
      }
      setDiffModal(null);
      await refreshVersion(diffModal.pluginId, diffModal.targetVersion);
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), true);
    } finally {
      setBusyAction(false);
    }
  }

  async function handleRejectModal() {
    if (!diffModal) return;
    if (diffModal.mode === 'pending_upgrade') {
      setBusyAction(true);
      try {
        await pluginLifecycleApi.rejectUpgrade(diffModal.pluginId, diffModal.targetVersion);
        const result = await loadAll();
        const current = result.data.find(item => item.id === diffModal.pluginId);
        if (!current || current.pendingUpgrade?.version === diffModal.targetVersion) {
          throw new Error('未能确认升级审批状态');
        }
        onToast(`已拒绝升级 v${diffModal.targetVersion}`);
      } catch (err) {
        onToast(err instanceof Error ? err.message : String(err), true);
      } finally {
        setBusyAction(false);
      }
    }
    setDiffModal(null);
  }

  async function handleRollback(pluginId: string, version: string) {
    if (!window.confirm(`确认将插件 ${pluginId} 原子回滚到归档版本 v${version}？`)) return;
    setBusyAction(true);
    try {
      await pluginLifecycleApi.rollback(pluginId, version);
      await refreshVersion(pluginId, version);
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), true);
    } finally {
      setBusyAction(false);
    }
  }

  async function handlePurgeData(pluginId: string) {
    if (!window.confirm(`确认彻底清除插件 ${pluginId} 的全部私有 KV 存储与配置数据？此操作不可撤销。`)) return;
    setBusyAction(true);
    try {
      await pluginLifecycleApi.purgeData(pluginId);
      const result = await loadAll();
      if (result.data.find(item => item.id === pluginId)?.kvBytesUsed !== 0) {
        throw new Error('未能确认插件私有存储已清空');
      }
      onToast('插件私有存储已清空');
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), true);
    } finally {
      setBusyAction(false);
    }
  }

  async function handleUninstall(pluginId: string, pluginName: string) {
    if (!window.confirm(`确认卸载插件 ${pluginName}（${pluginId}）？其注册的工具、技能与动态 UI 面板将立即移除。`)) {
      return;
    }
    setBusyAction(true);
    try {
      await pluginLifecycleApi.uninstall(pluginId);
      const result = await loadAll();
      await onRefreshGlobal();
      if (result.source !== 'live' || result.data.some(item => item.id === pluginId)) {
        throw new Error('未能确认插件卸载结果');
      }
      onToast(`已卸载插件 ${pluginName}`);
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), true);
    } finally {
      setBusyAction(false);
    }
  }

  if (loadState?.source !== 'live') {
    return <LoadStatus label="插件包" state={loadState} retry={loadAll} />;
  }

  return (
    <div className="flex-1 flex min-h-0 h-full">
      {/* Left Master List */}
      <aside className="w-64 xl:w-72 shrink-0 border-r border-zinc-200/80 dark:border-zinc-800 bg-zinc-50/50 dark:bg-zinc-950/40 flex flex-col min-h-0">
        <div className="p-3.5 border-b border-zinc-200/80 dark:border-zinc-800 flex items-center justify-between gap-2">
          <div className="flex items-center gap-2 min-w-0">
            <span className="text-sm font-semibold text-zinc-900 dark:text-zinc-100 truncate">插件包与版本</span>
          </div>
          <div className="flex items-center gap-1 shrink-0">
            <button
              type="button"
              onClick={() => void loadAll()}
              className="p-1.5 rounded-lg text-zinc-500 hover:bg-zinc-200/50 dark:hover:bg-zinc-800"
              aria-label="刷新" data-oa-tip=""
            >
              <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
            </button>
            <button
              type="button"
              onClick={() => setImporting(true)}
              className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-zinc-900 dark:bg-zinc-100 text-white dark:text-zinc-900 text-xs font-medium"
            >
              <Upload className="w-3 h-3" />
              导入 / 升级
            </button>
          </div>
        </div>

        <div className="flex-1 overflow-y-auto p-2.5 space-y-1.5">
          {items.length === 0 ? (
            <div className="p-6 text-center text-xs text-zinc-400">
              尚未安装扩展插件包，点击右上角「导入 / 升级」或让 AI 现场编写全栈插件。
            </div>
          ) : (
            items.map((item) => {
              const active = selectedId === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => {
                    setImporting(false);
                    setCompareFrom(undefined);
                    setSelectedId(item.id);
                  }}
                  className={`w-full text-left rounded-xl p-3 space-y-1.5 transition ${
                    active
                      ? 'bg-white dark:bg-zinc-900 shadow-2xs ring-1 ring-zinc-200 dark:ring-zinc-700'
                      : 'hover:bg-zinc-200/40 dark:hover:bg-zinc-900/60'
                  }`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-semibold text-xs text-zinc-900 dark:text-zinc-100 truncate">
                      {item.name}
                    </span>
                    <span className="font-mono text-[10px] px-1.5 py-0.5 rounded bg-zinc-100 dark:bg-zinc-800 text-zinc-600 dark:text-zinc-300 shrink-0">
                      v{item.activeVersion}
                    </span>
                  </div>
                  <div className="font-mono text-[10px] text-zinc-400 truncate">{item.id}</div>
                  <div className="flex items-center justify-between gap-2 text-[10px]">
                    <span className="text-zinc-500 tabular-nums">
                      {item.versions.length} 个归档版本 / KV {formatBytes(item.kvBytesUsed)}
                    </span>
                    {item.pendingUpgrade ? (
                      <span className="px-1.5 py-0.5 rounded-full bg-amber-500/15 text-amber-700 dark:text-amber-300 font-medium">
                        待审批 v{item.pendingUpgrade.version}
                      </span>
                    ) : !item.compatible ? (
                      <span className="px-1.5 py-0.5 rounded-full bg-rose-500/15 text-rose-600 dark:text-rose-300 font-medium">
                        不兼容
                      </span>
                    ) : null}
                  </div>
                </button>
              );
            })
          )}
        </div>
      </aside>

      {/* Right Detail Area */}
      <div className="flex-1 overflow-y-auto p-6">
        {importing ? (
          <div className="max-w-2xl space-y-4 text-xs">
            <div className="flex items-center justify-between">
              <div>
                <h2 className="text-base font-semibold text-zinc-900 dark:text-zinc-100">
                  导入或升级便携插件包（v1 / v2）
                </h2>
                <p className="text-zinc-500 mt-0.5">
                  安装前自动执行 SemVer 引擎兼容校验与权限 Diff 扫描；存在权限扩张时必须经你确认。
                </p>
              </div>
              <button data-oa-tip="" aria-label="取消导入插件" type="button" onClick={() => setImporting(false)} className="text-zinc-400 hover:text-zinc-800">
                <X className="w-4 h-4" />
              </button>
            </div>
            <textarea
              value={importJson}
              onChange={(e) => setImportJson(e.target.value)}
              rows={12}
              placeholder='粘贴 o-agent-plugin-bundle/v2 JSON 内容...'
              className="w-full rounded-xl border border-zinc-200 dark:border-zinc-700 bg-zinc-50 dark:bg-zinc-950 p-3 font-mono text-xs"
            />
            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setImporting(false)}
                className="px-3.5 py-2 rounded-xl border border-zinc-200 dark:border-zinc-700 text-zinc-600 dark:text-zinc-300"
              >
                取消
              </button>
              <button
                type="button"
                disabled={!importJson.trim() || busyAction}
                onClick={() => void handlePreviewImport()}
                className="px-4 py-2 rounded-xl bg-zinc-900 hover:bg-zinc-800 dark:bg-zinc-100 dark:hover:bg-zinc-200 text-white dark:text-zinc-900 font-medium disabled:opacity-40"
              >
                {busyAction ? '校验中...' : '校验权限并安装'}
              </button>
            </div>
          </div>
        ) : !selected ? (
          <div className="py-16 text-center text-xs text-zinc-400">选择左侧插件包查看版本历史、权限与设置</div>
        ) : (
          <div className="max-w-3xl space-y-5">
            {/* Bundle Header */}
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div className="space-y-1">
                <div className="flex items-center gap-2">
                  <h2 className="text-lg font-semibold text-zinc-900 dark:text-zinc-100">{selected.name}</h2>
                  <span className="font-mono text-xs px-2 py-0.5 rounded-full bg-emerald-500/12 text-emerald-700 dark:text-emerald-300 font-medium">
                    当前 v{selected.activeVersion}
                  </span>
                </div>
                <div className="flex flex-wrap items-center gap-3 text-xs text-zinc-500 font-mono">
                  <span>{selected.id}</span>
                  {selected.engineVersion && <span>引擎要求 {selected.engineVersion}</span>}
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-2">
                <div className="inline-flex flex-wrap items-center gap-1 p-1 rounded-xl bg-zinc-100 dark:bg-zinc-900 text-xs">
                  <button
                    type="button"
                    onClick={() => setDetailTab('versions')}
                    className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg font-medium whitespace-nowrap shrink-0 ${
                      detailTab === 'versions'
                        ? 'bg-white dark:bg-zinc-800 text-zinc-900 dark:text-zinc-100 shadow-2xs'
                        : 'text-zinc-500'
                    }`}
                  >
                    <History className="w-3.5 h-3.5 shrink-0" />
                    版本与回滚
                  </button>
                  <button
                    type="button"
                    onClick={() => setDetailTab('settings')}
                    className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg font-medium whitespace-nowrap shrink-0 ${
                      detailTab === 'settings'
                        ? 'bg-white dark:bg-zinc-800 text-zinc-900 dark:text-zinc-100 shadow-2xs'
                        : 'text-zinc-500'
                    }`}
                  >
                    <Settings2 className="w-3.5 h-3.5 shrink-0" />
                    配置与存储
                  </button>
                  <button
                    type="button"
                    onClick={() => setDetailTab('ui')}
                    className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg font-medium whitespace-nowrap shrink-0 ${
                      detailTab === 'ui'
                        ? 'bg-white dark:bg-zinc-800 text-zinc-900 dark:text-zinc-100 shadow-2xs'
                        : 'text-zinc-500'
                    }`}
                  >
                    <Layers className="w-3.5 h-3.5 shrink-0" />
                    UI 挂载点 ({selectedPanels.length})
                  </button>
                </div>
                <button
                  type="button"
                  disabled={busyAction}
                  onClick={() => void handleUninstall(selected.id, selected.name)}
                  className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-xl border border-rose-200 dark:border-rose-800/80 text-rose-600 dark:text-rose-400 hover:bg-rose-50 dark:hover:bg-rose-950/30 text-xs font-medium whitespace-nowrap shrink-0 disabled:opacity-40"
                >
                  <Trash2 className="w-3.5 h-3.5 shrink-0" />
                  卸载插件
                </button>
              </div>
            </div>

            {!registry ? <p className="text-xs text-zinc-500">正在读取插件状态…</p> : !meta ? (
              <p role="alert" className="text-xs">{registry.source === 'live' ? '注册表中未找到此插件' : registry.error}</p>
            ) : (
              <div className="flex flex-wrap items-center gap-2 text-xs text-zinc-600 dark:text-zinc-300">
                <span className="rounded-md bg-zinc-100 dark:bg-zinc-800 px-2 py-1 font-mono">{meta.lifecycle}</span>
                <span>{meta.origin === 'custom' ? '自定义' : '系统'} / {meta.origin}</span>
                <span className="tabular-nums">代次 {meta.generation}</span>
                {meta.forkOf && <span className="rounded-md bg-zinc-100 dark:bg-zinc-800 px-2 py-1 break-all">派生自 {meta.forkOf}</span>}
                <div className="ml-auto flex flex-wrap gap-2">
                  {meta.lifecycle !== 'deprecated' && (
                    <button type="button" className={lifecycleButton} disabled={busyAction || overriding} title={overriding ? '请先恢复系统默认' : undefined}
                      onClick={() => void handleLifecycle('deprecate')}>标记废弃</button>
                  )}
                  {(meta.lifecycle === 'deprecated' || meta.lifecycle === 'disabled') && (
                    <button type="button" className={lifecycleButton} disabled={busyAction || overriding}
                      onClick={() => void handleLifecycle('enable')}>恢复启用</button>
                  )}
                  {meta.forkOf && (overriding ? (
                    <button type="button" className={lifecycleButton} disabled={busyAction} onClick={() => void handleLifecycle('restore_system')}>恢复系统默认</button>
                  ) : (
                    <button type="button" className={lifecycleButton} disabled={busyAction || !system || !canOverride(system, meta)}
                      onClick={() => void handleLifecycle('override')}>设为系统覆盖</button>
                  ))}
                </div>
                {meta.health.lastError && <p className="w-full">{meta.health.lastError}</p>}
              </div>
            )}

            {/* Pending Escalated Upgrade Banner */}
            {selected.pendingUpgrade && (
              <div className="rounded-2xl border border-amber-300 dark:border-amber-700/80 bg-amber-50/70 dark:bg-amber-950/25 p-4 flex flex-wrap items-center justify-between gap-3 text-xs">
                <div className="flex items-start gap-2.5 min-w-0">
                  <ShieldAlert className="w-5 h-5 text-amber-600 dark:text-amber-400 shrink-0 mt-0.5" />
                  <div className="space-y-0.5">
                    <div className="font-semibold text-amber-900 dark:text-amber-200">
                      待审批升级版本 v{selected.pendingUpgrade.version}（检测到权限扩张）
                    </div>
                    <p className="text-amber-800/85 dark:text-amber-300/85">
                      {selected.pendingUpgrade.permissionDiff.summary}
                    </p>
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() =>
                    setDiffModal({
                      mode: 'pending_upgrade',
                      pluginId: selected.id,
                      pluginName: selected.name,
                      currentVersion: selected.activeVersion,
                      targetVersion: selected.pendingUpgrade!.version,
                      diff: selected.pendingUpgrade!.permissionDiff,
                    })
                  }
                  className="px-3.5 py-1.5 rounded-xl bg-zinc-900 hover:bg-zinc-800 dark:bg-zinc-100 dark:hover:bg-zinc-200 text-white dark:text-zinc-900 font-medium shrink-0"
                >
                  查看权限 Diff 并审批
                </button>
              </div>
            )}

            {/* Tab 1: Versions & Atomic Rollback */}
            {detailTab === 'versions' && (
              <div className="space-y-2.5">
                {retentionPolicy && (
                  <PluginRetentionPanel
                    policy={retentionPolicy}
                    pluginId={selected.id}
                    busy={busyAction}
                    save={handleSaveRetentionPolicy}
                    immediately={handleImmediatePrune}
                  />
                )}
                {selected.versions.map((ver) => (
                  <div
                    key={ver.version}
                    className="rounded-xl border border-zinc-200/90 dark:border-zinc-800 bg-white dark:bg-[#16161a] p-4 flex flex-wrap items-center justify-between gap-3 text-xs"
                  >
                    <div className="space-y-1 min-w-0">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className={`font-mono font-semibold text-sm whitespace-nowrap ${
                          ver.status === 'pending_delete'
                            ? 'line-through text-zinc-400 dark:text-zinc-500'
                            : 'text-zinc-900 dark:text-zinc-100'
                        }`}>
                          v{ver.version}
                        </span>
                        {ver.isActive ? (
                          <span className="inline-flex items-center gap-1 text-[10px] px-2 py-0.5 rounded-full bg-emerald-500/12 text-emerald-700 dark:text-emerald-300 font-medium whitespace-nowrap shrink-0">
                            <CheckCircle2 className="w-3 h-3 shrink-0" />
                            当前版本
                          </span>
                        ) : ver.status === 'pending_delete' ? (
                          <span
                            title={ver.deleteAfter ? `计划删除时间：${new Date(ver.deleteAfter).toLocaleString()}` : '仅手动删除'}
                            className="inline-flex items-center gap-1 text-[10px] px-2 py-0.5 rounded-full bg-rose-500/12 text-rose-600 dark:text-rose-300 font-medium whitespace-nowrap shrink-0"
                          >
                            {formatRemainingDelete(ver.deleteAfter)}
                          </span>
                        ) : ver.status === 'pending_approval' ? (
                          <span className="text-[10px] px-2 py-0.5 rounded-full bg-amber-500/15 text-amber-700 dark:text-amber-300 font-medium whitespace-nowrap shrink-0">
                            待扩权审批
                          </span>
                        ) : ver.status === 'incompatible' ? (
                          <span className="inline-flex items-center gap-1 text-[10px] px-2 py-0.5 rounded-full bg-rose-500/15 text-rose-600 dark:text-rose-300 font-medium whitespace-nowrap shrink-0">
                            <AlertTriangle className="w-3 h-3 shrink-0" />
                            不兼容
                          </span>
                        ) : ver.status === 'quarantined' ? (
                          <span className="inline-flex items-center gap-1 text-[10px] px-2 py-0.5 rounded-full bg-rose-500/15 text-rose-600 dark:text-rose-300 font-medium whitespace-nowrap shrink-0">
                            <AlertTriangle className="w-3 h-3 shrink-0" />
                            已隔离
                          </span>
                        ) : (
                          <span className="text-[10px] px-2 py-0.5 rounded-full bg-zinc-100 dark:bg-zinc-800 text-zinc-500 whitespace-nowrap shrink-0">
                            已归档
                          </span>
                        )}
                        {ver.sizeBytes !== undefined && (
                          <span className="font-mono text-[10px] text-zinc-400 whitespace-nowrap">
                            {formatBytes(ver.sizeBytes)}
                          </span>
                        )}
                        <span className="font-mono text-[10px] text-zinc-400 whitespace-nowrap">
                          SHA256:{ver.digestSha256.slice(0, 12)}
                        </span>
                      </div>
                      {ver.changelog && <p className="text-zinc-600 dark:text-zinc-300">{ver.changelog}</p>}
                      {ver.deprecationReason && (
                        <p className="text-amber-700 dark:text-amber-300">退役原因：{ver.deprecationReason}</p>
                      )}
                      {ver.incompatibleReason && (
                        <p className="text-rose-600 dark:text-rose-400">{ver.incompatibleReason}</p>
                      )}
                      <div className="text-[11px] text-zinc-400">
                        安装于 {new Date(ver.installedAt).toLocaleString()}
                      </div>
                    </div>

                    {!ver.isActive && (
                      <>
                        <div className="flex flex-wrap items-center gap-2">
                          {ver.status === 'archived' && (
                            <>
                              <button type="button" disabled={busyAction} aria-expanded={compareFrom === ver.version}
                                className="rounded-lg px-3 py-1.5 font-medium hover:bg-zinc-100 dark:hover:bg-zinc-800"
                                onClick={() => setCompareFrom(compareFrom === ver.version ? undefined : ver.version)}>
                                对比当前版本
                              </button>
                              <button
                                type="button"
                                disabled={busyAction}
                                onClick={() => void handleRollback(selected.id, ver.version)}
                                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-zinc-200 dark:border-zinc-700 text-zinc-700 dark:text-zinc-200 hover:bg-zinc-100 dark:hover:bg-zinc-800 font-medium disabled:opacity-40"
                              >
                                <RotateCcw className="w-3.5 h-3.5" />
                                一键回滚至此版
                              </button>
                            </>
                          )}
                          {ver.status === 'pending_delete' ? (
                            <button
                              type="button"
                              disabled={busyAction}
                              onClick={() => void handleRestoreVersion(selected.id, ver.version)}
                              className="px-2.5 py-1.5 rounded-lg border border-zinc-200 dark:border-zinc-700 text-zinc-700 dark:text-zinc-200 hover:bg-zinc-100 dark:hover:bg-zinc-800 disabled:opacity-40"
                            >
                              取消待删
                            </button>
                          ) : (
                            <button
                              type="button"
                              disabled={busyAction}
                              onClick={() => void handleDeprecateVersion(selected.id, ver.version)}
                              className="px-2.5 py-1.5 rounded-lg border border-zinc-200 dark:border-zinc-700 text-zinc-600 dark:text-zinc-300 hover:bg-zinc-100 dark:hover:bg-zinc-800 disabled:opacity-40"
                            >
                              标为待删
                            </button>
                          )}
                          <button
                            type="button"
                            disabled={busyAction}
                            onClick={() => void handleDeleteVersion(selected.id, ver.version)}
                            className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg border border-rose-200 dark:border-rose-800/80 text-rose-600 dark:text-rose-400 hover:bg-rose-50 dark:hover:bg-rose-950/30 disabled:opacity-40"
                          >
                            <Trash2 className="w-3 h-3" />
                            立即删除
                          </button>
                        </div>
                        {ver.status === 'archived' && compareFrom === ver.version && (
                          <VersionDiff key={JSON.stringify([selected.id, ver.version, selected.activeVersion])}
                            id={selected.id} from={ver.version} to={selected.activeVersion} onClose={() => setCompareFrom(undefined)} />
                        )}
                      </>
                    )}
                  </div>
                ))}
              </div>
            )}

            {/* Tab 2: Declarative Settings & Private KV Quota */}
            {detailTab === 'settings' && (
              <div className="space-y-5">
                <PluginSettingsForm pluginId={selected.id} onToast={onToast} />

                <div className="rounded-xl border border-zinc-200/80 dark:border-zinc-800 bg-white dark:bg-[#16161a] p-4 space-y-3 text-xs">
                  <div className="flex items-center justify-between">
                    <span className="inline-flex items-center gap-1.5 font-semibold text-zinc-900 dark:text-zinc-100">
                      <Database className="w-4 h-4 text-zinc-500" />
                      插件私有 KV 存储
                    </span>
                    <span className="font-mono text-[11px] text-zinc-500 tabular-nums">
                      {formatBytes(selected.kvBytesUsed)} / {formatBytes(selected.kvQuotaBytes)}
                    </span>
                  </div>
                  <div className="h-2 rounded-full bg-zinc-100 dark:bg-zinc-800 overflow-hidden">
                    <div
                      className="h-full bg-zinc-900 dark:bg-zinc-100 rounded-full"
                      style={{
                        width: `${Math.min(100, Math.max(2, (selected.kvBytesUsed / Math.max(1, selected.kvQuotaBytes)) * 100))}%`,
                      }}
                    />
                  </div>
                  <div className="flex items-center justify-between gap-3 pt-1">
                    <span className="text-[11px] text-zinc-500">
                      卸载或排障时可一键彻底清除该插件的私有 KV 与加密设置。
                    </span>
                    <button
                      type="button"
                      disabled={busyAction}
                      onClick={() => void handlePurgeData(selected.id)}
                      className="inline-flex items-center gap-1 px-3 py-1.5 rounded-lg border border-rose-200 dark:border-rose-800 text-rose-600 dark:text-rose-400 hover:bg-rose-50 dark:hover:bg-rose-950/30 font-medium shrink-0"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                      彻底清除数据
                    </button>
                  </div>
                </div>
              </div>
            )}

            {/* Tab 3: Mounted UI Panels */}
            {detailTab === 'ui' && (
              <div className="space-y-2.5 text-xs">
                {selectedPanels.length === 0 ? (
                  <div className="rounded-xl border border-dashed border-zinc-200 dark:border-zinc-800 p-6 text-center text-zinc-400">
                    该插件当前未声明前端动态 UI 挂载面板。
                  </div>
                ) : (
                  selectedPanels.map((p) => (
                    <div
                      key={p.panelId}
                      className="rounded-xl border border-zinc-200/80 dark:border-zinc-800 bg-white dark:bg-[#16161a] p-4 space-y-2"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-semibold text-sm text-zinc-900 dark:text-zinc-100">{p.title}</span>
                        <div className="flex items-center gap-1.5">
                          <span className="px-2 py-0.5 rounded bg-zinc-100 dark:bg-zinc-800 text-zinc-700 dark:text-zinc-300 font-mono text-[10px]">
                            slot: {p.slot}
                          </span>
                          <span className="px-2 py-0.5 rounded bg-zinc-100 dark:bg-zinc-800 text-zinc-600 dark:text-zinc-300 font-mono text-[10px]">
                            {p.renderMode}
                          </span>
                        </div>
                      </div>
                      <div className="flex flex-wrap gap-1">
                        {p.permissions.map((perm) => (
                          <span
                            key={perm}
                            className="px-1.5 py-0.5 rounded bg-zinc-100 dark:bg-zinc-800 font-mono text-[10px] text-zinc-600 dark:text-zinc-300"
                          >
                            {perm}
                          </span>
                        ))}
                      </div>
                    </div>
                  ))
                )}
              </div>
            )}
          </div>
        )}
      </div>

      {diffModal && (
        <PermissionDiffModal
          open
          pluginId={diffModal.pluginId}
          pluginName={diffModal.pluginName}
          currentVersion={diffModal.currentVersion}
          targetVersion={diffModal.targetVersion}
          diff={diffModal.diff}
          busy={busyAction}
          onApprove={() => void handleApproveModal()}
          onReject={() => void handleRejectModal()}
          onClose={() => setDiffModal(null)}
        />
      )}
      {!diffModal && activeAlert && alertRule && (
        <PluginCleanupReminder
          alert={activeAlert}
          rule={alertRule}
          done={async () => {
            await loadAll();
            await onRefreshGlobal();
          }}
          onError={onToast}
        />
      )}
    </div>
  );
}
