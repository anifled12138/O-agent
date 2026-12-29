import { cronContext } from './approval.js';
import { newId, type RunStatus } from '@harness/protocol';
import type { HarnessStore, ScheduledJob } from './store.js';

function parseCronField(field: string, min: number, max: number): Set<number> {
  const values = new Set<number>();
  const parts = field.trim().split(',');
  for (const part of parts) {
    const stepSplit = part.split('/');
    if (stepSplit.length > 2) throw new Error(`无效的 Cron 字段: "${field}"`);
    const rangePart = stepSplit[0];
    const step = stepSplit[1] !== undefined ? Number(stepSplit[1]) : 1;
    if (!Number.isInteger(step) || step <= 0) {
      throw new Error(`无效的 Cron 步长: "${part}"`);
    }

    let start = min;
    let end = max;
    if (rangePart !== '*') {
      if (rangePart.includes('-')) {
        const [a, b] = rangePart.split('-').map(Number);
        if (!Number.isInteger(a) || !Number.isInteger(b) || a < min || b > max || a > b) {
          throw new Error(`无效的 Cron 范围: "${part}"`);
        }
        start = a;
        end = b;
      } else {
        const v = Number(rangePart);
        if (!Number.isInteger(v) || v < min || v > max) {
          throw new Error(`无效的 Cron 数值: "${part}"`);
        }
        start = v;
        end = stepSplit[1] !== undefined ? max : v;
      }
    }
    for (let x = start; x <= end; x += step) {
      values.add(x);
    }
  }
  return values;
}

export interface ParsedCron {
  minutes: Set<number>;
  hours: Set<number>;
  daysOfMonth: Set<number>;
  months: Set<number>;
  daysOfWeek: Set<number>;
}

/**
 * Validates and parses a standard 5-field Cron expression:
 * `minute(0-59) hour(0-23) dayOfMonth(1-31) month(1-12) dayOfWeek(0-6)`
 */
export function parseCronExpression(expr: string): ParsedCron {
  const fields = expr.trim().split(/\s+/);
  if (fields.length !== 5) {
    throw new Error('Cron 表达式必须包含 5 个字段（分 时 日 月 周），例如 "0 8 * * *"');
  }
  return {
    minutes: parseCronField(fields[0], 0, 59),
    hours: parseCronField(fields[1], 0, 23),
    daysOfMonth: parseCronField(fields[2], 1, 31),
    months: parseCronField(fields[3], 1, 12),
    daysOfWeek: parseCronField(fields[4], 0, 6),
  };
}

export function matchesCron(expr: string, date: Date): boolean {
  const parsed = parseCronExpression(expr);
  return (
    parsed.minutes.has(date.getMinutes()) &&
    parsed.hours.has(date.getHours()) &&
    parsed.daysOfMonth.has(date.getDate()) &&
    parsed.months.has(date.getMonth() + 1) &&
    parsed.daysOfWeek.has(date.getDay())
  );
}

/**
 * Lightweight 24/7 Cron Scheduler Engine (zero external deps, SQLite-backed).
 * Decouples scheduling from what runs — works equally well for human prompts and Agent-bootstrapped tools.
 */
export class CronScheduler {
  private timer: ReturnType<typeof setInterval> | null = null;
  private readonly lastFiredMinute = new Map<string, string>();
  private readonly runningJobs = new Set<string>();

  constructor(
    private readonly store: HarnessStore,
    private readonly executeJob: (
      job: ScheduledJob,
    ) => Promise<{ sessionId: string; summary: string; runStatus?: RunStatus }>,
  ) {}

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      void this.tick(new Date());
    }, 30_000);
    // Avoid blocking Node exit in tests
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  createJob(input: {
    name: string;
    cronExpression: string;
    prompt: string;
    workspaceDir?: string;
    providerId?: string;
    model?: string;
    enabled?: boolean;
  }): ScheduledJob {
    const name = input.name?.trim();
    const prompt = input.prompt?.trim();
    const cron = input.cronExpression?.trim();
    if (!name) throw new Error('任务名称不能为空');
    if (!prompt) throw new Error('执行指令不能为空');
    parseCronExpression(cron);

    const now = new Date().toISOString();
    const job: ScheduledJob = {
      id: newId('cron'),
      name,
      cronExpression: cron,
      prompt,
      workspaceDir: input.workspaceDir?.trim() || undefined,
      providerId: input.providerId?.trim() || undefined,
      model: input.model?.trim() || undefined,
      enabled: input.enabled ?? true,
      lastStatus: 'idle',
      runCount: 0,
      createdAt: now,
      updatedAt: now,
    };
    this.store.saveScheduledJob(job);
    return job;
  }

  updateJob(
    id: string,
    patch: Partial<Pick<ScheduledJob, 'name' | 'cronExpression' | 'prompt' | 'enabled' | 'workspaceDir'>>,
  ): ScheduledJob {
    const existing = this.store.getScheduledJob(id);
    if (!existing) throw new Error('定时任务不存在');
    if (patch.cronExpression !== undefined) {
      parseCronExpression(patch.cronExpression);
      existing.cronExpression = patch.cronExpression.trim();
    }
    if (patch.name !== undefined && patch.name.trim()) existing.name = patch.name.trim();
    if (patch.prompt !== undefined && patch.prompt.trim()) existing.prompt = patch.prompt.trim();
    if (patch.enabled !== undefined) existing.enabled = Boolean(patch.enabled);
    if (patch.workspaceDir !== undefined) existing.workspaceDir = patch.workspaceDir.trim() || undefined;
    existing.updatedAt = new Date().toISOString();
    this.store.saveScheduledJob(existing);
    return existing;
  }

  async tick(now: Date): Promise<string[]> {
    const minuteKey = `${now.getFullYear()}-${now.getMonth()}-${now.getDate()}-${now.getHours()}-${now.getMinutes()}`;
    const triggered: string[] = [];
    for (const job of this.store.listScheduledJobs()) {
      if (!job.enabled || this.runningJobs.has(job.id)) continue;
      if (this.lastFiredMinute.get(job.id) === minuteKey) continue;
      try {
        if (matchesCron(job.cronExpression, now)) {
          this.lastFiredMinute.set(job.id, minuteKey);
          triggered.push(job.id);
          void this.runJob(job.id).catch(() => {
            // Failure is already persisted to scheduled_jobs.last_status='error'; never crash server
          });
        }
      } catch {
        // Ignore malformed cron
      }
    }
    return triggered;
  }

  async runJob(id: string): Promise<ScheduledJob> {
    const job = this.store.getScheduledJob(id);
    if (!job) throw new Error('定时任务不存在');
    if (this.runningJobs.has(id)) {
      throw new Error('该定时任务当前正在运行中');
    }

    this.runningJobs.add(id);
    job.lastStatus = 'running';
    job.lastRunAt = new Date().toISOString();
    job.updatedAt = job.lastRunAt;
    this.store.saveScheduledJob(job);

    try {
      const res = await cronContext.run(true, () => this.executeJob(job));
      const latest = this.store.getScheduledJob(id) ?? job;
      latest.sessionId = res.sessionId;
      if (res.runStatus === 'budget_exhausted') {
        latest.lastStatus = 'budget_exhausted';
      } else if (res.runStatus === 'interrupted' || res.runStatus === 'needs_reconciliation') {
        latest.lastStatus = 'interrupted';
      } else if (res.runStatus === 'failed' || res.runStatus === 'cancelled') {
        latest.lastStatus = 'error';
      } else {
        latest.lastStatus = 'ok';
      }
      latest.lastOutput = res.summary.slice(0, 600);
      latest.runCount = (latest.runCount ?? 0) + 1;
      latest.updatedAt = new Date().toISOString();
      this.store.saveScheduledJob(latest);
      return latest;
    } catch (err) {
      const latest = this.store.getScheduledJob(id) ?? job;
      latest.lastStatus = 'error';
      latest.lastOutput = err instanceof Error ? err.message : String(err);
      latest.updatedAt = new Date().toISOString();
      this.store.saveScheduledJob(latest);
      throw err;
    } finally {
      this.runningJobs.delete(id);
    }
  }
}
