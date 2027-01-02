import { AlertTriangle, ArrowRight, ShieldAlert, ShieldCheck, X } from 'lucide-react';
import type { PluginPermissionDiff } from '@harness/api-contracts';

export function PermissionDiffModal({
  open,
  pluginName,
  pluginId,
  currentVersion,
  targetVersion,
  diff,
  busy = false,
  onApprove,
  onReject,
  onClose,
}: {
  open: boolean;
  pluginName: string;
  pluginId: string;
  currentVersion?: string;
  targetVersion: string;
  diff: PluginPermissionDiff;
  busy?: boolean;
  onApprove: () => void;
  onReject: () => void;
  onClose: () => void;
}) {
  if (!open) return null;

  return (
    <div
      data-oa-overlay-surface="permission-diff"
      className="oa-overlay-surface fixed inset-x-0 bottom-0 z-50 bg-black/50 backdrop-blur-xs flex items-center justify-center p-4"
      onClick={onClose}
    >
      <div
        className="w-full max-w-lg rounded-2xl border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-[#141418] shadow-2xl overflow-hidden text-xs"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="px-5 py-4 border-b border-zinc-200/80 dark:border-zinc-800 flex items-start justify-between gap-3">
          <div className="flex items-start gap-2.5">
            {diff.hasEscalation ? (
              <ShieldAlert className="w-5 h-5 text-amber-500 shrink-0 mt-0.5" />
            ) : (
              <ShieldCheck className="w-5 h-5 text-emerald-500 shrink-0 mt-0.5" />
            )}
            <div className="space-y-1">
              <h3 className="text-sm font-semibold text-zinc-900 dark:text-zinc-100">
                {diff.hasEscalation ? '插件升级权限扩张审批' : '插件升级权限校验通过'}
              </h3>
              <div className="flex items-center gap-1.5 text-[11px] font-mono text-zinc-500">
                <span>{pluginName}</span>
                <span>({pluginId})</span>
                {currentVersion && (
                  <>
                    <span>v{currentVersion}</span>
                    <ArrowRight className="w-3 h-3" />
                  </>
                )}
                <span className="text-zinc-900 dark:text-zinc-100 font-semibold">v{targetVersion}</span>
              </div>
            </div>
          </div>
          <button data-oa-tip="" aria-label="关闭权限对比"
            type="button"
            onClick={onClose}
            className="p-1 rounded-lg text-zinc-400 hover:text-zinc-800 dark:hover:text-zinc-100"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Body */}
        <div className="p-5 space-y-3.5 max-h-[60vh] overflow-y-auto">
          <div
            className={`rounded-xl p-3 leading-relaxed border ${
              diff.hasEscalation
                ? 'border-amber-200 dark:border-amber-800/70 bg-amber-50/70 dark:bg-amber-950/25 text-amber-900 dark:text-amber-200'
                : 'border-emerald-200 dark:border-emerald-800/70 bg-emerald-50/70 dark:bg-emerald-950/25 text-emerald-900 dark:text-emerald-200'
            }`}
          >
            {diff.summary}
          </div>

          {diff.tierUpgrades.length > 0 && (
            <div className="space-y-1.5">
              <div className="font-semibold text-rose-600 dark:text-rose-400 flex items-center gap-1.5">
                <AlertTriangle className="w-3.5 h-3.5" />
                工具安全层级提升
              </div>
              <div className="space-y-1">
                {diff.tierUpgrades.map((t) => (
                  <div
                    key={t.toolName}
                    className="rounded-lg bg-rose-50/70 dark:bg-rose-950/25 border border-rose-200/70 dark:border-rose-900/60 px-3 py-1.5 font-mono text-[11px] flex items-center justify-between"
                  >
                    <span>{t.toolName}</span>
                    <span className="text-rose-600 dark:text-rose-300">
                      {t.from} {'->'} {t.to}
                    </span>
                  </div>
                ))}
              </div>
            </div>
          )}

          {diff.addedFsWritePaths.length > 0 && (
            <DiffListSection title="新增工作区写入路径 (fsWritePaths)" items={diff.addedFsWritePaths} tone="danger" />
          )}

          {diff.addedNetHttpsHosts.length > 0 && (
            <DiffListSection title="新增外网 HTTPS 域名 (netHttpsHosts)" items={diff.addedNetHttpsHosts} tone="danger" />
          )}

          {diff.addedSecretNames.length > 0 && (
            <DiffListSection title="新增密钥读取声明 (secretNames)" items={diff.addedSecretNames} tone="warning" />
          )}

          {diff.addedFsReadPaths.length > 0 && (
            <DiffListSection title="新增工作区读取路径 (fsReadPaths)" items={diff.addedFsReadPaths} tone="warning" />
          )}

          {diff.addedUiPermissions.length > 0 && (
            <div className="space-y-1.5">
              <div className="font-semibold text-amber-700 dark:text-amber-300">新增动态 UI 桥接权限</div>
              {diff.addedUiPermissions.map((entry) => (
                <div
                  key={entry.panelId}
                  className="rounded-lg border border-amber-200/70 dark:border-amber-900/60 bg-amber-50/50 dark:bg-amber-950/20 px-3 py-2 space-y-1"
                >
                  <div className="font-mono text-[11px] text-zinc-700 dark:text-zinc-300">
                    面板: {entry.panelId}
                  </div>
                  <div className="flex flex-wrap gap-1">
                    {entry.permissions.map((p) => (
                      <span
                        key={p}
                        className="px-1.5 py-0.5 rounded bg-amber-500/15 text-amber-800 dark:text-amber-200 font-mono text-[10px]"
                      >
                        +{p}
                      </span>
                    ))}
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>

        {/* Footer */}
        <div className="px-5 py-3.5 border-t border-zinc-200/80 dark:border-zinc-800 flex items-center justify-end gap-2 bg-zinc-50/70 dark:bg-zinc-900/40">
          <button
            type="button"
            disabled={busy}
            onClick={onReject}
            className="px-3.5 py-2 rounded-xl border border-zinc-200 dark:border-zinc-700 text-zinc-700 dark:text-zinc-200 hover:bg-zinc-100 dark:hover:bg-zinc-800 font-medium disabled:opacity-40"
          >
            拒绝并保留当前版本
          </button>
          <button
            type="button"
            disabled={busy}
            onClick={onApprove}
            className="px-4 py-2 rounded-xl font-medium bg-zinc-900 hover:bg-zinc-800 dark:bg-zinc-100 dark:hover:bg-zinc-200 text-white dark:text-zinc-900 disabled:opacity-40"
          >
            {busy ? '正在切换版本...' : diff.hasEscalation ? `批准扩权并切换至 v${targetVersion}` : `升级至 v${targetVersion}`}
          </button>
        </div>
      </div>
    </div>
  );
}

function DiffListSection({
  title,
  items,
  tone,
}: {
  title: string;
  items: string[];
  tone: 'danger' | 'warning';
}) {
  const cls =
    tone === 'danger'
      ? 'bg-rose-500/10 text-rose-700 dark:text-rose-300 border-rose-200/70 dark:border-rose-900/60'
      : 'bg-amber-500/10 text-amber-700 dark:text-amber-300 border-amber-200/70 dark:border-amber-900/60';
  return (
    <div className="space-y-1.5">
      <div className="font-semibold text-zinc-800 dark:text-zinc-200">{title}</div>
      <div className="flex flex-wrap gap-1.5">
        {items.map((item) => (
          <span key={item} className={`px-2 py-0.5 rounded-lg border font-mono text-[11px] ${cls}`}>
            +{item}
          </span>
        ))}
      </div>
    </div>
  );
}
