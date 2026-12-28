import { computeDigest, type RunBudgetUsage } from '@harness/protocol';

export interface StepGuidance {
  reason: 'repetition' | 'long_run' | 'plugin';
  message: string;
}

/** One per run. Keep no raw inputs, outputs or provider call IDs. */
export class StepMonitor {
  private previous?: string;
  private count = 0;
  private reminderStep = 0;
  private reminderMs = 0;

  observe(fingerprints: string[], parallel: boolean): number {
    const key = computeDigest(parallel ? [...fingerprints].sort() : fingerprints);
    this.count = this.previous === key ? this.count + 1 : 1;
    this.previous = key;
    return this.count;
  }

  resetSequence(): void {
    this.previous = undefined;
    this.count = 0;
  }

  guidance(usage: RunBudgetUsage, allFailed: boolean): StepGuidance | undefined {
    if (this.count === (allFailed ? 2 : 3)) {
      return {
        reason: 'repetition',
        message: `连续 ${this.count} 步的工具输入和结果完全相同。请利用已有结果，换一种方法或说明阻塞原因。继续原样重试会触发自动停止。`,
      };
    }
    if (usage.steps - this.reminderStep < 30 && usage.elapsedMs - this.reminderMs < 600_000) return;
    this.reminderStep = usage.steps;
    this.reminderMs = usage.elapsedMs;
    return {
      reason: 'long_run',
      message: `已执行 ${usage.steps} 步，用时 ${Math.floor(usage.elapsedMs / 1000)} 秒。请评估能否用更短路径完成并验证任务。若仍有有效进展，请继续，不必为了步数提前结束。`,
    };
  }
}
