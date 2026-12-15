import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import type {
  DAGGraph,
  EventEnvelope,
  HandoffBundle,
} from '@harness/protocol';
import type { ProviderConfig } from '@harness/provider';

export interface StoredTaskRecord {
  id: string;
  logicalTaskId: string;
  segmentIndex: number;
  title: string;
  rootGoal: string;
  executionNodeId: string;
  status: DAGGraph['status'];
  dag: DAGGraph;
  workspaceDir: string;
  createdAt: string;
  updatedAt: string;
}

/**
 * Lightweight zero-native-build SQLite persistence using Node 22 built-in `node:sqlite`.
 */
export class HarnessStore {
  private readonly db: DatabaseSync;

  constructor(dbPath: string) {
    if (dbPath !== ':memory:') {
      mkdirSync(path.dirname(dbPath), { recursive: true });
    }
    this.db = new DatabaseSync(dbPath);
    this.db.exec('PRAGMA journal_mode = WAL;');
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS tasks (
        id TEXT PRIMARY KEY,
        logical_task_id TEXT NOT NULL,
        segment_index INTEGER NOT NULL DEFAULT 1,
        title TEXT NOT NULL,
        root_goal TEXT NOT NULL,
        execution_node_id TEXT NOT NULL,
        status TEXT NOT NULL,
        dag_json TEXT NOT NULL,
        workspace_dir TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS events (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL,
        seq INTEGER NOT NULL,
        kind TEXT NOT NULL,
        event_json TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_events_task_seq ON events(task_id, seq);

      CREATE TABLE IF NOT EXISTS providers (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        kind TEXT NOT NULL,
        base_url TEXT NOT NULL,
        model TEXT NOT NULL,
        encrypted_api_key TEXT,
        context_window INTEGER NOT NULL,
        is_default INTEGER NOT NULL DEFAULT 0,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS handoffs (
        id TEXT PRIMARY KEY,
        logical_task_id TEXT NOT NULL,
        source_node_id TEXT NOT NULL,
        target_node_id TEXT NOT NULL,
        bundle_json TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
    `);
  }

  saveTask(record: StoredTaskRecord): void {
    this.db
      .prepare(
        `INSERT INTO tasks (id, logical_task_id, segment_index, title, root_goal, execution_node_id, status, dag_json, workspace_dir, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           execution_node_id = excluded.execution_node_id,
           status = excluded.status,
           dag_json = excluded.dag_json,
           updated_at = excluded.updated_at`,
      )
      .run(
        record.id,
        record.logicalTaskId,
        record.segmentIndex,
        record.title,
        record.rootGoal,
        record.executionNodeId,
        record.status,
        JSON.stringify(record.dag),
        record.workspaceDir,
        record.createdAt,
        record.updatedAt,
      );
  }

  getTask(id: string): StoredTaskRecord | undefined {
    const row = this.db.prepare('SELECT * FROM tasks WHERE id = ?').get(id) as
      | Record<string, unknown>
      | undefined;
    if (!row) return undefined;
    return this.mapTaskRow(row);
  }

  listTasks(): StoredTaskRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM tasks ORDER BY updated_at DESC LIMIT 100')
      .all() as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapTaskRow(r));
  }

  private mapTaskRow(row: Record<string, unknown>): StoredTaskRecord {
    return {
      id: String(row.id),
      logicalTaskId: String(row.logical_task_id),
      segmentIndex: Number(row.segment_index),
      title: String(row.title),
      rootGoal: String(row.root_goal),
      executionNodeId: String(row.execution_node_id),
      status: String(row.status) as DAGGraph['status'],
      dag: JSON.parse(String(row.dag_json)) as DAGGraph,
      workspaceDir: String(row.workspace_dir),
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    };
  }

  appendEvent(evt: EventEnvelope): void {
    this.db
      .prepare(
        `INSERT OR IGNORE INTO events (id, task_id, seq, kind, event_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(evt.id, evt.taskId, evt.seq, evt.kind, JSON.stringify(evt), evt.timestamp);
  }

  getTaskEvents(taskId: string, limit = 200): EventEnvelope[] {
    const rows = this.db
      .prepare('SELECT event_json FROM events WHERE task_id = ? ORDER BY seq ASC LIMIT ?')
      .all(taskId, limit) as Array<{ event_json: string }>;
    return rows.map((r) => JSON.parse(r.event_json) as EventEnvelope);
  }

  saveProvider(cfg: ProviderConfig, encryptedApiKey: string | null, isDefault = false): void {
    if (isDefault) {
      this.db.exec('UPDATE providers SET is_default = 0');
    }
    this.db
      .prepare(
        `INSERT INTO providers (id, name, kind, base_url, model, encrypted_api_key, context_window, is_default, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           name = excluded.name,
           kind = excluded.kind,
           base_url = excluded.base_url,
           model = excluded.model,
           encrypted_api_key = COALESCE(excluded.encrypted_api_key, providers.encrypted_api_key),
           context_window = excluded.context_window,
           is_default = excluded.is_default,
           updated_at = excluded.updated_at`,
      )
      .run(
        cfg.id,
        cfg.name,
        cfg.kind,
        cfg.baseUrl,
        cfg.model,
        encryptedApiKey,
        cfg.contextWindow,
        isDefault ? 1 : 0,
        new Date().toISOString(),
      );
  }

  listProviders(): Array<ProviderConfig & { hasApiKey: boolean; isDefault: boolean; encryptedApiKey?: string }> {
    const rows = this.db.prepare('SELECT * FROM providers ORDER BY is_default DESC, updated_at DESC').all() as Array<
      Record<string, unknown>
    >;
    return rows.map((r) => ({
      id: String(r.id),
      name: String(r.name),
      kind: String(r.kind) as ProviderConfig['kind'],
      baseUrl: String(r.base_url),
      model: String(r.model),
      contextWindow: Number(r.context_window),
      hasApiKey: Boolean(r.encrypted_api_key),
      isDefault: Number(r.is_default) === 1,
      encryptedApiKey: r.encrypted_api_key ? String(r.encrypted_api_key) : undefined,
    }));
  }

  saveHandoff(bundle: HandoffBundle): void {
    this.db
      .prepare(
        `INSERT OR REPLACE INTO handoffs (id, logical_task_id, source_node_id, target_node_id, bundle_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(
        bundle.handoffId,
        bundle.logicalTaskId,
        bundle.sourceNodeId,
        bundle.targetNodeId,
        JSON.stringify(bundle),
        bundle.createdAt,
      );
  }

  getHandoff(id: string): HandoffBundle | undefined {
    const row = this.db.prepare('SELECT bundle_json FROM handoffs WHERE id = ?').get(id) as
      | { bundle_json: string }
      | undefined;
    return row ? (JSON.parse(row.bundle_json) as HandoffBundle) : undefined;
  }

  close(): void {
    this.db.close();
  }
}
