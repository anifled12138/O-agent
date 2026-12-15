import { useState } from 'react';
import {
  SlidersHorizontal,
  Star,
  Trash2,
  Zap,
  Loader2,
  Eye,
  Brain,
  Check,
} from 'lucide-react';
import type { ModelOption } from '../../api';

const CONTEXT_PRESETS = [
  { label: '32K', value: 32768 },
  { label: '64K', value: 65536 },
  { label: '128K', value: 128000 },
  { label: '200K', value: 200000 },
  { label: '1M', value: 1000000 },
];

function formatContext(tokens: number): string {
  if (tokens >= 1000000) return `${Math.round(tokens / 100000) / 10}M`;
  if (tokens >= 1000) return `${Math.round(tokens / 1000)}K`;
  return String(tokens);
}

export function ModelRowEditor({
  model,
  isDefault,
  suggestions,
  testState,
  onToggleEnabled,
  onSetDefault,
  onUpdate,
  onDelete,
  onTest,
}: {
  model: ModelOption;
  isDefault: boolean;
  suggestions?: string[];
  testState?: { status: 'testing' | 'ok' | 'error'; detail?: string };
  onToggleEnabled: () => void;
  onSetDefault: () => void;
  onUpdate: (oldId: string, updated: ModelOption) => void;
  onDelete: () => void;
  onTest: () => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const [draftId, setDraftId] = useState(model.id);
  const [draftAlias, setDraftAlias] = useState(model.displayName ?? '');
  const [draftCtx, setDraftCtx] = useState(String(model.contextWindow || 128000));
  const [draftVision, setDraftVision] = useState(Boolean(model.supportsVision));
  const [draftReasoning, setDraftReasoning] = useState(Boolean(model.supportsReasoning));

  function openEditor() {
    setDraftId(model.id);
    setDraftAlias(model.displayName ?? '');
    setDraftCtx(String(model.contextWindow || 128000));
    setDraftVision(Boolean(model.supportsVision));
    setDraftReasoning(Boolean(model.supportsReasoning));
    setExpanded(true);
  }

  function applyEdit() {
    const cleanId = draftId.trim();
    if (!cleanId) return;
    const parsedCtx = Math.max(4096, Number(draftCtx) || 128000);
    onUpdate(model.id, {
      ...model,
      id: cleanId,
      displayName: draftAlias.trim() || undefined,
      contextWindow: parsedCtx,
      supportsVision: draftVision,
      supportsReasoning: draftReasoning,
    });
    setExpanded(false);
  }

  return (
    <div
      className={`rounded-xl border transition ${
        expanded
          ? 'border-indigo-400 dark:border-indigo-500/60 bg-white dark:bg-zinc-900 shadow-xs'
          : model.enabled
            ? 'border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-900'
            : 'border-transparent bg-zinc-50/70 dark:bg-zinc-950/60 hover:border-zinc-200 dark:hover:border-zinc-800'
      }`}
    >
      {/* Compact Row */}
      <div className="px-3 py-2.5 flex items-center justify-between gap-2">
        <div className="flex items-center gap-2.5 min-w-0 flex-1">
          {/* Toggle Switch */}
          <button
            type="button"
            role="switch"
            aria-checked={model.enabled}
            onClick={onToggleEnabled}
            className={`w-8 h-4.5 rounded-full transition-colors relative shrink-0 ${
              model.enabled ? 'bg-zinc-900 dark:bg-zinc-100' : 'bg-zinc-300 dark:bg-zinc-700'
            }`}
            title={model.enabled ? '已在对话框显示，点击隐藏' : '点击启用并在对话框显示'}
          >
            <span
              className={`block w-3.5 h-3.5 rounded-full bg-white dark:bg-zinc-900 transition-transform ${
                model.enabled ? 'translate-x-4' : 'translate-x-0.5'
              }`}
            />
          </button>

          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-1.5 flex-wrap">
              <span
                className={`text-xs font-medium truncate ${
                  model.enabled ? 'text-zinc-900 dark:text-zinc-100' : 'text-zinc-500 dark:text-zinc-400'
                }`}
              >
                {model.displayName || model.id}
              </span>
              {model.displayName && (
                <span className="font-mono text-[10px] text-zinc-400 truncate">({model.id})</span>
              )}
              <span className="font-mono text-[10px] px-1.5 py-0.5 rounded bg-zinc-100 dark:bg-zinc-800 text-zinc-500 dark:text-zinc-400">
                {formatContext(model.contextWindow)}
              </span>
              {model.supportsVision && (
                <span className="inline-flex items-center gap-0.5 text-[10px] px-1.5 py-0.5 rounded bg-sky-50 dark:bg-sky-500/15 text-sky-600 dark:text-sky-300">
                  <Eye className="w-2.5 h-2.5" /> 视觉
                </span>
              )}
              {model.supportsReasoning && (
                <span className="inline-flex items-center gap-0.5 text-[10px] px-1.5 py-0.5 rounded bg-violet-50 dark:bg-violet-500/15 text-violet-600 dark:text-violet-300">
                  <Brain className="w-2.5 h-2.5" /> 思考
                </span>
              )}
              {isDefault && model.enabled && (
                <span className="text-[10px] px-1.5 py-0.5 rounded bg-amber-50 dark:bg-amber-500/15 text-amber-700 dark:text-amber-300 font-medium">
                  默认
                </span>
              )}
              {model.missingUpstream && (
                <span
                  className="text-[10px] px-1.5 py-0.5 rounded bg-rose-50 dark:bg-rose-500/15 text-rose-600 dark:text-rose-300"
                  title="上次从接口拉取模型列表时未包含此模型，可能已下线或改名"
                >
                  接口已下线
                </span>
              )}
            </div>
            {testState && testState.status !== 'testing' && (
              <div
                className={`text-[11px] mt-0.5 truncate ${
                  testState.status === 'ok' ? 'text-emerald-600 dark:text-emerald-400' : 'text-rose-500'
                }`}
              >
                {testState.detail}
              </div>
            )}
          </div>
        </div>

        {/* Inline Action Buttons */}
        <div className="flex items-center gap-1 shrink-0">
          <button
            type="button"
            onClick={onTest}
            disabled={testState?.status === 'testing'}
            className="inline-flex items-center gap-1 px-2 py-1 rounded-lg text-[11px] text-zinc-500 hover:text-zinc-900 dark:hover:text-zinc-100 hover:bg-zinc-100 dark:hover:bg-zinc-800 transition"
            title="测试此模型连通性"
          >
            {testState?.status === 'testing' ? (
              <Loader2 className="w-3 h-3 animate-spin text-indigo-500" />
            ) : (
              <Zap className="w-3 h-3" />
            )}
            <span className="hidden sm:inline">测试</span>
          </button>

          {model.enabled && !isDefault && (
            <button
              type="button"
              onClick={onSetDefault}
              className="p-1.5 rounded-lg text-zinc-400 hover:text-amber-500 hover:bg-zinc-100 dark:hover:bg-zinc-800 transition"
              title="设为该供应商默认模型"
            >
              <Star className="w-3.5 h-3.5" />
            </button>
          )}

          <button
            type="button"
            onClick={() => (expanded ? setExpanded(false) : openEditor())}
            className={`inline-flex items-center gap-1 px-2 py-1 rounded-lg text-[11px] transition ${
              expanded
                ? 'bg-indigo-50 dark:bg-indigo-500/20 text-indigo-600 dark:text-indigo-300 font-medium'
                : 'text-zinc-500 hover:text-zinc-900 dark:hover:text-zinc-100 hover:bg-zinc-100 dark:hover:bg-zinc-800'
            }`}
            title="修改模型 ID、别名、上下文窗口与能力"
          >
            <SlidersHorizontal className="w-3 h-3" />
            <span>配置</span>
          </button>

          <button
            type="button"
            onClick={onDelete}
            className="p-1.5 rounded-lg text-zinc-400 hover:text-rose-500 hover:bg-rose-50 dark:hover:bg-rose-950/30 transition"
            title="移除该模型"
          >
            <Trash2 className="w-3.5 h-3.5" />
          </button>
        </div>
      </div>

      {/* In-Place Expanded Per-Model Editor */}
      {expanded && (
        <div className="px-3.5 pb-3.5 pt-2.5 border-t border-zinc-100 dark:border-zinc-800 space-y-3 bg-zinc-50/60 dark:bg-zinc-950/40 rounded-b-xl">
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
            <div>
              <label className="block text-[11px] text-zinc-500 mb-1">模型 ID（可下拉选择或手动输入）</label>
              <input
                list={`model-suggestions-${model.id}`}
                value={draftId}
                onChange={(e) => setDraftId(e.target.value)}
                onKeyDown={(e) => {
                  if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                  if (e.key === 'Enter') applyEdit();
                }}
                className="w-full rounded-lg border border-zinc-200 dark:border-zinc-700 bg-white dark:bg-zinc-900 px-2.5 py-1.5 text-xs font-mono"
              />
              {suggestions && suggestions.length > 0 && (
                <datalist id={`model-suggestions-${model.id}`}>
                  {suggestions.map((s) => (
                    <option key={s} value={s} />
                  ))}
                </datalist>
              )}
            </div>
            <div>
              <label className="block text-[11px] text-zinc-500 mb-1">自定义显示名（可选）</label>
              <input
                value={draftAlias}
                onChange={(e) => setDraftAlias(e.target.value)}
                onKeyDown={(e) => {
                  if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                  if (e.key === 'Enter') applyEdit();
                }}
                placeholder={draftId}
                className="w-full rounded-lg border border-zinc-200 dark:border-zinc-700 bg-white dark:bg-zinc-900 px-2.5 py-1.5 text-xs"
              />
            </div>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="text-[11px] text-zinc-500 mr-1">上下文窗口:</span>
              {CONTEXT_PRESETS.map((p) => (
                <button
                  key={p.label}
                  type="button"
                  onClick={() => setDraftCtx(String(p.value))}
                  className={`px-2 py-0.5 rounded-md text-[11px] font-mono border transition ${
                    Number(draftCtx) === p.value
                      ? 'bg-zinc-900 text-white border-zinc-900 dark:bg-zinc-100 dark:text-zinc-900 dark:border-zinc-100'
                      : 'bg-white dark:bg-zinc-900 text-zinc-600 dark:text-zinc-300 border-zinc-200 dark:border-zinc-700 hover:bg-zinc-100 dark:hover:bg-zinc-800'
                  }`}
                >
                  {p.label}
                </button>
              ))}
              <input
                type="number"
                min={4096}
                step={1024}
                value={draftCtx}
                onChange={(e) => setDraftCtx(e.target.value)}
                className="w-24 rounded-md border border-zinc-200 dark:border-zinc-700 bg-white dark:bg-zinc-900 px-2 py-0.5 text-[11px] font-mono"
              />
            </div>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
            <div className="flex items-center gap-4 text-xs text-zinc-600 dark:text-zinc-300">
              <label className="inline-flex items-center gap-1.5 cursor-pointer">
                <input
                  type="checkbox"
                  checked={draftVision}
                  onChange={(e) => setDraftVision(e.target.checked)}
                  className="rounded accent-indigo-600"
                />
                支持图片输入 (Vision)
              </label>
              <label className="inline-flex items-center gap-1.5 cursor-pointer">
                <input
                  type="checkbox"
                  checked={draftReasoning}
                  onChange={(e) => setDraftReasoning(e.target.checked)}
                  className="rounded accent-indigo-600"
                />
                支持思考过程 (Reasoning)
              </label>
            </div>

            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => setExpanded(false)}
                className="px-2.5 py-1 rounded-lg text-xs text-zinc-500 hover:bg-zinc-200/60 dark:hover:bg-zinc-800"
              >
                取消
              </button>
              <button
                type="button"
                onClick={applyEdit}
                disabled={!draftId.trim()}
                className="inline-flex items-center gap-1 px-3 py-1 rounded-lg bg-indigo-600 hover:bg-indigo-500 text-white text-xs font-medium disabled:opacity-40"
              >
                <Check className="w-3.5 h-3.5" />
                应用修改
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
