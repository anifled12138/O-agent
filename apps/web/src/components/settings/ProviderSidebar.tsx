import { Plus, CheckCircle2, KeyRound, Layers } from 'lucide-react';
import type { ProviderItem } from '../../api';

export type ProviderSidebarMode = 'overview' | 'create' | 'provider';

export function ProviderSidebar({
  providers,
  mode,
  selectedId,
  totalEnabledModels,
  onSelectOverview,
  onSelectProvider,
  onCreateNew,
}: {
  providers: ProviderItem[];
  mode: ProviderSidebarMode;
  selectedId: string | null;
  totalEnabledModels: number;
  onSelectOverview: () => void;
  onSelectProvider: (provider: ProviderItem) => void;
  onCreateNew: () => void;
}) {
  return (
    <div className="w-full md:w-64 shrink-0 flex flex-col gap-3">
      {/* Pinned Global Enabled Models Overview */}
      <button
        type="button"
        onClick={onSelectOverview}
        className={`w-full text-left rounded-2xl border px-3.5 py-3 transition flex items-center justify-between gap-2 ${
          mode === 'overview'
            ? 'border-indigo-400 dark:border-indigo-500/60 bg-indigo-50/70 dark:bg-indigo-500/15 shadow-2xs'
            : 'border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 hover:bg-zinc-50 dark:hover:bg-zinc-800/60'
        }`}
      >
        <div className="flex items-center gap-2 min-w-0">
          <Layers className="w-4 h-4 text-indigo-500 shrink-0" />
          <div className="min-w-0">
            <div className="text-xs font-semibold text-zinc-900 dark:text-zinc-100 truncate">
              全部已启用模型
            </div>
            <div className="text-[11px] text-zinc-400 truncate">跨渠道总览与排序</div>
          </div>
        </div>
        <span className="font-mono text-xs px-2 py-0.5 rounded-full bg-white dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-700 text-zinc-700 dark:text-zinc-200 shrink-0">
          {totalEnabledModels}
        </span>
      </button>

      {/* Individual API Providers */}
      <div className="space-y-2">
        <div className="flex items-center justify-between px-1">
          <span className="text-xs font-semibold text-zinc-500 dark:text-zinc-400">
            API 供应商 ({providers.length})
          </span>
          <button
            type="button"
            onClick={onCreateNew}
            className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-zinc-900 dark:bg-zinc-100 text-white dark:text-zinc-900 text-xs font-medium hover:opacity-90 transition"
          >
            <Plus className="w-3.5 h-3.5" />
            添加
          </button>
        </div>

        <div className="rounded-2xl border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 p-2 space-y-1">
          {mode === 'create' && (
            <div className="rounded-xl px-3 py-2.5 bg-indigo-50 dark:bg-indigo-500/15 border border-indigo-200 dark:border-indigo-500/40 text-xs font-medium text-indigo-700 dark:text-indigo-300 flex items-center gap-2">
              <KeyRound className="w-3.5 h-3.5 shrink-0" />
              新建供应商（未保存）
            </div>
          )}

          {providers.length === 0 && mode !== 'create' ? (
            <div className="text-xs text-zinc-400 text-center py-6 px-2">
              尚未配置供应商，点击右上角「添加」开始。
            </div>
          ) : (
            providers.map((p) => {
              const active = mode === 'provider' && selectedId === p.id;
              const enabledCount = (p.models?.filter((m) => m.enabled).length ?? p.enabledModels?.length) || 1;
              const totalCount = p.models?.length || enabledCount;
              return (
                <button
                  key={p.id}
                  type="button"
                  onClick={() => onSelectProvider(p)}
                  className={`w-full text-left rounded-xl px-3 py-2.5 transition border ${
                    active
                      ? 'bg-zinc-100 dark:bg-zinc-800 border-zinc-300 dark:border-zinc-700 shadow-2xs'
                      : 'bg-transparent border-transparent hover:bg-zinc-50 dark:hover:bg-zinc-800/50'
                  }`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-xs font-semibold text-zinc-900 dark:text-zinc-100 truncate">
                      {p.name}
                    </span>
                    {p.isDefault && (
                      <span className="inline-flex items-center gap-0.5 text-[10px] text-emerald-600 dark:text-emerald-400 shrink-0">
                        <CheckCircle2 className="w-3 h-3" /> 默认
                      </span>
                    )}
                  </div>
                  <div className="flex items-center justify-between gap-2 mt-1 text-[11px] text-zinc-400">
                    <span className="font-mono truncate">{p.kind}</span>
                    <span className="shrink-0">
                      已启用 {enabledCount}/{totalCount}
                    </span>
                  </div>
                </button>
              );
            })
          )}
        </div>
      </div>
    </div>
  );
}
