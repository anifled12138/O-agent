import { normalizeExitCode } from '@harness/kernel';
import { defaultPreview, notificationBatch, taskNotification } from './task-notification.js';
import type { DatabaseSync } from 'node:sqlite';
import { SteeringError, type SteeringPatch, type InterruptInput } from '@harness/runtime';
import { newId, type SteeringMessage } from '@harness/protocol';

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
  wakePolicy?: 'wake' | 'notify' | 'failure';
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
  revision?: number;
  priority?: number;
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
    const inboxColumns = this.db.prepare('PRAGMA table_info(session_inbox)').all();
    for (const [name, initial] of Object.entries({ revision: 1, priority: 0 })) {
      if (!inboxColumns.some(c => c.name === name))
        this.db.exec(`ALTER TABLE session_inbox ADD COLUMN ${name} INTEGER NOT NULL DEFAULT ${initial}`);
    }
    const columns = this.db.prepare('PRAGMA table_info(async_tasks)').all();
    for (const name of ['sandbox_backend', 'cwd', 'wake_policy']) {
      if (!columns.some(c => c.name === name)) this.db.exec('ALTER TABLE async_tasks ADD COLUMN ' + name + ' TEXT');
    }
  }

  saveTask(t: AsyncTaskRecord): void {
    this.db
      .prepare(
        `INSERT INTO async_tasks (
           id, session_id, branch_id, kind, title, command, role, prompt,
           is_daemon, status, pid, exit_code, log_rel_path, result_summary, error,
           notification_timeout_sec, owner_runtime_id, owner_pid, created_at, updated_at, ended_at, sandbox_backend, cwd, wake_policy
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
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
        normalizeExitCode(t.exitCode ?? null),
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
        t.wakePolicy ?? null,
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
    const exitCode = normalizeExitCode(task.exitCode ?? null);
    this.db.exec('SAVEPOINT finalize_task');
    try {
      const changed = this.db.prepare(`UPDATE async_tasks SET status=?,exit_code=?,error=?,result_summary=?,
        updated_at=?,ended_at=?,log_rel_path=? WHERE id=? AND session_id=? AND status='running' AND owner_runtime_id=? AND owner_pid=?`)
        .run(task.status, exitCode, task.error ?? null, task.resultSummary ?? null,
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
        if (saved?.status !== task.status || saved.exitCode !== (exitCode ?? undefined) || !saved.endedAt)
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
      if (this.finalizeTaskAndEnqueueNotification(task, task.wakePolicy === 'notify' ? undefined : {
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

  // A wake commits one step-zero guidance turn keyed by its first inbox ID.
  // Count accepted batches, not notifications, retries or scheduler ticks.
  wakeDepth(sessionId: string): number {
    const row = this.db.prepare(`SELECT count(*) AS depth FROM turns t
      JOIN session_inbox i ON i.id=t.id AND i.session_id=t.session_id
      WHERE t.session_id=? AND t.role='guidance' AND t.step_index=0 AND i.delivered_at IS NOT NULL
      AND t.rowid > COALESCE((SELECT max(rowid) FROM turns WHERE session_id=? AND role='user'), 0)`)
      .get(sessionId, sessionId);
    return Number(row?.depth ?? 0);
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
      revision: Number(r.revision), priority: Number(r.priority),
      deliveredAt: r.delivered_at ? String(r.delivered_at) : undefined,
      createdAt: String(r.created_at),
    }));
  }

  private mutateInbox<T>(write: () => T): T {
    this.db.exec('SAVEPOINT inbox_mutation');
    try {
      const result = write();
      this.db.exec('RELEASE inbox_mutation');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK TO inbox_mutation; RELEASE inbox_mutation');
      throw error;
    }
  }

  private userItem(row: Record<string, unknown>): SteeringMessage {
    return {
      id: String(row.id), sessionId: String(row.session_id), source: 'user',
      runId: row.source_task_id ? String(row.source_task_id) : undefined,
      mode: row.kind === 'follow_up' ? 'follow_up' : 'steer', content: String(row.message),
      createdAt: String(row.created_at), revision: Number(row.revision), priority: Number(row.priority),
    };
  }

  listUserPendingSteering(sessionId: string): SteeringMessage[] {
    return this.db.prepare(`SELECT * FROM session_inbox WHERE session_id=? AND delivered_at IS NULL
      AND kind IN ('steer','follow_up') ORDER BY priority DESC, rowid ASC`).all(sessionId).map(row => this.userItem(row));
  }

  private pendingUser(sessionId: string, id: string, expectedRevision?: number) {
    const row = this.db.prepare(`SELECT * FROM session_inbox WHERE session_id=? AND id=?
      AND kind IN ('steer','follow_up')`).get(sessionId, id);
    if (!row) throw new SteeringError('NOT_FOUND', 'No such user input');
    if (row.delivered_at !== null || (expectedRevision !== undefined && row.revision !== expectedRevision))
      throw new SteeringError('CONFLICT', 'Steering already delivered or revision changed');
    return this.userItem(row);
  }

  private verifyUser(item: SteeringMessage) {
    const saved = this.pendingUser(item.sessionId, item.id, item.revision);
    if (saved.content !== item.content || saved.mode !== item.mode || saved.priority !== item.priority ||
        saved.createdAt !== item.createdAt || saved.runId !== item.runId) throw new Error('Steering readback failed');
    return saved;
  }

  private insertUser(item: SteeringMessage) {
    this.db.prepare(`INSERT INTO session_inbox
      (id,session_id,source_task_id,kind,message,created_at,priority) VALUES(?,?,?,?,?,?,?)`)
      .run(item.id, item.sessionId, item.runId ?? '', item.mode, item.content, item.createdAt, item.priority ?? 0);
    return this.verifyUser({ ...item, revision: 1, priority: item.priority ?? 0 });
  }

  private replaceUser(item: SteeringMessage) {
    const result = this.db.prepare(`UPDATE session_inbox SET message=?,kind=?,priority=?,revision=revision+1
      WHERE session_id=? AND id=? AND delivered_at IS NULL AND kind IN ('steer','follow_up') AND revision=?`)
      .run(item.content, item.mode, item.priority!, item.sessionId, item.id, item.revision!);
    if (result.changes !== 1) throw new SteeringError('CONFLICT', 'Steering changed');
    return this.verifyUser({ ...item, revision: item.revision! + 1 });
  }

  updateUserSteering(sessionId: string, id: string, patch: SteeringPatch) {
    return this.mutateInbox(() => {
      const item = this.pendingUser(sessionId, id, patch.expectedRevision);
      const content = (patch.content ?? item.content).trim();
      const mode = patch.mode ?? item.mode;
      if (!content || (mode !== 'steer' && mode !== 'follow_up')) throw new Error('Invalid steering patch');
      return this.replaceUser({ ...item, content, mode, priority: mode === 'steer' ? 0 : item.priority });
    });
  }

  deleteUserSteering(sessionId: string, id: string, expectedRevision?: number) {
    this.mutateInbox(() => {
      const item = this.pendingUser(sessionId, id, expectedRevision);
      const result = this.db.prepare(`DELETE FROM session_inbox WHERE session_id=? AND id=? AND revision=?
        AND delivered_at IS NULL AND kind IN ('steer','follow_up')`).run(sessionId, id, item.revision!);
      if (result.changes !== 1) throw new SteeringError('CONFLICT', 'Steering changed');
      if (this.db.prepare('SELECT id FROM session_inbox WHERE id=?').get(id)) throw new Error('Steering deletion failed');
    });
  }

  promoteOrEnqueueInterrupt(sessionId: string, input: InterruptInput) {
    return this.mutateInbox(() => {
      const top = this.db.prepare(`SELECT COALESCE(MAX(priority),0) AS highest FROM session_inbox
        WHERE session_id=? AND delivered_at IS NULL AND kind IN ('steer','follow_up')`).get(sessionId)!;
      const priority = Number(top.highest) + 1;
      if (input.existingSteerId !== undefined) {
        const item = this.pendingUser(sessionId, input.existingSteerId, input.expectedRevision);
        return this.replaceUser({ ...item, mode: 'follow_up', priority });
      }
      const content = input.content?.trim();
      if (!content) throw new Error('Empty interrupt');
      return this.insertUser({ id: newId('steer'), sessionId, content, priority, mode: 'follow_up',
        createdAt: new Date().toISOString() });
    });
  }

  steeringInbox(): import('@harness/runtime').SteeringInbox {
    return {
      push: item => this.mutateInbox(() => this.insertUser(item)),
      listUserPending: id => this.listUserPendingSteering(id),
      update: (session, id, patch) => this.updateUserSteering(session, id, patch),
      remove: (session, id, revision) => this.deleteUserSteering(session, id, revision),
      promotePriorityFollowUp: (id, input) => this.promoteOrEnqueueInterrupt(id, input),
      pending: sessionId => {
        const rows = this.listPendingInbox(sessionId);
        const messages = notificationBatch(rows, this.previewBudget);
        return rows.map((row, index) => {
          const user = row.kind === 'steer' || row.kind === 'follow_up';
          return {
            id: row.id, sessionId, createdAt: row.createdAt, source: user ? 'user' : 'async',
            revision: row.revision, priority: row.priority,
            runId: user && row.sourceTaskId ? row.sourceTaskId : undefined,
            mode: row.kind === 'follow_up' ? 'follow_up' : 'steer',
            content: user ? row.message : '[后台异步通知]\n' + messages[index],
          };
        });
      },
      accept: (sessionId, ids, writeTurn, revisions) => {
        this.db.exec('SAVEPOINT inbox_accept');
        try {
          const ack = this.db.prepare(
            `UPDATE session_inbox SET delivered_at=? WHERE id=? AND session_id=? AND delivered_at IS NULL
              AND revision=COALESCE(?,revision)`,
          );
          const now = new Date().toISOString();
          for (const id of ids) {
            if (ack.run(now, id, sessionId, revisions?.get(id) ?? null).changes !== 1)
              throw new SteeringError('CONFLICT', 'Inbox entry already delivered or changed');
          }
          writeTurn();
          this.db.exec('RELEASE inbox_accept');
        } catch (err) {
          this.db.exec('ROLLBACK TO inbox_accept; RELEASE inbox_accept');
          throw err;
        }
      },
      clearUserMessages: sessionId => {
        this.mutateInbox(() => {
          this.db.prepare(`DELETE FROM session_inbox WHERE session_id=? AND delivered_at IS NULL
            AND kind IN ('steer','follow_up')`).run(sessionId);
          if (this.listUserPendingSteering(sessionId).length) throw new Error('Queue clear failed');
        });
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
      wakePolicy: r.wake_policy === 'notify' || r.wake_policy === 'wake' || r.wake_policy === 'failure'
        ? r.wake_policy : undefined,
      status: String(r.status) as AsyncTaskStatus,
      sandboxBackend: r.sandbox_backend === 'bwrap' || r.sandbox_backend === 'host' ? r.sandbox_backend : undefined,
      cwd: r.cwd ? String(r.cwd) : undefined,
      pid: r.pid !== null && r.pid !== undefined ? Number(r.pid) : undefined,
      // A database can move between hosts. POSIX child codes never occupy the high DWORD range.
      exitCode: r.exit_code == null ? undefined : normalizeExitCode(Number(r.exit_code), 'win32') ?? undefined,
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
