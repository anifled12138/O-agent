import { useMemo } from 'react';
import {
  CheckCircle2,
  Circle,
  Loader2,
  XCircle,
  AlertTriangle,
  BookmarkCheck,
  ArrowDown,
} from 'lucide-react';
import type { PlanStep } from '../api';

interface LayerEntry {
  step: PlanStep;
  index: number;
}

function computeLayers(steps: PlanStep[]): LayerEntry[][] {
  const byId = new Map(steps.map((s) => [s.id, s]));
  const depthMemo = new Map<string, number>();

  function getDepth(id: string, visiting: Set<string>): number {
    if (depthMemo.has(id)) return depthMemo.get(id)!;
    if (visiting.has(id)) return 0;
    visiting.add(id);
    const step = byId.get(id);
    const deps = (step?.dependsOn ?? []).filter((d) => byId.has(d));
    const depth = deps.length === 0 ? 0 : 1 + Math.max(...deps.map((d) => getDepth(d, visiting)));
    visiting.delete(id);
    depthMemo.set(id, depth);
    return depth;
  }

  const buckets = new Map<number, LayerEntry[]>();
  steps.forEach((step, index) => {
    const d = getDepth(step.id, new Set());
    const arr = buckets.get(d) ?? [];
    arr.push({ step, index });
    buckets.set(d, arr);
  });

  return Array.from(buckets.entries())
    .sort((a, b) => a[0] - b[0])
    .map(([, items]) => items);
}

function computeAffectedDownstream(steps: PlanStep[], selectedId: string | null): Set<string> {
  const affected = new Set<string>();
  if (!selectedId) return affected;
  const children = new Map<string, string[]>();
  for (const s of steps) {
    for (const dep of s.dependsOn ?? []) {
      const list = children.get(dep) ?? [];
      list.push(s.id);
      children.set(dep, list);
    }
  }
  const queue = [...(children.get(selectedId) ?? [])];
  while (queue.length > 0) {
    const cur = queue.shift()!;
    if (affected.has(cur)) continue;
    affected.add(cur);
    for (const nxt of children.get(cur) ?? []) queue.push(nxt);
  }
  return affected;
}

export function StepStatusIcon({ status }: { status: PlanStep['status'] }) {
  if (status === 'done') return <CheckCircle2 className="w-4 h-4 text-emerald-500 shrink-0" />;
  if (status === 'in_progress') return <Loader2 className="w-4 h-4 text-zinc-700 dark:text-zinc-200 animate-spin shrink-0" />;
  if (status === 'failed') return <XCircle className="w-4 h-4 text-rose-500 shrink-0" />;
  if (status === 'invalidated') return <AlertTriangle className="w-4 h-4 text-amber-500 shrink-0" />;
  return <Circle className="w-4 h-4 text-zinc-300 dark:text-zinc-700 shrink-0" />;
}

export function StepDependencyGraph({
  steps,
  selectedStepId,
  onSelectStep,
}: {
  steps: PlanStep[];
  selectedStepId: string | null;
  onSelectStep: (stepId: string) => void;
}) {
  const layers = useMemo(() => computeLayers(steps), [steps]);
  const indexMap = useMemo(() => new Map(steps.map((s, i) => [s.id, i + 1])), [steps]);
  const selectedStep = steps.find((s) => s.id === selectedStepId) ?? null;
  const upstreamSet = useMemo(() => new Set(selectedStep?.dependsOn ?? []), [selectedStep]);
  const downstreamSet = useMemo(
    () => computeAffectedDownstream(steps, selectedStepId),
    [steps, selectedStepId],
  );

  return (
    <div className="space-y-3">
      <div className="rounded-xl bg-zinc-100/70 dark:bg-zinc-900/70 px-3 py-2 text-[11px] text-zinc-500 dark:text-zinc-400 leading-relaxed">
        点击步骤查看上游依赖与受影响下游
      </div>

      <div className="space-y-2">
        {layers.map((layer, layerIdx) => (
          <div key={layerIdx} className="space-y-2">
            {layerIdx > 0 && (
              <div className="flex items-center justify-center text-zinc-300 dark:text-zinc-700">
                <ArrowDown className="w-3.5 h-3.5" />
              </div>
            )}

            <div className="space-y-1.5">
              <div className="text-[10px] font-medium uppercase tracking-wider text-zinc-400 px-0.5">
                阶段 {layerIdx + 1}
                {layer.length > 1 ? ` / ${layer.length} 个可并行步骤` : ''}
              </div>
              <div className={layer.length > 1 ? 'grid grid-cols-2 gap-2' : 'space-y-2'}>
                {layer.map(({ step, index }) => {
                  const isSelected = step.id === selectedStepId;
                  const isUpstream = upstreamSet.has(step.id);
                  const isDownstream = downstreamSet.has(step.id);
                  const deps = (step.dependsOn ?? []).filter((d) => indexMap.has(d));

                  return (
                    <button
                      key={step.id}
                      type="button"
                      onClick={() => onSelectStep(step.id)}
                      className={`w-full text-left rounded-xl border p-2.5 transition space-y-1.5 ${
                        isSelected
                          ? 'bg-zinc-100 dark:bg-zinc-800/80 border-zinc-900 dark:border-zinc-200 ring-1 ring-zinc-900/15 dark:ring-zinc-100/20'
                          : isDownstream
                            ? 'bg-amber-50/50 dark:bg-amber-950/20 border-amber-300/80 dark:border-amber-600/50'
                            : isUpstream
                              ? 'bg-zinc-50 dark:bg-zinc-900 border-zinc-400 dark:border-zinc-600'
                              : 'bg-white dark:bg-zinc-900 border-zinc-200 dark:border-zinc-800 hover:border-zinc-300 dark:hover:border-zinc-700'
                      }`}
                    >
                      <div className="flex items-start gap-1.5">
                        <StepStatusIcon status={step.status} />
                        <div className="min-w-0 flex-1">
                          <div className="text-xs font-medium text-zinc-800 dark:text-zinc-100 leading-snug line-clamp-2">
                            #{index + 1} {step.title}
                          </div>
                        </div>
                      </div>

                      <div className="flex flex-wrap items-center gap-1 text-[10px]">
                        {(step.revision ?? 1) > 1 && (
                          <span className="px-1.5 py-0.5 rounded bg-zinc-200/80 dark:bg-zinc-800 text-zinc-700 dark:text-zinc-300 font-mono">
                            v{step.revision}
                          </span>
                        )}
                        {step.checkpointId && (
                          <span className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded bg-emerald-500/10 text-emerald-700 dark:text-emerald-300">
                            <BookmarkCheck className="w-2.5 h-2.5" />
                            检查点
                          </span>
                        )}
                        {deps.length > 0 && (
                          <span className="px-1.5 py-0.5 rounded bg-zinc-100 dark:bg-zinc-800 text-zinc-500 dark:text-zinc-400 font-mono">
                            ← {deps.map((d) => `#${indexMap.get(d)}`).join(',')}
                          </span>
                        )}
                        {isUpstream && (
                          <span className="px-1.5 py-0.5 rounded bg-zinc-200/80 dark:bg-zinc-700 text-zinc-700 dark:text-zinc-200">
                            上游
                          </span>
                        )}
                        {isDownstream && (
                          <span className="px-1.5 py-0.5 rounded bg-amber-500/15 text-amber-700 dark:text-amber-300">
                            受影响
                          </span>
                        )}
                      </div>
                    </button>
                  );
                })}
              </div>
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}
