import { useEffect, useMemo, useRef, useState } from 'react';
import { Check, ChevronDown, ChevronRight, Cpu, Eye, Sparkles, Zap } from 'lucide-react';
import {
  effortChoices,
  effortNames,
  recommendedEffortForModel,
  type EnabledModelEntry,
} from '../../api';

function formatCtx(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(n % 1_000_000 === 0 ? 0 : 1)}M`;
  if (n >= 1_000) return `${Math.round(n / 1_000)}K`;
  return String(n);
}

export function ModelEffortPopover({
  orderedModels,
  selectedProviderId,
  selectedModel,
  effort,
  effortByModel = {},
  disabled = false,
  onSelectModel,
  onEffort,
}: {
  orderedModels: EnabledModelEntry[];
  selectedProviderId: string;
  selectedModel: string;
  effort: string;
  effortByModel?: Record<string, string>;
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

  const recommended = useMemo(() => recommendedEffortForModel(currentModel), [currentModel]);
  const effectiveEffort =
    effort && efforts.includes(effort)
      ? effort
      : recommended && efforts.includes(recommended)
        ? recommended
        : efforts[0] ?? '';
  const activeIdx = Math.max(
    0,
    efforts.findIndex((lv) => lv === effectiveEffort),
  );
  const activeLabel = effectiveEffort ? effortNames[effectiveEffort] ?? effectiveEffort : '';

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
        {hasReasoning && activeLabel && (
          <span className="shrink-0 px-1.5 py-0.5 rounded-md text-[11px] font-medium bg-zinc-900/8 text-zinc-800 dark:bg-zinc-100/12 dark:text-zinc-200">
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
              {/* Header: Effort level + switch model */}
              <div className="flex items-start justify-between gap-2">
                <span className="p-1.5 rounded-lg text-zinc-400" title="思考强度">
                  <Zap className="w-4 h-4" />
                </span>
                <div className="text-center min-w-0 flex-1">
                  <div className="inline-flex items-center gap-1.5 justify-center">
                    <span className="text-base font-semibold text-zinc-900 dark:text-zinc-100 leading-tight">
                      {activeLabel}
                    </span>
                    {effectiveEffort === recommended && (
                      <span className="px-1.5 py-0.5 rounded-md text-[10px] font-medium bg-zinc-100 dark:bg-zinc-800 text-zinc-500 dark:text-zinc-400">
                        推荐
                      </span>
                    )}
                  </div>
                  <button
                    type="button"
                    onClick={() => setPanelView('models')}
                    className="mt-0.5 mx-auto flex items-center justify-center gap-0.5 text-xs text-zinc-500 dark:text-zinc-400 hover:text-zinc-900 dark:hover:text-zinc-100 transition max-w-full"
                  >
                    <span className="truncate">
                      {currentModel?.displayName || currentModel?.id}
                    </span>
                    <ChevronRight className="w-3.5 h-3.5 shrink-0" />
                  </button>
                </div>
                <span className="w-7 shrink-0" aria-hidden="true" />
              </div>

              {/* Tactile Pill Track Slider */}
              <div className="space-y-2">
                <div className="relative h-8 rounded-full bg-zinc-100 dark:bg-zinc-800 p-1 flex items-center select-none">
                  <div
                    aria-hidden="true"
                    className="absolute left-1 top-1 bottom-1 rounded-full bg-zinc-900 dark:bg-zinc-100 transition-all duration-150"
                    style={{
                      width:
                        efforts.length <= 1
                          ? 'calc(100% - 8px)'
                          : `calc(${sliderPct}% * (100% - 28px) / 100% + 24px)`,
                    }}
                  />
                  <div className="relative z-10 w-full flex items-center justify-between px-2.5 pointer-events-none">
                    {efforts.map((lv, idx) => (
                      <span
                        key={lv}
                        className={`w-1.5 h-1.5 rounded-full transition ${
                          idx === activeIdx
                            ? 'opacity-0'
                            : idx < activeIdx
                              ? 'bg-white/60 dark:bg-zinc-900/50'
                              : 'bg-zinc-400/70 dark:bg-zinc-500'
                        }`}
                      />
                    ))}
                  </div>
                  <div
                    aria-hidden="true"
                    className="pointer-events-none absolute top-1 z-20 w-6 h-6 rounded-full bg-white dark:bg-zinc-900 shadow-md ring-1 ring-black/10 dark:ring-white/15 transition-all duration-150"
                    style={{
                      left:
                        efforts.length <= 1
                          ? 'calc(100% - 28px)'
                          : `calc(${sliderPct}% * (100% - 32px) / 100% + 4px)`,
                    }}
                  />
                  <input
                    type="range"
                    aria-label="思考强度"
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
                            ? 'text-zinc-900 dark:text-zinc-100 font-semibold'
                            : 'text-zinc-400 hover:text-zinc-700 dark:hover:text-zinc-200'
                        }`}
                      >
                        {effortNames[lv] ?? lv}
                      </button>
                    );
                  })}
                </div>
              </div>

              <div className="pt-1.5 border-t border-zinc-100 dark:border-zinc-800/90 flex items-center justify-between text-[11px] text-zinc-400">
                <span>新对话将沿用此选择</span>
                <button
                  type="button"
                  onClick={() => setPanelView('models')}
                  className="text-zinc-700 dark:text-zinc-200 hover:underline font-medium"
                >
                  切换模型 ({orderedModels.length})
                </button>
              </div>
            </div>
          ) : (
            <div className="p-2 space-y-1">
              <div className="px-2.5 py-1.5 flex items-center justify-between border-b border-zinc-100 dark:border-zinc-800/80">
                <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-zinc-800 dark:text-zinc-100">
                  <Cpu className="w-3.5 h-3.5 text-zinc-500" />
                  模型
                </span>
                {hasReasoning && (
                  <button
                    type="button"
                    onClick={() => setPanelView('effort')}
                    className="text-[11px] text-zinc-600 dark:text-zinc-300 hover:underline"
                  >
                    思考强度
                  </button>
                )}
              </div>

              {orderedModels.length === 0 ? (
                <div className="px-3 py-6 text-center text-xs text-zinc-400">
                  暂无可用模型
                </div>
              ) : (
                <div className="max-h-64 overflow-y-auto space-y-0.5 py-1">
                  {orderedModels.map((entry) => {
                    const isSelected = entry.key === selectedKey;
                    const modelEfforts = entry.model.supportsReasoning
                      ? effortChoices(entry.model.limits?.efforts) ?? []
                      : [];
                    const savedForModel = effortByModel[entry.key];
                    const displayEffort =
                      isSelected && effectiveEffort
                        ? effectiveEffort
                        : savedForModel && modelEfforts.includes(savedForModel)
                          ? savedForModel
                          : recommendedEffortForModel(entry.model);
                    const effortLabel = displayEffort ? effortNames[displayEffort] ?? displayEffort : '';
                    return (
                      <button
                        key={entry.key}
                        type="button"
                        onClick={() => {
                          onSelectModel(entry.providerId, entry.model.id);
                          if (modelEfforts.length > 0) {
                            setPanelView('effort');
                          } else {
                            setOpen(false);
                          }
                        }}
                        className={`w-full text-left px-2.5 py-2 rounded-xl flex items-center justify-between gap-2 transition ${
                          isSelected
                            ? 'bg-zinc-100 dark:bg-zinc-800 text-zinc-900 dark:text-zinc-100'
                            : 'text-zinc-700 dark:text-zinc-200 hover:bg-zinc-100/70 dark:hover:bg-zinc-800/60'
                        }`}
                      >
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center gap-1.5">
                            <span className="text-xs font-medium truncate">
                              {entry.model.displayName || entry.model.id}
                            </span>
                            {effortLabel && (
                              <span className="text-[11px] text-zinc-500 dark:text-zinc-400 shrink-0">
                                {effortLabel}
                              </span>
                            )}
                            {entry.model.supportsReasoning && !effortLabel && (
                              <Sparkles
                                className="w-3 h-3 text-zinc-400 shrink-0"
                                aria-label="支持深度思考"
                              />
                            )}
                            {entry.model.supportsVision && (
                              <Eye
                                className="w-3 h-3 text-zinc-400 shrink-0"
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
                        {isSelected ? (
                          <Check className="w-4 h-4 text-zinc-900 dark:text-zinc-100 shrink-0" />
                        ) : modelEfforts.length > 0 ? (
                          <ChevronRight className="w-3.5 h-3.5 text-zinc-400 shrink-0" />
                        ) : null}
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
