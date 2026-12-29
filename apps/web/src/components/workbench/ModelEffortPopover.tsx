import { useEffect, useMemo, useRef, useState } from 'react';
import { Check, ChevronDown, ChevronRight, Cpu, Eye, RotateCcw, Sparkles, Zap } from 'lucide-react';
import {
  effortChoices,
  effortNames,
  type EnabledModelEntry,
} from '../../api';

function formatCtx(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(n % 1_000_000 === 0 ? 0 : 1)}M`;
  if (n >= 1_000) return `${Math.round(n / 1_000)}K`;
  return String(n);
}

const RANKED_EFFORTS = ['on', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];

function adviseEffort(prompt: string, available: string[]): { effort: string; reason: string } | null {
  const text = prompt.trim();
  if (text.length < 8 || available.length === 0) return null;
  const levels = RANKED_EFFORTS.filter((e) => available.includes(e));
  if (levels.length === 0) return null;
  const complex =
    text.length >= 600 ||
    /重构|架构|多步|证明|迁移|\b(refactor|architecture|prove|migration)\b/i.test(text);
  const debug = /排查|排障|调试|根因|报错|\b(debug|diagnose|troubleshoot)\b/i.test(text);
  const plan = /规划|计划|方案|设计|\b(plan|design)\b/i.test(text);
  const impl = text.length > 80 || /实现|修复|编写|编码|分析|测试|\b(implement|fix|analyze|code|build)\b/i.test(text);
  const [target, reason] = debug
    ? ['high', '排障定位']
    : complex
      ? ['high', '复杂架构任务']
      : plan
        ? ['high', '方案规划']
        : impl
          ? ['medium', '编码与分析']
          : ['low', '简单问询'];
  const ceiling = RANKED_EFFORTS.indexOf(target);
  const picked = levels.filter((e) => RANKED_EFFORTS.indexOf(e) <= ceiling).at(-1) ?? levels[0];
  return picked ? { effort: picked, reason } : null;
}

export function ModelEffortPopover({
  orderedModels,
  selectedProviderId,
  selectedModel,
  effort,
  promptText = '',
  disabled = false,
  onSelectModel,
  onEffort,
}: {
  orderedModels: EnabledModelEntry[];
  selectedProviderId: string;
  selectedModel: string;
  effort: string;
  promptText?: string;
  disabled?: boolean;
  onSelectModel: (providerId: string, modelId: string) => void;
  onEffort: (value: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [panelView, setPanelView] = useState<'effort' | 'models'>('effort');
  const rootRef = useRef<HTMLDivElement | null>(null);

  const selectedKey = selectedProviderId && selectedModel ? `${selectedProviderId}::${selectedModel}` : '';
  const currentEntry = orderedModels.find((e) => e.key === selectedKey) ?? null;
  const currentModel = currentEntry?.model;
  const efforts = useMemo(
    () => (currentModel?.supportsReasoning ? effortChoices(currentModel.limits?.efforts) ?? [] : []),
    [currentModel],
  );
  const hasReasoning = efforts.length > 0;

  // Build ordered slider stops: model default (if not explicitly in list) or exact efforts list
  const effectiveEffort = effort || currentModel?.effort || efforts[0] || '';
  const activeIdx = Math.max(
    0,
    efforts.findIndex((lv) => lv === effectiveEffort),
  );
  const activeLabel = effort
    ? effortNames[effort] ?? effort
    : currentModel?.effort
      ? effortNames[currentModel.effort] ?? currentModel.effort
      : '默认';
  const recommendation = useMemo(
    () => (hasReasoning ? adviseEffort(promptText, efforts) : null),
    [hasReasoning, promptText, efforts],
  );

  useEffect(() => {
    if (!open) return;
    function onDocPointerDown(e: MouseEvent) {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    }
    function onKeyDown(e: KeyboardEvent) {
      if (e.key === 'Escape') setOpen(false);
    }
    document.addEventListener('mousedown', onDocPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onDocPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [open]);

  function handleToggleOpen() {
    setOpen((prev) => {
      const next = !prev;
      if (next) {
        setPanelView(hasReasoning ? 'effort' : 'models');
      }
      return next;
    });
  }

  const sliderPct = efforts.length > 1 ? (activeIdx / (efforts.length - 1)) * 100 : 100;

  return (
    <div ref={rootRef} className="relative">
      <button
        type="button"
        aria-label="选择模型与思考强度"
        aria-expanded={open}
        onClick={handleToggleOpen}
        className={`inline-flex items-center gap-1.5 rounded-xl px-2.5 py-1.5 text-xs font-medium transition max-w-[260px] ${
          open
            ? 'bg-zinc-200/90 dark:bg-zinc-700 text-zinc-900 dark:text-zinc-100'
            : 'bg-zinc-100/90 dark:bg-zinc-800/90 text-zinc-700 dark:text-zinc-200 hover:bg-zinc-200/70 dark:hover:bg-zinc-700/80'
        }`}
      >
        <span className="truncate">
          {currentModel ? currentModel.displayName || currentModel.id : '未配置模型'}
        </span>
        {hasReasoning && (
          <span
            className={`shrink-0 px-1.5 py-0.5 rounded-md text-[11px] font-medium ${
              effort
                ? 'bg-indigo-500/15 text-indigo-600 dark:text-indigo-300'
                : 'text-zinc-500 dark:text-zinc-400'
            }`}
          >
            {activeLabel}
          </span>
        )}
        <ChevronDown
          className={`w-3.5 h-3.5 shrink-0 text-zinc-400 transition-transform ${open ? 'rotate-180' : ''}`}
        />
      </button>

      {open && (
        <div
          role="dialog"
          aria-label="模型与思考强度设置"
          className="absolute bottom-full left-0 mb-2 z-40 w-[300px] max-w-[calc(100vw-2rem)] rounded-2xl border border-zinc-200/90 dark:border-zinc-700/80 bg-white dark:bg-[#18181d] shadow-2xl overflow-hidden"
        >
          {panelView === 'effort' && hasReasoning ? (
            <div className="p-4 space-y-3.5">
              {/* Codex-style Header: icon | Effort Title + Model switcher link | Reset */}
              <div className="flex items-start justify-between gap-2">
                <span className="p-1.5 rounded-lg text-zinc-400" title="单次思考强度调节">
                  <Zap className="w-4 h-4" />
                </span>
                <div className="text-center min-w-0 flex-1">
                  <div className="text-base font-semibold text-indigo-600 dark:text-indigo-400 leading-tight">
                    {activeLabel}
                  </div>
                  <button
                    type="button"
                    onClick={() => setPanelView('models')}
                    className="mt-0.5 inline-flex items-center gap-0.5 text-xs text-zinc-500 dark:text-zinc-400 hover:text-zinc-900 dark:hover:text-zinc-100 transition max-w-full"
                  >
                    <span className="truncate">
                      {currentModel?.displayName || currentModel?.id}
                    </span>
                    <ChevronRight className="w-3.5 h-3.5 shrink-0" />
                  </button>
                </div>
                <button
                  type="button"
                  disabled={!effort || disabled}
                  onClick={() => onEffort('')}
                  title="恢复模型默认思考强度"
                  className="p-1.5 rounded-lg text-zinc-400 hover:text-zinc-700 dark:hover:text-zinc-200 hover:bg-zinc-100 dark:hover:bg-zinc-800 disabled:opacity-30 transition"
                >
                  <RotateCcw className="w-3.5 h-3.5" />
                </button>
              </div>

              {/* Tactile Pill Track Slider */}
              <div className="space-y-2">
                <div className="relative h-8 rounded-full bg-zinc-100 dark:bg-zinc-800 p-1 flex items-center select-none">
                  {/* Active filled bar */}
                  <div
                    aria-hidden="true"
                    className="absolute left-1 top-1 bottom-1 rounded-full bg-indigo-500 dark:bg-indigo-500 transition-all duration-150"
                    style={{
                      width:
                        efforts.length <= 1
                          ? 'calc(100% - 8px)'
                          : `calc(${sliderPct}% * (100% - 28px) / 100% + 24px)`,
                    }}
                  />
                  {/* Stop dots */}
                  <div className="relative z-10 w-full flex items-center justify-between px-2.5 pointer-events-none">
                    {efforts.map((lv, idx) => (
                      <span
                        key={lv}
                        className={`w-1.5 h-1.5 rounded-full transition ${
                          idx === activeIdx
                            ? 'opacity-0'
                            : idx < activeIdx
                              ? 'bg-white/60'
                              : 'bg-zinc-400/70 dark:bg-zinc-500'
                        }`}
                      />
                    ))}
                  </div>
                  {/* Floating thumb circle */}
                  <div
                    aria-hidden="true"
                    className="pointer-events-none absolute top-1 z-20 w-6 h-6 rounded-full bg-white shadow-md ring-1 ring-black/5 transition-all duration-150"
                    style={{
                      left:
                        efforts.length <= 1
                          ? 'calc(100% - 28px)'
                          : `calc(${sliderPct}% * (100% - 32px) / 100% + 4px)`,
                    }}
                  />
                  {/* Accessible range input */}
                  <input
                    type="range"
                    aria-label="本次思考强度"
                    min={0}
                    max={Math.max(0, efforts.length - 1)}
                    step={1}
                    disabled={disabled}
                    value={activeIdx}
                    onChange={(e) => {
                      const next = efforts[Number(e.target.value)];
                      if (next) onEffort(next);
                    }}
                    className="absolute inset-0 z-30 w-full h-full opacity-0 cursor-pointer disabled:cursor-not-allowed"
                  />
                </div>

                {/* Clickable Effort Labels Row */}
                <div className="flex items-center justify-between gap-1 px-0.5">
                  {efforts.map((lv, idx) => {
                    const isSelected = idx === activeIdx;
                    return (
                      <button
                        key={lv}
                        type="button"
                        disabled={disabled}
                        onClick={() => onEffort(lv)}
                        className={`text-[11px] px-1 py-0.5 rounded transition ${
                          isSelected
                            ? 'text-indigo-600 dark:text-indigo-400 font-semibold'
                            : 'text-zinc-400 hover:text-zinc-700 dark:hover:text-zinc-200'
                        }`}
                      >
                        {effortNames[lv] ?? lv}
                      </button>
                    );
                  })}
                </div>
              </div>

              {recommendation && (
                <div className="flex items-center justify-between gap-2 rounded-xl bg-indigo-50/70 dark:bg-indigo-950/30 border border-indigo-200/70 dark:border-indigo-800/50 px-2.5 py-1.5 text-[11px]">
                  <span className="text-indigo-700 dark:text-indigo-300 truncate">
                    建议: {effortNames[recommendation.effort] ?? recommendation.effort} ({recommendation.reason})
                  </span>
                  {recommendation.effort !== effectiveEffort && !disabled && (
                    <button
                      type="button"
                      onClick={() => onEffort(recommendation.effort)}
                      className="shrink-0 px-2 py-0.5 rounded-md bg-indigo-600 hover:bg-indigo-500 text-white font-medium transition"
                    >
                      采纳
                    </button>
                  )}
                </div>
              )}

              <div className="pt-1 border-t border-zinc-100 dark:border-zinc-800/90 flex items-center justify-between text-[11px] text-zinc-400">
                <span>{effort ? '仅对本次发送生效' : '当前使用模型默认档位'}</span>
                <button
                  type="button"
                  onClick={() => setPanelView('models')}
                  className="text-indigo-600 dark:text-indigo-400 hover:underline font-medium"
                >
                  切换模型 ({orderedModels.length})
                </button>
              </div>
            </div>
          ) : (
            <div className="p-2 space-y-1">
              <div className="px-2.5 py-1.5 flex items-center justify-between border-b border-zinc-100 dark:border-zinc-800/80">
                <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-zinc-800 dark:text-zinc-100">
                  <Cpu className="w-3.5 h-3.5 text-indigo-500" />
                  选择对话模型
                </span>
                {hasReasoning && (
                  <button
                    type="button"
                    onClick={() => setPanelView('effort')}
                    className="text-[11px] text-indigo-600 dark:text-indigo-400 hover:underline"
                  >
                    调整思考强度
                  </button>
                )}
              </div>

              {orderedModels.length === 0 ? (
                <div className="px-3 py-6 text-center text-xs text-zinc-400">
                  暂未配置可用模型，请前往设置添加供应商
                </div>
              ) : (
                <div className="max-h-64 overflow-y-auto space-y-0.5 py-1">
                  {orderedModels.map((entry) => {
                    const isSelected = entry.key === selectedKey;
                    const supportsR = Boolean(entry.model.supportsReasoning);
                    return (
                      <button
                        key={entry.key}
                        type="button"
                        onClick={() => {
                          onSelectModel(entry.providerId, entry.model.id);
                          const nextHasReasoning = Boolean(
                            entry.model.supportsReasoning &&
                              effortChoices(entry.model.limits?.efforts)?.length,
                          );
                          if (nextHasReasoning) {
                            setPanelView('effort');
                          } else {
                            setOpen(false);
                          }
                        }}
                        className={`w-full text-left px-2.5 py-2 rounded-xl flex items-center justify-between gap-2 transition ${
                          isSelected
                            ? 'bg-indigo-50/80 dark:bg-indigo-950/40 text-zinc-900 dark:text-zinc-100'
                            : 'text-zinc-700 dark:text-zinc-200 hover:bg-zinc-100 dark:hover:bg-zinc-800/80'
                        }`}
                      >
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center gap-1.5">
                            <span className="text-xs font-medium truncate">
                              {entry.model.displayName || entry.model.id}
                            </span>
                            {supportsR && (
                              <Sparkles
                                className="w-3 h-3 text-indigo-500 shrink-0"
                                aria-label="支持深度思考"
                              />
                            )}
                            {entry.model.supportsVision && (
                              <Eye
                                className="w-3 h-3 text-sky-500 shrink-0"
                                aria-label="支持视觉"
                              />
                            )}
                          </div>
                          <div className="text-[11px] text-zinc-400 flex items-center gap-2 mt-0.5">
                            <span className="truncate">{entry.providerName}</span>
                            <span className="font-mono tabular-nums shrink-0">
                              {formatCtx(entry.model.contextWindow)}
                            </span>
                          </div>
                        </div>
                        {isSelected && (
                          <Check className="w-4 h-4 text-indigo-600 dark:text-indigo-400 shrink-0" />
                        )}
                      </button>
                    );
                  })}
                </div>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
