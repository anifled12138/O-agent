import { defaultPreview, notificationBatch, taskNotification } from './task-notification.js';
import type { DatabaseSync } from 'node:sqlite';
import { newId } from '@harness/protocol';

export type AsyncTaskKind = 'command' | 'subagent' | 'timer';
export type AsyncTaskStatus = 'running' | 'completed' | 'failed' | 'killed' | 'interrupted';

export interface AsyncTaskRecord {
  id: string;
  sessionId: string;
  branchId?: string | null;
  kind: AsyncTaskKind;
  title: string;
  command?: string;
  role?: string;
  prompt?: string;
  isDaemon: boolean;
  status: AsyncTaskStatus;
  pid?: number;
  sandboxBackend?: 'host' | 'bwrap';
  cwd?: string;
  exitCode?: number;
  logRelPath?: string;
  resultSummary?: string;
  error?: string;
  notificationTimeoutSec?: number;
  ownerRuntimeId: string;
  ownerPid: number;
  createdAt: string;
  updatedAt: string;
  endedAt?: string;
}

export type InboxEventKind =
  | 'steer'
  | 'follow_up'
  | 'task_completed'
  | 'task_failed'
  | 'task_timeout_notice'
  | 'timer_fired'
  | 'task_interrupted';

export interface InboxEventRecord {
  id: string;
  sessionId: string;
  sourceTaskId: string;
  kind: InboxEventKind;
  message: string;
  deliveredAt?: string;
  createdAt: string;
}

/**
 * Durable SQLite store for Antigravity-style Async Tasks & Reactive Wakeup Inbox.
 */
export class AsyncTaskStore {
  private preview = { ...defaultPreview };
  get previewBudget() { return this.preview; }
  set previewBudget(value: typeof defaultPreview) {
    if (![value.chars, value.lines].every(n => Number.isSafeInteger(n) && n >= 0))
      throw new RangeError('Invalid notification preview budget');
    this.preview = { ...value };
  }

  constructor(private readonly db: DatabaseSync) {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS async_tasks (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        branch_id TEXT,
        kind TEXT NOT NULL,
        title TEXT NOT NULL,
        command TEXT,
        role TEXT,
        prompt TEXT,
        is_daemon INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL DEFAULT 'running',
        pid INTEGER,
        exit_code INTEGER,
        log_rel_path TEXT,
        result_summary TEXT,
        error TEXT,
        notification_timeout_sec INTEGER,
        owner_runtime_id TEXT NOT NULL,
        owner_pid INTEGER NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        ended_at TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_async_tasks_session ON async_tasks(session_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_async_tasks_status ON async_tasks(status);

      CREATE TABLE IF NOT EXISTS session_inbox (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        source_task_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        message TEXT NOT NULL,
        delivered_at TEXT,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_session_inbox_pending ON session_inbox(session_id, delivered_at, created_at);
    `);
    const columns = this.db.prepare('PRAGMA table_info(async_tasks)').all();
    for (const name of ['sandbox_backend', 'cwd']) {
      if (!columns.some(c => c.name === name)) this.db.exec('ALTER TABLE async_tasks ADD COLUMN ' + name + ' TEXT');
    }
  }

  saveTask(t: AsyncTaskRecord): void {
    this.db
      .prepare(
        `INSERT INTO async_tasks (
           id, session_id, branch_id, kind, title, command, role, prompt,
           is_daemon, status, pid, exit_code, log_rel_path, result_summary, error,
           notification_timeout_sec, owner_runtime_id, owner_pid, created_at, updated_at, ended_at, sandbox_backend, cwd
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           status = excluded.status,
           owner_runtime_id = excluded.owner_runtime_id,
           owner_pid = excluded.owner_pid,
           branch_id = excluded.branch_id,
           prompt = excluded.prompt,
           pid = excluded.pid,
           exit_code = excluded.exit_code,
           log_rel_path = excluded.log_rel_path,
           result_summary = excluded.result_summary,
           error = excluded.error,
           updated_at = excluded.updated_at,
           ended_at = excluded.ended_at`,
      )
      .run(
        t.id,
        t.sessionId,
        t.branchId ?? null,
        t.kind,
        t.title,
        t.command ?? null,
        t.role ?? null,
        t.prompt ?? null,
        t.isDaemon ? 1 : 0,
        t.status,
        t.pid ?? null,
        t.exitCode ?? null,
        t.logRelPath ?? null,
        t.resultSummary ?? null,
        t.error ?? null,
        t.notificationTimeoutSec ?? null,
        t.ownerRuntimeId,
        t.ownerPid,
        t.createdAt,
        t.updatedAt,
        t.endedAt ?? null,
        t.sandboxBackend ?? null,
        t.cwd ?? null,
      );
  }

  getTask(id: string): AsyncTaskRecord | undefined {
    const row = this.db.prepare('SELECT * FROM async_tasks WHERE id = ?').get(id) as
      | Record<string, unknown>
      | undefined;
    return row ? this.mapTask(row) : undefined;
  }

  finalizeTaskAndEnqueueNotification(task: AsyncTaskRecord, notification?: {
    kind: InboxEventKind; message: string;
  }, cancelTimers: string[] = []): boolean {
    if (task.status === 'running') throw new Error('Expected terminal status');
    this.db.exec('SAVEPOINT finalize_task');
    try {
      const changed = this.db.prepare(`UPDATE async_tasks SET status=?,exit_code=?,error=?,result_summary=?,
        updated_at=?,ended_at=?,log_rel_path=? WHERE id=? AND session_id=? AND status='running' AND owner_runtime_id=? AND owner_pid=?`)
        .run(task.status, task.exitCode ?? null, task.error ?? null, task.resultSummary ?? null,
          task.updatedAt, task.endedAt ?? task.updatedAt, task.logRelPath ?? null, task.id, task.sessionId, task.ownerRuntimeId, task.ownerPid);
      if (changed.changes) {
        if (task.status === 'completed' || task.status === 'failed') {
          for (const id of cancelTimers) {
            const updated = this.db.prepare(`UPDATE async_tasks SET status='killed',updated_at=?,ended_at=?,result_summary=?
              WHERE id=? AND session_id=? AND kind='timer' AND status='running'`)
              .run(task.updatedAt, task.updatedAt, 'Cancelled by ' + task.id, id, task.sessionId);
            if (!updated.changes || this.getTask(id)?.status !== 'killed') throw new Error('Timer cancellation failed');
          }
        }
        if (notification) {
          const event = this.enqueueInbox({ sessionId: task.sessionId, sourceTaskId: task.id, ...notification });
          if (!this.db.prepare('SELECT id FROM session_inbox WHERE id=? AND message=? AND delivered_at IS NULL')
            .get(event.id, notification.message)) throw new Error('Notification persistence failed');
        }
        const saved = this.getTask(task.id);
        if (saved?.status !== task.status || saved.exitCode !== task.exitCode || !saved.endedAt)
          throw new Error('Task finalization failed');
      }
      this.db.exec('RELEASE finalize_task');
      return !!changed.changes;
    } catch (error) {
      this.db.exec('ROLLBACK TO finalize_task; RELEASE finalize_task');
      throw error;
    }
  }

  // The existing session history page size applies only to finished records.
  listTasksBySession(sessionId: string, limit = 50): AsyncTaskRecord[] {
    const rows = this.db
      .prepare("SELECT * FROM async_tasks WHERE session_id=? AND status!='running' ORDER BY created_at DESC,rowid DESC LIMIT ?")
      .all(sessionId, limit) as Array<Record<string, unknown>>;
    return [...this.listRunningTasks(sessionId), ...rows.map(r => this.mapTask(r))];
  }

  listRunningTasks(sessionId?: string): AsyncTaskRecord[] {
    const rows = sessionId
      ? (this.db
          .prepare("SELECT * FROM async_tasks WHERE session_id = ? AND status = 'running' ORDER BY created_at ASC")
          .all(sessionId) as Array<Record<string, unknown>>)
      : (this.db
          .prepare("SELECT * FROM async_tasks WHERE status = 'running' ORDER BY created_at ASC")
          .all() as Array<Record<string, unknown>>);
    return rows.map((r) => this.mapTask(r));
  }

  /**
   * Honest restart recovery: any task marked `running` whose owning server PID is dead
   * is marked `interrupted` (never silently dropped or left stuck as `running`).
   */
  recoverOrphanedTasksOnBoot(
    currentRuntimeId: string,
    isPidAlive: (pid: number) => boolean = defaultIsPidAlive,
  ): AsyncTaskRecord[] {
    const running = this.listRunningTasks();
    const recovered: AsyncTaskRecord[] = [];
    const now = new Date().toISOString();
    for (const task of running) {
      const sameOwner = task.ownerRuntimeId === currentRuntimeId && task.ownerPid === process.pid;
      if (sameOwner) continue;
      if (task.ownerPid > 0 && isPidAlive(task.ownerPid)) continue;
      task.status = 'interrupted';
      task.error = '服务重启或原执行进程异常退出，后台任务已中断';
      task.updatedAt = now;
      task.endedAt = now;
      if (this.finalizeTaskAndEnqueueNotification(task, {
        kind: 'task_interrupted', message: taskNotification(task, 'task_interrupted', task.error, false, this.previewBudget),
      })) recovered.push(task);
    }
    return recovered;
  }

  enqueueInbox(params: {
    sessionId: string;
    sourceTaskId: string;
    kind: InboxEventKind;
    message: string;
  }): InboxEventRecord {
    const ev: InboxEventRecord = {
      id: newId('inb'),
      sessionId: params.sessionId,
      sourceTaskId: params.sourceTaskId,
      kind: params.kind,
      message: params.message,
      createdAt: new Date().toISOString(),
    };
    this.db
      .prepare(
        `INSERT INTO session_inbox (id, session_id, source_task_id, kind, message, delivered_at, created_at)
         VALUES (?, ?, ?, ?, ?, NULL, ?)`,
      )
      .run(ev.id, ev.sessionId, ev.sourceTaskId, ev.kind, ev.message, ev.createdAt);
    return ev;
  }

  listPendingInbox(sessionId: string): InboxEventRecord[] {
    const rows = this.db
      .prepare(
        'SELECT * FROM session_inbox WHERE session_id = ? AND delivered_at IS NULL ORDER BY rowid ASC',
      )
      .all(sessionId) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: String(r.id),
      sessionId: String(r.session_id),
      sourceTaskId: String(r.source_task_id),
      kind: String(r.kind) as InboxEventKind,
      message: String(r.message),
      deliveredAt: r.delivered_at ? String(r.delivered_at) : undefined,
      createdAt: String(r.created_at),
    }));
  }

  steeringInbox(): import('@harness/runtime').SteeringInbox {
    return {
      push: item => {
        this.db.prepare(`INSERT INTO session_inbox
          (id,session_id,source_task_id,kind,message,created_at) VALUES(?,?,?,?,?,?)`)
          .run(item.id, item.sessionId, item.runId ?? '', item.mode, item.content, item.createdAt);
      },
      pending: sessionId => {
        const rows = this.listPendingInbox(sessionId);
        const messages = notificationBatch(rows, this.previewBudget);
        return rows.map((row, index) => {
          const user = row.kind === 'steer' || row.kind === 'follow_up';
          return {
            id: row.id, sessionId, createdAt: row.createdAt, source: user ? 'user' : 'async',
            runId: user && row.sourceTaskId ? row.sourceTaskId : undefined,
            mode: row.kind === 'follow_up' ? 'follow_up' : 'steer',
            content: user ? row.message : '[后台异步通知]\n' + messages[index],
          };
        });
      },
      accept: (sessionId, ids, writeTurn) => {
        this.db.exec('SAVEPOINT inbox_accept');
        try {
          const ack = this.db.prepare(
            'UPDATE session_inbox SET delivered_at=? WHERE id=? AND session_id=? AND delivered_at IS NULL',
          );
          const now = new Date().toISOString();
          for (const id of ids) {
            if (ack.run(now, id, sessionId).changes !== 1) throw new Error('Inbox entry already delivered');
          }
          writeTurn();
          this.db.exec('RELEASE inbox_accept');
        } catch (err) {
          this.db.exec('ROLLBACK TO inbox_accept; RELEASE inbox_accept');
          throw err;
        }
      },
      clearUserMessages: sessionId => {
        this.db.prepare(`DELETE FROM session_inbox WHERE session_id=? AND delivered_at IS NULL
          AND kind IN ('steer','follow_up')`).run(sessionId);
      },
    };
  }

  pendingSessions(): string[] {
    return this.db.prepare("SELECT DISTINCT session_id FROM session_inbox WHERE delivered_at IS NULL AND kind <> 'steer'")
      .all().map(row => String(row.session_id));
  }


  deleteSessionData(sessionId: string): void {
    this.db.prepare('DELETE FROM session_inbox WHERE session_id = ?').run(sessionId);
    this.db.prepare('DELETE FROM async_tasks WHERE session_id = ?').run(sessionId);
  }

  private mapTask(r: Record<string, unknown>): AsyncTaskRecord {
    return {
      id: String(r.id),
      sessionId: String(r.session_id),
      branchId: r.branch_id ? String(r.branch_id) : null,
      kind: String(r.kind) as AsyncTaskKind,
      title: String(r.title),
      command: r.command ? String(r.command) : undefined,
      role: r.role ? String(r.role) : undefined,
      prompt: r.prompt ? String(r.prompt) : undefined,
      isDaemon: Number(r.is_daemon) === 1,
      status: String(r.status) as AsyncTaskStatus,
      sandboxBackend: r.sandbox_backend === 'bwrap' || r.sandbox_backend === 'host' ? r.sandbox_backend : undefined,
      cwd: r.cwd ? String(r.cwd) : undefined,
      pid: r.pid !== null && r.pid !== undefined ? Number(r.pid) : undefined,
      exitCode: r.exit_code !== null && r.exit_code !== undefined ? Number(r.exit_code) : undefined,
      logRelPath: r.log_rel_path ? String(r.log_rel_path) : undefined,
      resultSummary: r.result_summary ? String(r.result_summary) : undefined,
      error: r.error ? String(r.error) : undefined,
      notificationTimeoutSec:
        r.notification_timeout_sec !== null && r.notification_timeout_sec !== undefined
          ? Number(r.notification_timeout_sec)
          : undefined,
      ownerRuntimeId: String(r.owner_runtime_id),
      ownerPid: Number(r.owner_pid),
      createdAt: String(r.created_at),
      updatedAt: String(r.updated_at),
      endedAt: r.ended_at ? String(r.ended_at) : undefined,
    };
  }
}

function defaultIsPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === 'EPERM';
  }
}
