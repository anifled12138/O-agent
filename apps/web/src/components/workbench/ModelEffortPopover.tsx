import { useEffect, useMemo, useRef, useState } from 'react';
import { Check, ChevronDown, ChevronRight, Eye, Sparkles } from 'lucide-react';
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
    () => {
      if (!currentModel) return [];
      const levels = currentModel.supportsReasoning ? effortChoices(currentModel.limits?.efforts) : undefined;
      return [...(levels ?? ['']), 'adaptive'];
    },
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
        setPanelView(hasReasoning && (currentModel?.supportsReasoning || effort === 'adaptive') ? 'effort' : 'models');
      }
      return next;
    });
  }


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
          {panelView === 'effort' ? (
            <div className="p-4 space-y-3.5">
              {/* Centered Effort Level + Model Switcher */}
              <div className="text-center min-w-0">
                {hasReasoning ? (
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
                ) : null}
                <button
                  type="button"
                  onClick={() => setPanelView('models')}
                  className={`${hasReasoning ? 'mt-0.5 text-xs text-zinc-500 dark:text-zinc-400' : 'text-sm font-semibold text-zinc-900 dark:text-zinc-100'} mx-auto flex items-center justify-center gap-0.5 hover:text-zinc-900 dark:hover:text-zinc-100 transition max-w-full`}
                >
                  <span className="truncate">
                    {currentModel?.displayName || currentModel?.id || '未配置模型'}
                  </span>
                  <ChevronRight className="w-3.5 h-3.5 shrink-0" />
                </button>
              </div>

              {hasReasoning ? (
                <div role="group" aria-label="思考强度"
                  className="grid grid-flow-col auto-cols-fr gap-1 rounded-xl bg-zinc-100 dark:bg-white/[.06] p-1">
                  {efforts.map((lv, idx) => (
                    <button key={lv} type="button" aria-pressed={idx === activeIdx} disabled={disabled}
                      title={lv === 'adaptive' ? '每轮额外请求当前模型判断思考深度、工具范围和验收方式' : undefined}
                      onClick={() => onEffort(lv)}
                      onKeyDown={event => {
                        const direction = event.key === 'ArrowRight' ? 1 : event.key === 'ArrowLeft' ? -1 : 0;
                        if (!direction) return;
                        event.preventDefault();
                        const next = event.currentTarget.parentElement?.children[idx + direction] as HTMLButtonElement | undefined;
                        next?.focus();
                        next?.click();
                      }}
                      className={`rounded-lg py-2 text-xs font-medium transition-colors focus-visible:outline-offset-2
                        ${idx === activeIdx
                          ? 'bg-white shadow-sm ring-1 ring-black/5 text-zinc-950 dark:bg-zinc-100 dark:text-zinc-950'
                          : 'text-zinc-600 dark:text-zinc-300 hover:bg-black/5 dark:hover:bg-white/10'}`}>
                      {effortNames[lv] ?? lv}
                    </button>
                  ))}
                </div>
              ) : (
                <div className="text-center text-[11px] text-zinc-400 dark:text-zinc-500">
                  当前模型不支持调节思考强度
                </div>
              )}
            </div>
          ) : (
            <div className="p-1.5">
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
                        : savedForModel && (savedForModel === 'adaptive' || modelEfforts.includes(savedForModel))
                          ? savedForModel
                          : recommendedEffortForModel(entry.model);
                    const effortLabel = displayEffort ? effortNames[displayEffort] ?? displayEffort : '';
                    return (
                      <button
                        key={entry.key}
                        type="button"
                        onClick={() => {
                          onSelectModel(entry.providerId, entry.model.id);
                          setPanelView('effort');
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
