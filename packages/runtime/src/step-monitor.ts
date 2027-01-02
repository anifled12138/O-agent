import type { RuntimeLifecycleHook } from './hooks.js';
import { computeDigest } from '@harness/protocol';

export interface StepGuidance {
  reason: 'repetition' | 'long_run' | 'cycle' | 'plugin' | 'transient_retry';
  message: string;
}

export interface Cycle {
  source: 'tools' | 'file';
  period: 2 | 3;
  rounds: number;
  path?: string;
}

function repeated(window: string[], source: Cycle['source']): Cycle | undefined {
  for (const period of [2, 3] as const) {
    if (window.length < period * 2 || new Set(window.slice(-period)).size < 2) continue;
    let matched = period;
    while (matched < window.length && window.at(-matched - 1) === window.at(period - matched - 1)) matched++;
    if (matched >= 2 * period) return { source, period, rounds: Math.floor(matched / period) };
  }
}

/** One per run. Keep no raw inputs, outputs or provider call IDs. */
export class StepMonitor {
  private readonly tools: string[] = [];
  private readonly observations = new Set<string>();
  private repeatedReads = 0;

  // Track individual results even if the model changes batching or interleaves other reads.
  reviewReads(results: string[], changed: boolean) {
    if (changed) this.observations.clear();
    const repeated = results.length > 0 && results.every(key => this.observations.has(key));
    for (const key of results) this.observations.add(key);
    this.repeatedReads = repeated ? this.repeatedReads + 1 : 0;
    return this.repeatedReads;
  }
  private readonly files = new Map<string, string[]>();
  private fileCycle?: Cycle;
  cycle?: Cycle;

  recordChanges(effects: Array<{ path: string; before?: string; after?: string }>): void {
    for (const { path, before, after } of effects) {
      const start = before ?? 'absent';
      const previous = this.files.get(path);
      const states = previous?.at(-1) === start ? previous : [start];
      states.push(after ?? 'absent');
      this.files.delete(path);
      this.files.set(path, states);
      const cycle = repeated(states, 'file');
      if (cycle) this.fileCycle = { ...cycle, path };
    }
  }
  private previous?: string;
  private count = 0;

  observe(fingerprints: string[], parallel: boolean): number {
    const key = computeDigest(parallel ? [...fingerprints].sort() : fingerprints);
    this.count = this.previous === key ? this.count + 1 : 1;
    this.previous = key;
    this.tools.push(key);
    this.cycle = this.fileCycle ?? repeated(this.tools, 'tools');
    this.fileCycle = undefined;
    return this.count;
  }

  // A changed diagnostic or input is useful even if the whole batch failed.
  // Alternating tool batches are advisory. File reversals are observed effects.
  get madeProgress(): boolean {
    return this.count === 1 && this.cycle?.source !== 'file';
  }

  resetSequence(): void {
    this.tools.length = 0;
    this.reviewReads([], true);
    this.files.clear();
    this.cycle = this.fileCycle = undefined;
    this.previous = undefined;
    this.count = 0;
  }
}

/** Optional policy. Removing this hook never disables runtime safety stops. */
export function createProgressAdvisor(): RuntimeLifecycleHook {
  const warned = new Map<string, string>();
  const reminders = new Map<string, { steps: number; elapsedMs: number }>();
  return {
    id: 'core:progress-advisor',
    priority: 50,
    afterToolBatch({ runId, usage, identicalBatches, allToolsFailed, stopReason, cycle, advise }) {
      if (stopReason) return;
      if (cycle) {
        const key = [cycle.source, cycle.period, cycle.path].join(':');
        if (warned.get(runId) !== key) {
          warned.set(runId, key);
          const target = cycle.source === 'file' ? '文件 ' + JSON.stringify(cycle.path) + ' 的内容' : '工具输入输出';
          advise(target + ' 已连续两轮呈现周期 ' + cycle.period + ' 的振荡。请检查根因，改用不同策略或说明阻塞，避免反复撤销。', 'cycle');
        }
        return;
      }
      warned.delete(runId);
      if (identicalBatches === (allToolsFailed ? 2 : 3)) {
        advise(`连续 ${identicalBatches} 步的工具输入和结果完全相同。请利用已有结果，换一种方法或说明阻塞原因。`, 'repetition');
        return;
      }
      const previous = reminders.get(runId);
      if (usage.steps - (previous?.steps ?? 0) < 30 && usage.elapsedMs - (previous?.elapsedMs ?? 0) < 600_000) return;
      reminders.set(runId, { steps: usage.steps, elapsedMs: usage.elapsedMs });
      advise(`已执行 ${usage.steps} 步，用时 ${Math.floor(usage.elapsedMs / 1000)} 秒。请评估能否用更短路径完成并验证任务。若仍有有效进展，请继续，不必为了步数提前结束。`, 'long_run');
    },
    onRunEnd({ runId }) { reminders.delete(runId); warned.delete(runId); },
  };
}
