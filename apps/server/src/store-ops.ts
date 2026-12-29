import type { DatabaseSync } from 'node:sqlite';
import { newId, type BackupExportSummary, type InboundTriggerView, type NotificationChannelView,
  type NotificationLogEntry, type RuntimeLogEntry } from '@harness/protocol';

export class OpsError extends Error {
  constructor(readonly status: 400 | 401 | 403 | 404 | 409 | 410 | 413 | 422 | 502 | 503, message: string) {
    super(message);
  }
}

export function redact(text: string) {
  return text.replace(/https?:\/\/[^\s"'<>]+/gi, '[url]')
    .replace(/\/ops\/callback\/[^\s"'<>]+/gi, '[callback]')
    .replace(/\bBearer\s+[^\s,;"']+/gi, 'Bearer [redacted]')
    .replace(/((?:api[\s_-]?key|token|secret|password|authorization)["']?\s*[:=]\s*["']?)[^\s,;"']+/gi, '$1[redacted]')
    .replace(/\b(api[\s_-]?key|token|secret|password)\s+[^\s,;"']+/gi, '$1 [redacted]')
    .replace(/\b(?:sk-[\w-]+|\d{5,}:[\w-]{15,}|enc:v1:\S+)/g, '[redacted]').slice(0, 500);
}

type Tables = { channels: NotificationChannelView; triggers: InboundTriggerView };
const tables = { channels: 'ops_notification_channels', triggers: 'ops_triggers' };
export type Stored<T> = { view: T; encrypted: string | null };
const parse = <T>(r: Record<string, unknown>): T => JSON.parse(String(r.data));

export class OpsStore {
  private readonly ring: RuntimeLogEntry[] = [];

  constructor(public readonly db: DatabaseSync) {
    db.exec(`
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
      CREATE TABLE IF NOT EXISTS ops_cron_errors(id INTEGER PRIMARY KEY,job_id TEXT NOT NULL);
      CREATE TRIGGER IF NOT EXISTS ops_cron_failure AFTER UPDATE ON scheduled_jobs
        WHEN NEW.last_status='error' AND OLD.last_status='running'
        BEGIN INSERT INTO ops_cron_errors(job_id) VALUES(NEW.id); END;
    `);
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

  record(entry: NotificationLogEntry, expected: string) {
    this.transaction(() => {
      const row = this.get('channels', entry.channelId);
      if (row?.encrypted === expected) {
        const view = { ...row.view, lastError: entry.error };
        if (entry.status === 'sent') view.lastSentAt = entry.createdAt;
        this.save('channels', view, expected);
      }
      this.db.prepare('INSERT INTO ops_notification_logs VALUES(?,?)').run(entry.id, JSON.stringify(entry));
      this.db.exec('DELETE FROM ops_notification_logs WHERE rowid <= (SELECT max(rowid)-5000 FROM ops_notification_logs)');
    });
    this.log(entry.error ? 'error' : 'info', 'notifications', entry.error ?? entry.summary);
  }

  notifications() {
    return this.db.prepare('SELECT data FROM ops_notification_logs ORDER BY rowid DESC LIMIT 200').all()
      .map(parse<NotificationLogEntry>);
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
