import { AsyncLocalStorage } from 'node:async_hooks';
import { isDeepStrictEqual } from 'node:util';
import { redactDiagnostic as redact } from '@harness/runtime';
import type { DatabaseSync } from 'node:sqlite';
import { computeDigest, newId, type BackupExportSummary, type InboundTriggerView, type NotificationChannelView,
  type NotificationEventKind, type NotificationLogEntry, type RuntimeLogEntry } from '@harness/protocol';

export { redact };

export const promiseKinds = ['file_exists','file_contains','capability_active','extension_active'] as const;
export interface GoalPromise {
  id: string;
  sessionId: string;
  goalSummary: string;
  checkKind: typeof promiseKinds[number];
  checkTarget: string;
  expectedValue: string | null;
  runtimeVersion: string | null;
  status: 'active' | 'healthy' | 'degraded' | 'cancelled';
  lastCheckedAt: string | null;
  lastResult: string | null;
  undoHint: string | null;
  createdAt: string;
  updatedAt: string;
}
const promiseQuery = `SELECT id, session_id AS sessionId, goal_summary AS goalSummary,
  check_kind AS checkKind, check_target AS checkTarget, expected_value AS expectedValue,
  runtime_version AS runtimeVersion, status, last_checked_at AS lastCheckedAt,
  last_result AS lastResult, undo_hint AS undoHint, created_at AS createdAt,
  updated_at AS updatedAt FROM goal_promises`;

export class OpsError extends Error {
  constructor(readonly status: 400 | 401 | 403 | 404 | 409 | 410 | 413 | 422 | 502 | 503, message: string) {
    super(message);
  }
}

type Tables = { channels: NotificationChannelView; triggers: InboundTriggerView };
const tables = { channels: 'ops_notification_channels', triggers: 'ops_triggers' };
export type Stored<T> = { view: T; encrypted: string | null };
const parse = <T>(r: Record<string, unknown>): T => JSON.parse(String(r.data));

export interface Delivery {
  id: string;
  channelId: string;
  eventKind: NotificationEventKind;
  payloadJson: string;
  attempts: number;
  maxAttempts: number;
  nextRetryAt: number | null;
  lastError: string | null;
  status: 'retrying' | 'dead_letter' | 'replayed';
  createdAt: number;
  updatedAt: number;
}

export interface DeliveryAttempt {
  id: string;
  lease: string;
  replay: boolean;
  sent: number;
  interrupted: boolean;
  storageError?: Error;
}

export interface HeartbeatRun {
  id: string;
  triggeredBy: 'manual' | 'scheduled';
  outcome: 'outside_active_hours' | 'ok_skipped' | 'ok' | 'alert' | 'error';
  suppressed: boolean;
  summary: string;
  error: string | null;
  tokensUsed: number;
  durationMs: number;
  createdAt: string;
}

function heartbeatRow(row: Record<string, unknown>): HeartbeatRun {
  return {
    id: String(row.id), triggeredBy: row.triggered_by as HeartbeatRun['triggeredBy'],
    outcome: row.outcome as HeartbeatRun['outcome'], suppressed: Boolean(row.suppressed),
    summary: String(row.summary), error: row.error === null ? null : String(row.error),
    tokensUsed: Number(row.tokens_used), durationMs: Number(row.duration_ms), createdAt: String(row.created_at),
  };
}

export class OpsStore {
  readonly deliveryContext = new AsyncLocalStorage<DeliveryAttempt>();
  private readonly ring: RuntimeLogEntry[] = [];

  constructor(public readonly db: DatabaseSync) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS goal_promises(
        id TEXT PRIMARY KEY, session_id TEXT NOT NULL, goal_summary TEXT NOT NULL,
        check_kind TEXT NOT NULL CHECK(check_kind IN ('file_exists','file_contains','capability_active','extension_active')),
        check_target TEXT NOT NULL, expected_value TEXT, runtime_version TEXT,
        status TEXT NOT NULL CHECK(status IN ('active','healthy','degraded','cancelled')),
        last_checked_at TEXT, last_result TEXT, undo_hint TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS goal_promises_session ON goal_promises(session_id,status);
      CREATE TABLE IF NOT EXISTS heartbeat_runs(
        id TEXT PRIMARY KEY, triggered_by TEXT NOT NULL, outcome TEXT NOT NULL,
        suppressed INTEGER NOT NULL, summary TEXT NOT NULL, error TEXT, tokens_used INTEGER NOT NULL,
        duration_ms INTEGER NOT NULL, created_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS ops_notification_channels(id TEXT PRIMARY KEY,data TEXT NOT NULL,encrypted TEXT);
      CREATE TABLE IF NOT EXISTS ops_triggers(id TEXT PRIMARY KEY,data TEXT NOT NULL,encrypted TEXT);
      CREATE TABLE IF NOT EXISTS ops_trigger_deliveries(
        trigger_id TEXT NOT NULL REFERENCES ops_triggers(id) ON DELETE CASCADE,
        delivery_id TEXT NOT NULL, signature TEXT NOT NULL, received_at INTEGER NOT NULL,
        PRIMARY KEY(trigger_id,delivery_id), UNIQUE(trigger_id,signature));
      CREATE TABLE IF NOT EXISTS ops_notification_logs(id TEXT PRIMARY KEY,data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS ops_error_logs(id TEXT PRIMARY KEY,data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS ops_approval_tokens(
        digest TEXT PRIMARY KEY, approval_id TEXT NOT NULL, session_id TEXT NOT NULL,
        expires_at INTEGER NOT NULL, consumed_at INTEGER);
      CREATE INDEX IF NOT EXISTS ops_approval_expiry ON ops_approval_tokens(expires_at);
      CREATE TABLE IF NOT EXISTS ops_backups(id TEXT PRIMARY KEY,data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS ops_delivery_dlq(
        id TEXT PRIMARY KEY, channel_id TEXT NOT NULL, event_kind TEXT NOT NULL, payload_json TEXT NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0, max_attempts INTEGER NOT NULL DEFAULT 3,
        next_retry_at INTEGER, last_error TEXT,
        status TEXT NOT NULL CHECK(status IN ('retrying','dead_letter','replayed')),
        created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, lease TEXT, lease_until INTEGER);
      CREATE INDEX IF NOT EXISTS ops_delivery_due ON ops_delivery_dlq(status,next_retry_at);
      CREATE TABLE IF NOT EXISTS ops_cron_errors(id INTEGER PRIMARY KEY,job_id TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS ops_schedules(
        job_id TEXT PRIMARY KEY REFERENCES scheduled_jobs(id) ON DELETE CASCADE,
        timezone TEXT, policy TEXT NOT NULL CHECK(policy IN ('skip','run_once','catch_up')),
        last_tick INTEGER, last_misfired_at TEXT, misfire_count INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS ops_counters(name TEXT PRIMARY KEY, value INTEGER NOT NULL);
      CREATE TRIGGER IF NOT EXISTS ops_success AFTER INSERT ON ops_notification_logs
        WHEN json_extract(NEW.data,'$.status')='sent' BEGIN
          INSERT INTO ops_counters VALUES('sent',1) ON CONFLICT(name) DO UPDATE SET value=value+1;
        END;
      CREATE TRIGGER IF NOT EXISTS ops_dead AFTER UPDATE OF status ON ops_delivery_dlq
        WHEN NEW.status='dead_letter' AND OLD.status='retrying' BEGIN
          INSERT INTO ops_counters VALUES('dead',1) ON CONFLICT(name) DO UPDATE SET value=value+1;
        END;
      CREATE TRIGGER IF NOT EXISTS ops_misfires AFTER UPDATE OF misfire_count ON ops_schedules
        WHEN NEW.misfire_count > OLD.misfire_count BEGIN
          INSERT INTO ops_counters VALUES('misfires', NEW.misfire_count - OLD.misfire_count)
          ON CONFLICT(name) DO UPDATE SET value=value+excluded.value;
        END;
      CREATE TRIGGER IF NOT EXISTS ops_cron_failure AFTER UPDATE ON scheduled_jobs
        WHEN NEW.last_status='error' AND OLD.last_status='running'
        BEGIN INSERT INTO ops_cron_errors(job_id) VALUES(NEW.id); END;
    `);
  }

  recordHeartbeat(run: HeartbeatRun) {
    return this.transaction(() => {
      this.db.prepare(`INSERT INTO heartbeat_runs
        (id,triggered_by,outcome,suppressed,summary,error,tokens_used,duration_ms,created_at)
        VALUES(?,?,?,?,?,?,?,?,?)`).run(run.id, run.triggeredBy, run.outcome, Number(run.suppressed),
          run.summary, run.error, run.tokensUsed, run.durationMs, run.createdAt);
      const saved = heartbeatRow(this.db.prepare('SELECT * FROM heartbeat_runs WHERE id=?').get(run.id)!);
      if (!isDeepStrictEqual(saved, run)) throw new Error('Heartbeat readback failed');
      return saved;
    });
  }

  listHeartbeatRuns() {
    return this.db.prepare('SELECT * FROM heartbeat_runs ORDER BY rowid DESC').all().map(heartbeatRow);
  }

  lastHeartbeatAt() {
    return this.db.prepare('SELECT created_at FROM heartbeat_runs ORDER BY rowid DESC').get()?.created_at as string | undefined;
  }

  failedTasksSinceHeartbeat() {
    // Quiet windows and failed checks must not consume unreported task failures.
    const since = this.db.prepare(`SELECT created_at FROM heartbeat_runs
      WHERE outcome IN ('ok','ok_skipped','alert') ORDER BY rowid DESC`).get()?.created_at;
    return Number(this.db.prepare(`SELECT count(*) AS n FROM async_tasks
      WHERE status='failed' AND coalesce(ended_at,updated_at)>?`).get(since ?? '')!.n);
  }

  listPromises(sessionId?: string, ongoing = false, skipHealthyVersion?: string) {
    return this.db.prepare(promiseQuery + ` WHERE (? IS NULL OR session_id=?)
      AND (?=0 OR status!='cancelled')
      AND (status!='healthy' OR ? IS NULL OR runtime_version IS NOT ?)
      ORDER BY rowid`).all(sessionId ?? null, sessionId ?? null, Number(ongoing),
        skipHealthyVersion ?? null, skipHealthyVersion ?? null) as unknown as GoalPromise[];
  }

  getPromise(id: string) {
    return this.db.prepare(promiseQuery + ' WHERE id=?').get(id) as unknown as GoalPromise | undefined;
  }

  private readPromise(expected: GoalPromise) {
    const row = this.getPromise(expected.id);
    if (!row || !isDeepStrictEqual({ ...row }, expected)) throw new OpsError(409, 'Promise readback failed');
    return row;
  }

  registerPromise(input: Pick<GoalPromise,'sessionId'|'goalSummary'|'checkKind'|'checkTarget'|'expectedValue'|'undoHint'>) {
    return this.transaction(() => {
      const id = newId('promise');
      const now = new Date().toISOString();
      this.db.prepare(`INSERT INTO goal_promises
        (id,session_id,goal_summary,check_kind,check_target,expected_value,undo_hint,status,created_at,updated_at)
        VALUES (?,?,?,?,?,?,?,'active',?,?)`).run(id,input.sessionId,input.goalSummary,input.checkKind,
          input.checkTarget,input.expectedValue,input.undoHint,now,now);
      return this.readPromise({ ...input, id, status: 'active', createdAt: now, updatedAt: now,
        lastCheckedAt: null, lastResult: null, runtimeVersion: null });
    });
  }

  recordPromiseCheck(before: GoalPromise, status: 'active'|'healthy'|'degraded', lastResult: string, runtimeVersion: string) {
    return this.transaction(() => {
      const row = this.getPromise(before.id);
      if (!row || row.status === 'cancelled' || !isDeepStrictEqual(row, before)) return;
      if (row.status === status && row.lastResult === lastResult && row.runtimeVersion === runtimeVersion) return row;
      const now = new Date().toISOString();
      this.db.prepare(`UPDATE goal_promises SET status=?,last_result=?,runtime_version=?,last_checked_at=?,updated_at=?
        WHERE id=? AND status!='cancelled'`).run(status,lastResult,runtimeVersion,now,now,row.id);
      return this.readPromise({ ...row, status, lastResult, runtimeVersion, lastCheckedAt: now, updatedAt: now });
    });
  }

  cancelPromise(id: string, sessionId?: string) {
    return this.transaction(() => {
      const row = this.getPromise(id);
      if (!row || (sessionId !== undefined && row.sessionId !== sessionId)) throw new OpsError(404, 'Promise missing');
      if (row.status === 'cancelled') return row;
      const now = new Date().toISOString();
      this.db.prepare("UPDATE goal_promises SET status='cancelled',updated_at=? WHERE id=?").run(now,id);
      return this.readPromise({ ...row, status: 'cancelled', updatedAt: now });
    });
  }

  transaction<T>(fn: () => T): T {
    this.db.exec('SAVEPOINT ops_write');
    try {
      const result = fn();
      this.db.exec('RELEASE ops_write');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK TO ops_write; RELEASE ops_write');
      throw error;
    }
  }

  list<K extends keyof Tables>(kind: K) {
    return this.db.prepare(`SELECT data FROM ${tables[kind]} ORDER BY rowid DESC`).all().map(parse<Tables[K]>);
  }

  get<K extends keyof Tables>(kind: K, id: string): Stored<Tables[K]> | undefined {
    const row = this.db.prepare(`SELECT data,encrypted FROM ${tables[kind]} WHERE id=?`).get(id);
    return row && { view: parse<Tables[K]>(row), encrypted: row.encrypted === null ? null : String(row.encrypted) };
  }

  save<K extends keyof Tables>(kind: K, view: Tables[K], encrypted: string | null) {
    const data = JSON.stringify(view);
    this.db.prepare(`INSERT INTO ${tables[kind]} VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET
      data=excluded.data,encrypted=excluded.encrypted`).run(view.id, data, encrypted);
    const saved = this.get(kind, view.id);
    if (!saved || JSON.stringify(saved.view) !== data || saved.encrypted !== encrypted) throw new Error('Ops write failed');
    return saved.view;
  }

  remove(kind: keyof Tables, id: string) {
    if (!this.db.prepare(`DELETE FROM ${tables[kind]} WHERE id=?`).run(id).changes) throw new OpsError(404, '记录不存在');
    if (this.get(kind, id)) throw new Error('Ops delete failed');
  }

  claim(triggerId: string, delivery: string, signature: string) {
    const result = this.db.prepare('INSERT INTO ops_trigger_deliveries VALUES(?,?,?,?) ON CONFLICT DO NOTHING')
      .run(triggerId, delivery, signature, Date.now());
    if (!result.changes) throw new OpsError(409, '重复投递');
  }

  log(level: RuntimeLogEntry['level'], module: string, message: string) {
    const entry = { id: newId('log'), timestamp: new Date().toISOString(), level,
      module: redact(module), message: redact(message) };
    this.ring.unshift(entry);
    if (this.ring.length > 300) this.ring.pop();
    if (level === 'error') {
      this.db.prepare('INSERT INTO ops_error_logs VALUES(?,?)').run(entry.id, JSON.stringify(entry));
      this.db.exec('DELETE FROM ops_error_logs WHERE rowid <= (SELECT max(rowid)-1000 FROM ops_error_logs)');
    }
  }

  logs() {
    const errors = this.db.prepare('SELECT data FROM ops_error_logs ORDER BY rowid DESC LIMIT 300').all().map(parse<RuntimeLogEntry>);
    return [...new Map([...this.ring, ...errors].map(e => [e.id, e])).values()]
      .sort((a,b) => b.timestamp.localeCompare(a.timestamp)).slice(0, 300);
  }

  enqueue(channelId: string, event: NotificationEventKind, payloadJson: string) {
    const id = newId('delivery');
    const now = Date.now();
    this.db.prepare(`INSERT INTO ops_delivery_dlq
      (id,channel_id,event_kind,payload_json,next_retry_at,status,created_at,updated_at)
      VALUES(?,?,?,?,?,'retrying',?,?)`).run(id, channelId, event, payloadJson, now, now, now);
    const row = this.delivery(id);
    if (row?.payloadJson !== payloadJson || row.channelId !== channelId) throw new Error('Queue write failed');
    return row;
  }

  delivery(id: string) {
    return this.db.prepare(`SELECT id, channel_id AS channelId, event_kind AS eventKind,
      payload_json AS payloadJson, attempts, max_attempts AS maxAttempts, next_retry_at AS nextRetryAt,
      last_error AS lastError, status, created_at AS createdAt, updated_at AS updatedAt
      FROM ops_delivery_dlq WHERE id=?`).get(id) as unknown as Delivery | undefined;
  }

  // Explicit projection. Never return the saved notice, target, channel name, or transport errors.
  deliveries() {
    return this.db.prepare(`SELECT id, channel_id AS channelId, event_kind AS eventKind, attempts,
      max_attempts AS maxAttempts, next_retry_at AS nextRetryAt, status, created_at AS createdAt,
      updated_at AS updatedAt, CASE WHEN last_error IS NOT NULL THEN 'Delivery unconfirmed' END AS lastError
      FROM ops_delivery_dlq WHERE status='dead_letter' OR (status='retrying' AND last_error IS NOT NULL)
      ORDER BY updated_at DESC LIMIT 1000`).all();
  }

  dueDeliveries() {
    const now = Date.now();
    return this.db.prepare(`SELECT id FROM ops_delivery_dlq WHERE status='retrying'
      AND next_retry_at<=? AND (lease_until IS NULL OR lease_until<=?) ORDER BY next_retry_at LIMIT 8`)
      .all(now, now).map(row => String(row.id));
  }

  claimDelivery(id: string, replay: boolean): DeliveryAttempt {
    const now = Date.now();
    const lease = newId('lease');
    // Longer than three 8s transport deadlines plus backoff. A crashed worker cannot strand a row.
    const changed = this.db.prepare(`UPDATE ops_delivery_dlq SET lease=?, lease_until=? WHERE id=?
      AND status=? AND (lease_until IS NULL OR lease_until<=?) AND (next_retry_at IS NULL OR next_retry_at<=?)`)
      .run(lease, now + 35_000, id, replay ? 'dead_letter' : 'retrying', now, now);
    if (!changed.changes) throw new OpsError(409, 'Delivery is busy or not eligible');
    return { id, lease, replay, sent: 0, interrupted: false };
  }

  beginSend(attempt: DeliveryAttempt) {
    const now = Date.now();
    const row = this.db.prepare(`UPDATE ops_delivery_dlq SET attempts=attempts+1, updated_at=?
      WHERE id=? AND lease=? AND (attempts<max_attempts OR status='dead_letter')
      RETURNING attempts`).get(now, attempt.id, attempt.lease);
    if (!row) throw new Error('Delivery lease or budget exhausted');
    attempt.sent++;
    return Number(row.attempts);
  }

  backoff(attempt: DeliveryAttempt, count: number) {
    const now = Date.now();
    const next = now + 250 * 2 ** (count - 1);
    if (!this.db.prepare(`UPDATE ops_delivery_dlq SET next_retry_at=?, updated_at=?, last_error='Delivery unconfirmed'
      WHERE id=? AND lease=?`).run(next, now, attempt.id, attempt.lease).changes) throw new Error('Lost delivery lease');
  }

  finishDelivery(attempt: DeliveryAttempt, success: boolean) {
    const { id, lease, replay } = attempt;
    if (attempt.storageError) throw attempt.storageError;
    const row = this.delivery(id);
    if (!row || (success && !attempt.sent)) throw new Error('Unverified delivery');
    if (success && !replay) {
      if (!this.db.prepare('DELETE FROM ops_delivery_dlq WHERE id=? AND lease=?').run(id, lease).changes ||
          this.delivery(id)) throw new Error('Queue acknowledgement failed');
      return;
    }
    const retry = !replay && attempt.interrupted && row.attempts < row.maxAttempts;
    const status = success ? 'replayed' : retry ? 'retrying' : 'dead_letter';
    const next = retry ? row.nextRetryAt : null;
    const changed = this.db.prepare(`UPDATE ops_delivery_dlq SET status=?, next_retry_at=?, last_error=?,
      updated_at=?, lease=NULL, lease_until=NULL WHERE id=? AND lease=?`)
      .run(status, next, success ? null : 'Delivery unconfirmed', Date.now(), id, lease);
    if (!changed.changes || this.delivery(id)?.status !== status) throw new Error('Queue transition failed');
  }

  record(entry: NotificationLogEntry, expected: string) {
    this.transaction(() => {
      const attempt = this.deliveryContext.getStore();
      if (attempt) this.finishDelivery(attempt, entry.status === 'sent');
      const row = this.get('channels', entry.channelId);
      if (row?.encrypted === expected) {
        const view = { ...row.view, lastError: entry.error };
        if (entry.status === 'sent') view.lastSentAt = entry.createdAt;
        this.save('channels', view, expected);
      }
      this.db.prepare('INSERT INTO ops_notification_logs VALUES(?,?)').run(entry.id, JSON.stringify(entry));
      if (this.db.prepare('SELECT data FROM ops_notification_logs WHERE id=?').get(entry.id)?.data !== JSON.stringify(entry))
        throw new Error('Notification readback failed');
      this.db.exec('DELETE FROM ops_notification_logs WHERE rowid <= (SELECT max(rowid)-5000 FROM ops_notification_logs)');
    });
    this.log(entry.error ? 'error' : 'info', 'notifications', entry.error ?? entry.summary);
  }

  notifications() {
    return this.db.prepare('SELECT data FROM ops_notification_logs ORDER BY rowid DESC LIMIT 200').all()
      .map(parse<NotificationLogEntry>);
  }

  // Return only generated identifiers and chain metadata. Arbitrary payloads (including keys),
  // task names, node names and runtime IDs may contain credentials or copied user content.
  auditEvents(kind: string | undefined, since: string | undefined, limit: number) {
    const clauses: string[] = [];
    const args: (string | number)[] = [];
    if (kind) { clauses.push('kind=?'); args.push(kind); }
    if (since) { clauses.push('timestamp>=?'); args.push(since); }
    const where = clauses.length ? 'WHERE ' + clauses.join(' AND ') : '';
    const rows = this.db.prepare(`SELECT id, task_id, parent_event_id, node_id, seq, timestamp,
      origin_runtime_id, kind, prefix_hash, digest FROM events ${where} ORDER BY rowid DESC LIMIT ?`)
      .all(...args, limit);
    const checked = (value: unknown, pattern: RegExp) => pattern.test(String(value)) ? String(value) : '[redacted]';
    const eventId = (value: unknown) => checked(value, /^evt_[a-z0-9]+_[0-9a-f]{10}$/);
    return rows.reverse().map(row => ({
      id: eventId(row.id), taskId: computeDigest(row.task_id),
      parentEventId: row.parent_event_id === null ? null : eventId(row.parent_event_id),
      nodeId: row.node_id === null ? undefined : computeDigest(row.node_id),
      seq: Number(row.seq), timestamp: checked(row.timestamp, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/),
      originRuntimeId: computeDigest(row.origin_runtime_id),
      kind: checked(row.kind, /^(task|run|context|verification|dag|turn|effect|approval|capability|wiki|eval|sync)(\.[a-z_]+){1,3}$/),
      payload: '[redacted]', prefixHash: checked(row.prefix_hash, /^pfx:[a-f0-9]{32}$/),
      digest: checked(row.digest, /^sha256:[a-f0-9]{64}$/),
    }));
  }

  operationalCounts() {
    const row = this.db.prepare(`SELECT
      count(*) FILTER (WHERE status IN ('running','waiting_user','waiting_approval','waiting_async','verifying')) AS active,
      count(*) FILTER (WHERE status='interrupted') AS interrupted,
      count(*) FILTER (WHERE status='needs_reconciliation') AS reconciliation,
      (SELECT count(*) FROM run_leases) AS leases,
      (SELECT count(*) FROM ops_delivery_dlq WHERE status='retrying' AND last_error IS NOT NULL) AS retrying,
      (SELECT count(*) FROM ops_delivery_dlq WHERE status='dead_letter') AS deadLetters
      FROM sessions`).get()!;
    const counter = this.db.prepare('SELECT value FROM ops_counters WHERE name=?');
    return {
      active: Number(row.active), interrupted: Number(row.interrupted), reconciliation: Number(row.reconciliation),
      leases: Number(row.leases), retrying: Number(row.retrying), deadLetters: Number(row.deadLetters),
      misfires: Number(counter.get('misfires')?.value ?? 0), sent: Number(counter.get('sent')?.value ?? 0),
      dead: Number(counter.get('dead')?.value ?? 0),
    };
  }

  backups() {
    return this.db.prepare('SELECT data FROM ops_backups ORDER BY rowid DESC').all().map(parse<BackupExportSummary>);
  }

  saveBackup(summary: BackupExportSummary) {
    this.db.prepare('INSERT INTO ops_backups VALUES(?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data')
      .run(summary.backupId, JSON.stringify(summary));
    const saved = this.backups().find(b => b.backupId === summary.backupId);
    if (!saved || saved.sha256 !== summary.sha256 || saved.verified !== summary.verified) throw new Error('Backup index failed');
    return saved;
  }
}
