import { cronContext } from './approval.js';
import { newId, type RunStatus } from '@harness/protocol';
import type { HarnessStore, ScheduledJob as JobRecord } from './store.js';

const cronMacros = new Map([
  ['@hourly', '0 * * * *'],
  ['@daily', '0 0 * * *'],
  ['@midnight', '0 0 * * *'],
  ['@weekly', '0 0 * * 0'],
  ['@monthly', '0 0 1 * *'],
  ['@yearly', '0 0 1 1 *'],
  ['@annually', '0 0 1 1 *'],
]);
const monthNames = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'];
const weekdayNames = ['SUN', 'MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT'];

function parseCronField(field: string, min: number, max: number, names?: string[], explicitMax = max): Set<number> {
  function endpoint(token: string) {
    if (/^\d+$/.test(token)) return Number(token);
    const index = names?.indexOf(token.toUpperCase());
    if (index === undefined || index < 0) throw new Error(`无效的 Cron 字段: "${field}"`);
    return min + index;
  }

  const values = new Set<number>();
  const parts = field.trim().split(',');
  for (const part of parts) {
    const stepSplit = part.split('/');
    if (!/^(?:\*|(?:\d+|[a-z]{3})(?:-(?:\d+|[a-z]{3}))?)(?:\/\d+)?$/i.test(part)) throw new Error(`无效的 Cron 字段: "${field}"`);
    const rangePart = stepSplit[0];
    const step = stepSplit[1] !== undefined ? Number(stepSplit[1]) : 1;
    if (!Number.isInteger(step) || step <= 0) {
      throw new Error(`无效的 Cron 步长: "${part}"`);
    }

    let start = min;
    let end = max;
    if (rangePart !== '*') {
      if (rangePart.includes('-')) {
        const [a, b] = rangePart.split('-').map(endpoint);
        if (!Number.isInteger(a) || !Number.isInteger(b) || a < min || b > explicitMax || a > b) {
          throw new Error(`无效的 Cron 范围: "${part}"`);
        }
        start = a;
        end = b;
      } else {
        const v = endpoint(rangePart);
        if (!Number.isInteger(v) || v < min || v > explicitMax) {
          throw new Error(`无效的 Cron 数值: "${part}"`);
        }
        start = v;
        end = stepSplit[1] !== undefined ? Math.max(v, max) : v;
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
 * Parses a recurring Vixie macro or a five-field expression:
 * `minute(0-59) hour(0-23) dayOfMonth(1-31) month(1-12/JAN-DEC) dayOfWeek(0-7/SUN-SAT)`
 */
export function parseCronExpression(expr: string): ParsedCron {
  const trimmed = expr.trim();
  const expanded = trimmed.startsWith('@') ? cronMacros.get(trimmed.toLowerCase()) : trimmed;
  if (expanded === undefined) throw new Error(`无效的 Cron 宏: "${trimmed}"`);
  const fields = expanded.split(/\s+/);
  if (fields.length !== 5) {
    throw new Error('Cron 表达式必须包含 5 个字段（分 时 日 月 周），例如 "0 8 * * *"');
  }
  // Keep implicit steps within 0-6. Fold explicit Sunday 7 only after stepping the range.
  const daysOfWeek = parseCronField(fields[4], 0, 6, weekdayNames, 7);
  if (daysOfWeek.delete(7)) daysOfWeek.add(0);
  return {
    minutes: parseCronField(fields[0], 0, 59),
    hours: parseCronField(fields[1], 0, 23),
    daysOfMonth: parseCronField(fields[2], 1, 31),
    months: parseCronField(fields[3], 1, 12, monthNames),
    daysOfWeek,
  };
}

export type MisfirePolicy = 'skip' | 'run_once' | 'catch_up';
export interface ScheduledJob extends JobRecord {
  timezone?: string;
  misfirePolicy: MisfirePolicy;
  misfireCount: number;
  lastMisfiredAt?: string;
  /** UTC occurrence supplied to the executor, distinct from actual start time. */
  scheduledFor?: string;
}

const minute = 60_000;
const catchUpLimit = 5;
const lookback = 31 * 24 * 60 * minute;

function requiredText(value: unknown, message: string): string {
  const text = typeof value === 'string' ? value.trim() : '';
  if (!text) throw new Error(message);
  return text;
}

function validateEnabled(enabled: unknown): void {
  if (enabled !== undefined && typeof enabled !== 'boolean') throw new Error('enabled 必须是布尔值');
}

function cronMatcher(expr: string, timezone?: string) {
  const parsed = parseCronExpression(expr);
  if (timezone !== undefined && (typeof timezone !== 'string' || /^[+-]/.test(timezone))) {
    throw new Error('Expected an IANA timezone');
  }
  const clock = new Intl.DateTimeFormat('en-US', {
    timeZone: timezone, year: 'numeric', month: 'numeric', day: 'numeric',
    hour: 'numeric', minute: 'numeric', hourCycle: 'h23',
  });
  const offsetAt = (instant: number) => {
    const p = Object.fromEntries(clock.formatToParts(instant).map(part => [part.type, Number(part.value)]));
    return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute) - instant;
  };
  // Catch-up scans backwards. Reuse the UTC offset within a stable hour and ask Intl for
  // individual minutes across transitions, including half-hour DST changes.
  let hourStart = NaN;
  let offset: number | undefined;
  return (instant: number) => {
    const slot = Math.floor(instant / minute) * minute;
    const hour = Math.floor(slot / (60 * minute)) * 60 * minute;
    if (hourStart !== hour) {
      hourStart = hour;
      const first = offsetAt(hour);
      offset = first === offsetAt(hour + 59 * minute) ? first : undefined;
    }
    const local = new Date(slot + (offset ?? offsetAt(slot)));
    return parsed.minutes.has(local.getUTCMinutes()) && parsed.hours.has(local.getUTCHours()) &&
      parsed.daysOfMonth.has(local.getUTCDate()) && parsed.months.has(local.getUTCMonth() + 1) &&
      parsed.daysOfWeek.has(local.getUTCDay());
  };
}

export function matchesCron(expr: string, date: Date, timezone?: string): boolean {
  return cronMatcher(expr, timezone)(date.getTime());
}

// Walk real UTC minutes so nonexistent wall times never run and a DST fold has two distinct slots.
// Count up to 31 days of downtime. Keep the newest slots and run them oldest first.
// A matching current minute shares the per-tick budget, including run_once's single execution.
function due(job: ScheduledJob, lastTick: number | null, now: number) {
  const matches = cronMatcher(job.cronExpression, job.timezone);
  const current = Math.floor(now / minute) * minute;
  const slots = matches(current) ? [current] : [];
  const cap = job.misfirePolicy === 'catch_up' ? catchUpLimit : job.misfirePolicy === 'run_once' ? 1 : 0;
  let missed = 0;
  let lastMissed: string | undefined;
  if (lastTick !== null && now - lastTick > minute) {
    const start = Math.max(lastTick, current - lookback - minute);
    for (let slot = current - minute; slot > start; slot -= minute) {
      if (!matches(slot)) continue;
      missed++;
      lastMissed ??= new Date(slot).toISOString();
      if (slots.length < cap) slots.unshift(slot);
    }
  }
  return { slots, missed, lastMissed };
}

/**
 * Lightweight 24/7 Cron Scheduler Engine (zero external deps, SQLite-backed).
 * Decouples scheduling from what runs — works equally well for human prompts and Agent-bootstrapped tools.
 */
export class CronScheduler {
  private readonly listeners = new Set<(now:Date) => void>();
  subscribeTicks(handler:(now:Date) => void) {
    this.listeners.add(handler);
    return () => { this.listeners.delete(handler); };
  }
  private timer: ReturnType<typeof setInterval> | null = null;
  private readonly runningJobs = new Set<string>();
  private heartbeat?: (now: Date) => void | Promise<void>;
  private heartbeatMinute?: number;

  setHeartbeatCallback(callback?: (now: Date) => void | Promise<void>) {
    this.heartbeat = callback;
    this.heartbeatMinute = undefined;
  }

  private async tickHeartbeat(now: Date) {
    const slot = Math.floor(now.getTime() / minute);
    if (!this.heartbeat || this.heartbeatMinute === slot) return;
    this.heartbeatMinute = slot;
    try {
      await this.heartbeat(now);
    } catch (error) {
      this.store.ops.log('error', 'heartbeat', String(error));
    }
  }

  constructor(
    private readonly store: HarnessStore,
    private readonly executeJob: (
      job: ScheduledJob,
    ) => Promise<{ sessionId: string; summary: string; runStatus?: RunStatus }>,
  ) {}

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      void this.tick(new Date()).catch(() => this.store.ops.log('error', 'scheduler', 'Scheduler tick failed'));
    }, 30_000);
    // Avoid blocking Node exit in tests
    this.timer.unref?.();
  }

  stop(): void {
    this.setHeartbeatCallback(undefined);
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  private state(id: string) {
    return this.store.ops.db.prepare('SELECT * FROM ops_schedules WHERE job_id=?').get(id);
  }

  private hydrate(job: JobRecord, row = this.state(job.id)): ScheduledJob {
    return {
      ...job,
      timezone: row?.timezone ? String(row.timezone) : undefined,
      misfirePolicy: (row?.policy ?? 'skip') as MisfirePolicy,
      misfireCount: Number(row?.misfire_count ?? 0),
      lastMisfiredAt: row?.last_misfired_at ? String(row.last_misfired_at) : undefined,
    };
  }

  listJobs() {
    return this.store.listScheduledJobs().map(job => this.hydrate(job));
  }

  getJob(id: string) {
    const job = this.store.getScheduledJob(id);
    if (!job) throw new Error('定时任务不存在');
    return this.hydrate(job);
  }

  private save(job: ScheduledJob, mode: 'execution' | 'configure' | 'reschedule' = 'execution') {
    if (mode !== 'execution') {
      cronMatcher(job.cronExpression, job.timezone);
      if (!['skip', 'run_once', 'catch_up'].includes(job.misfirePolicy)) throw new Error('Invalid misfire policy');
    }
    return this.store.ops.transaction(() => {
      this.store.saveScheduledJob(job);
      if (mode !== 'execution') this.store.ops.db.prepare(`INSERT INTO ops_schedules(job_id,timezone,policy) VALUES(?,?,?)
        ON CONFLICT(job_id) DO UPDATE SET timezone=excluded.timezone, policy=excluded.policy,
        last_tick=CASE WHEN ? THEN NULL ELSE last_tick END`)
        .run(job.id, job.timezone ?? null, job.misfirePolicy, Number(mode === 'reschedule'));
      const saved = this.getJob(job.id);
      for (const key of Object.keys(job) as (keyof ScheduledJob)[]) {
        if (saved[key] !== job[key]) throw new Error('Schedule write failed');
      }
      return saved;
    });
  }

  createJob(input: {
    name: string;
    cronExpression: string;
    prompt: string;
    workspaceDir?: string;
    providerId?: string;
    model?: string;
    enabled?: boolean;
    timezone?: string;
    misfirePolicy?: MisfirePolicy;
  }): ScheduledJob {
    const name = requiredText(input.name, '任务名称不能为空');
    const prompt = requiredText(input.prompt, '执行指令不能为空');
    const cron = input.cronExpression?.trim();
    validateEnabled(input.enabled);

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
      timezone: input.timezone,
      misfirePolicy: input.misfirePolicy ?? 'skip',
      misfireCount: 0,
      lastStatus: 'idle',
      runCount: 0,
      createdAt: now,
      updatedAt: now,
    };
    return this.save(job, 'configure');
  }

  updateJob(
    id: string,
    patch: Partial<Pick<ScheduledJob, 'name' | 'cronExpression' | 'prompt' | 'enabled' | 'workspaceDir' | 'timezone' | 'misfirePolicy'>>,
  ): ScheduledJob {
    const existing = this.getJob(id);
    if (patch.name !== undefined) existing.name = requiredText(patch.name, '任务名称不能为空');
    if (patch.prompt !== undefined) existing.prompt = requiredText(patch.prompt, '执行指令不能为空');
    const cron = patch.cronExpression === undefined
      ? existing.cronExpression
      : requiredText(patch.cronExpression, 'Cron 表达式不能为空');
    validateEnabled(patch.enabled);
    if (patch.workspaceDir !== undefined) {
      if (typeof patch.workspaceDir !== 'string') throw new Error('工作区路径必须是字符串');
      existing.workspaceDir = patch.workspaceDir.trim() || undefined;
    }
    const reset = (patch.enabled !== undefined && patch.enabled !== existing.enabled) ||
      cron !== existing.cronExpression ||
      (patch.timezone !== undefined && patch.timezone !== existing.timezone);
    if (patch.timezone !== undefined) existing.timezone = patch.timezone;
    if (patch.misfirePolicy !== undefined) existing.misfirePolicy = patch.misfirePolicy;
    existing.cronExpression = cron;
    if (patch.enabled !== undefined) existing.enabled = patch.enabled;
    existing.updatedAt = new Date().toISOString();
    return this.save(existing, reset ? 'reschedule' : 'configure');
  }

  async tick(now: Date): Promise<string[]> {
    const instant = now.getTime();
    if (!Number.isFinite(instant)) throw new Error('Invalid tick');
    for (const listener of this.listeners) {
      try { listener(now); }
      catch (e) { this.store.ops.log('error','scheduler','Workflow tick failed ' + String(e)); }
    }
    const triggered: string[] = [];
    const jobs = this.store.listScheduledJobs().map(async record => {
      if (!record.enabled) return;
      try {
        const row = this.state(record.id);
        const last = row?.last_tick == null ? null : Number(row.last_tick);
        if (last !== null && Math.floor(last / minute) >= Math.floor(instant / minute)) return;
        // A busy job is still observed by a healthy scheduler. Advancing its cursor prevents
        // slow executions from recursively generating their own catch-up backlog.
        if (this.runningJobs.has(record.id)) {
          this.store.ops.db.prepare('UPDATE ops_schedules SET last_tick=? WHERE job_id=? AND last_tick IS ?')
            .run(instant, record.id, last);
          return;
        }
        const job = this.hydrate(record, row);
        const { slots, missed, lastMissed } = due(job, last, instant);
        const claimed = this.store.ops.db.prepare(`INSERT INTO ops_schedules(job_id,policy,last_tick)
          VALUES(?, 'skip', ?) ON CONFLICT(job_id) DO UPDATE SET last_tick=excluded.last_tick,
          misfire_count=misfire_count+?, last_misfired_at=coalesce(?,last_misfired_at)
          WHERE last_tick IS ? RETURNING last_tick`).get(job.id, instant, missed, lastMissed ?? null, last);
        if (claimed?.last_tick !== instant) return;
        for (const slot of slots) {
          const latest = this.state(job.id);
          if (!this.store.getScheduledJob(job.id)?.enabled || latest?.last_tick == null ||
              latest.policy !== job.misfirePolicy) break;
          triggered.push(job.id);
          const result = await this.runJob(job.id, new Date(slot).toISOString());
          if (result.lastStatus !== 'ok') break;
        }
      } catch {
        this.store.ops.log('error', 'scheduler', 'Schedule evaluation or execution failed');
      }
    });
    await Promise.all([...jobs, this.tickHeartbeat(now)]);
    return triggered;
  }

  async runJob(id: string, scheduledFor?: string): Promise<ScheduledJob> {
    const job = this.getJob(id);
    if (this.runningJobs.has(id)) {
      throw new Error('该定时任务当前正在运行中');
    }

    this.runningJobs.add(id);
    job.lastStatus = 'running';
    job.lastRunAt = new Date().toISOString();
    job.updatedAt = job.lastRunAt;
    try {
      this.save(job);
      const res = await cronContext.run(true, () => this.executeJob({ ...job, scheduledFor }));
      const latest = this.getJob(id);
      latest.sessionId = res.sessionId;
      if (res.runStatus === 'budget_exhausted') {
        latest.lastStatus = 'budget_exhausted';
      } else if (res.runStatus === 'interrupted' || res.runStatus === 'needs_reconciliation') {
        latest.lastStatus = 'interrupted';
      } else if (res.runStatus !== undefined && res.runStatus !== 'completed') {
        latest.lastStatus = 'error';
      } else {
        latest.lastStatus = 'ok';
      }
      latest.lastOutput = res.summary.slice(0, 600) || undefined;
      latest.runCount = (latest.runCount ?? 0) + 1;
      latest.updatedAt = new Date().toISOString();
      return this.save(latest);
    } catch (err) {
      if (!this.store.getScheduledJob(id)) throw err;
      const latest = this.getJob(id);
      latest.lastStatus = 'error';
      latest.lastOutput = (err instanceof Error ? err.message : String(err)) || 'Scheduled execution failed';
      latest.updatedAt = new Date().toISOString();
      this.save(latest);
      throw err;
    } finally {
      this.runningJobs.delete(id);
    }
  }
}
