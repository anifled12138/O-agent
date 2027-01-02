import { useState } from 'react';
import {
  ArrowUp,
  ArrowDown,
  ArrowUpToLine,
  Eye,
  Brain,
  ExternalLink,
  EyeOff,
  Zap,
  Loader2,
  Layers,
} from 'lucide-react';
import {
  apiFetch,
  buildOrderedEnabledModels,
  type EnabledModelEntry,
  type ProviderItem,
} from '../../api';

function formatContext(tokens: number): string {
  if (tokens >= 1000000) return `${Math.round(tokens / 100000) / 10}M`;
  if (tokens >= 1000) return `${Math.round(tokens / 1000)}K`;
  return String(tokens);
}

export function GlobalModelsOverview({
  providers,
  modelOrder,
  onOrderChanged,
  onJumpToProvider,
  onRefresh,
  onToast,
}: {
  providers: ProviderItem[];
  modelOrder: string[];
  onOrderChanged: (nextOrder: string[]) => void;
  onJumpToProvider: (providerId: string) => void;
  onRefresh: () => Promise<void>;
  onToast: (msg: string, err?: boolean) => void;
}) {
  const [testingKey, setTestingKey] = useState<string | null>(null);
  const [testDetails, setTestDetails] = useState<Record<string, { ok: boolean; text: string }>>({});

  const ordered = buildOrderedEnabledModels(providers, modelOrder);

  async function persistOrder(nextKeys: string[]) {
    onOrderChanged(nextKeys);
    try {
      await apiFetch('/api/v2/models/order', {
        method: 'PUT',
        body: JSON.stringify({ order: nextKeys }),
      });
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), true);
    }
  }

  function moveItem(index: number, targetIndex: number) {
    if (targetIndex < 0 || targetIndex >= ordered.length || index === targetIndex) return;
    const keys = ordered.map((item) => item.key);
    const [moved] = keys.splice(index, 1);
    keys.splice(targetIndex, 0, moved);
    void persistOrder(keys);
  }

  async function handleHideModel(entry: EnabledModelEntry) {
    const prov = providers.find((p) => p.id === entry.providerId);
    if (!prov) return;
    const enabledCount = prov.models.filter((m) => m.enabled).length;
    if (enabledCount <= 1) {
      onToast(`供应商 "${prov.name}" 至少需要保留 1 个启用模型；如需停用请前往该供应商删除`, true);
      return;
    }
    const nextModels = prov.models.map((m) =>
      m.id === entry.model.id ? { ...m, enabled: false } : m,
    );
    const nextDefault =
      prov.model === entry.model.id
        ? nextModels.find((m) => m.enabled)?.id ?? ''
        : prov.model;
    try {
      await apiFetch(`/api/v2/providers/${prov.id}`, {
        method: 'PUT',
        body: JSON.stringify({ model: nextDefault, models: nextModels }),
      });
      await onRefresh();
      onToast(`已从对话框隐藏 ${entry.model.displayName || entry.model.id}`);
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), true);
    }
  }

  async function handleTest(entry: EnabledModelEntry) {
    setTestingKey(entry.key);
    try {
      const res = await apiFetch<{ reply: string; latencyMs: number }>('/api/v2/providers/test', {
        method: 'POST',
        body: JSON.stringify({ providerId: entry.providerId, model: entry.model.id }),
      });
      setTestDetails((prev) => ({
        ...prev,
        [entry.key]: { ok: true, text: `正常 / ${res.latencyMs}ms / "${res.reply}"` },
      }));
    } catch (err) {
      setTestDetails((prev) => ({
        ...prev,
        [entry.key]: { ok: false, text: err instanceof Error ? err.message : String(err) },
      }));
    } finally {
      setTestingKey(null);
    }
  }

  return (
    <div className="flex-1 min-w-0 space-y-4">
      <div className="rounded-2xl border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 px-5 py-4">
        <div className="flex items-center justify-between gap-3">
          <div>
            <h2 className="text-sm font-semibold text-zinc-900 dark:text-zinc-100 flex items-center gap-2">
              <Layers className="w-4 h-4 text-zinc-500" />
              已启用模型 ({ordered.length})
            </h2>
            <p className="text-xs text-zinc-400 mt-0.5">
              列表顺序即对话框模型菜单顺序
            </p>
          </div>
        </div>
      </div>

      <div className="rounded-2xl border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 p-4 space-y-2">
        {ordered.length === 0 ? (
          <div className="text-xs text-zinc-400 text-center py-12">
            还没有任何已启用的模型。请点击左侧「+ 添加」配置第一个 API 供应商。
          </div>
        ) : (
          ordered.map((entry, idx) => {
            const detail = testDetails[entry.key];
            return (
              <div
                key={entry.key}
                className="rounded-xl border border-zinc-200/80 dark:border-zinc-800 bg-zinc-50/50 dark:bg-zinc-950/60 px-3.5 py-2.5 flex items-center justify-between gap-3"
              >
                <div className="flex items-center gap-3 min-w-0 flex-1">
                  <span className="font-mono text-[11px] text-zinc-400 w-5 text-center shrink-0">
                    #{idx + 1}
                  </span>
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-1.5 flex-wrap">
                      <span className="text-xs font-semibold text-zinc-900 dark:text-zinc-100 truncate">
                        {entry.model.displayName || entry.model.id}
                      </span>
                      {entry.model.displayName && (
                        <span className="font-mono text-[10px] text-zinc-400">({entry.model.id})</span>
                      )}
                      <button
                        type="button"
                        onClick={() => onJumpToProvider(entry.providerId)}
                        className="inline-flex items-center gap-1 text-[10px] px-2 py-0.5 rounded-full bg-zinc-200/80 dark:bg-zinc-800 text-zinc-700 dark:text-zinc-300 hover:bg-zinc-300/70 dark:hover:bg-zinc-700 transition"
                        title="跳转到该供应商配置"
                      >
                        {entry.providerName}
                        <ExternalLink className="w-2.5 h-2.5" />
                      </button>
                      <span className="font-mono text-[10px] px-1.5 py-0.5 rounded bg-zinc-100 dark:bg-zinc-800 text-zinc-500">
                        {formatContext(entry.model.contextWindow)}
                      </span>
                      {entry.model.supportsVision && (
                        <span className="inline-flex items-center gap-0.5 text-[10px] px-1.5 py-0.5 rounded bg-zinc-100 dark:bg-zinc-800 text-zinc-600 dark:text-zinc-300">
                          <Eye className="w-2.5 h-2.5" /> 视觉
                        </span>
                      )}
                      {entry.model.supportsReasoning && (
                        <span className="inline-flex items-center gap-0.5 text-[10px] px-1.5 py-0.5 rounded bg-zinc-100 dark:bg-zinc-800 text-zinc-600 dark:text-zinc-300">
                          <Brain className="w-2.5 h-2.5" /> 思考
                        </span>
                      )}
                    </div>
                    {detail && (
                      <div
                        className={`text-[11px] mt-0.5 truncate ${
                          detail.ok ? 'text-emerald-600 dark:text-emerald-400' : 'text-rose-500'
                        }`}
                      >
                        {detail.text}
                      </div>
                    )}
                  </div>
                </div>

                {/* Reorder + Quick Actions */}
                <div className="flex items-center gap-1 shrink-0">
                  <button
                    type="button"
                    onClick={() => moveItem(idx, 0)}
                    disabled={idx === 0}
                    className="p-1.5 rounded-lg text-zinc-400 hover:text-zinc-900 dark:hover:text-zinc-100 hover:bg-zinc-200/60 dark:hover:bg-zinc-800 disabled:opacity-25 transition"
                    aria-label="置顶" data-oa-tip=""
                  >
                    <ArrowUpToLine className="w-3.5 h-3.5" />
                  </button>
                  <button
                    type="button"
                    onClick={() => moveItem(idx, idx - 1)}
                    disabled={idx === 0}
                    className="p-1.5 rounded-lg text-zinc-400 hover:text-zinc-900 dark:hover:text-zinc-100 hover:bg-zinc-200/60 dark:hover:bg-zinc-800 disabled:opacity-25 transition"
                    aria-label="上移" data-oa-tip=""
                  >
                    <ArrowUp className="w-3.5 h-3.5" />
                  </button>
                  <button
                    type="button"
                    onClick={() => moveItem(idx, idx + 1)}
                    disabled={idx === ordered.length - 1}
                    className="p-1.5 rounded-lg text-zinc-400 hover:text-zinc-900 dark:hover:text-zinc-100 hover:bg-zinc-200/60 dark:hover:bg-zinc-800 disabled:opacity-25 transition"
                    aria-label="下移" data-oa-tip=""
                  >
                    <ArrowDown className="w-3.5 h-3.5" />
                  </button>
                  <button
                    type="button"
                    onClick={() => void handleTest(entry)}
                    disabled={testingKey === entry.key}
                    className="p-1.5 rounded-lg text-zinc-400 hover:text-zinc-900 dark:hover:text-zinc-100 hover:bg-zinc-200/60 dark:hover:bg-zinc-800 transition"
                    aria-label="测试连通性" data-oa-tip=""
                  >
                    {testingKey === entry.key ? (
                      <Loader2 className="w-3.5 h-3.5 animate-spin text-zinc-600 dark:text-zinc-300" />
                    ) : (
                      <Zap className="w-3.5 h-3.5" />
                    )}
                  </button>
                  <button
                    type="button"
                    onClick={() => void handleHideModel(entry)}
                    className="p-1.5 rounded-lg text-zinc-400 hover:text-rose-500 hover:bg-rose-50 dark:hover:bg-rose-950/30 transition"
                    aria-label="从对话框隐藏" data-oa-tip=""
                  >
                    <EyeOff className="w-3.5 h-3.5" />
                  </button>
                </div>
              </div>
            );
          })
        )}
      </div>
    </div>
  );
}
