import type { DatabaseSync } from 'node:sqlite';
import { DEFAULT_PERMISSION_PROFILE } from '@harness/protocol';

export interface Migration {
  readonly version: number;
  readonly name: string;
  // Only synchronous DDL/data changes may run inside the transaction.
  up(db: DatabaseSync): undefined;
}

type ColumnDefinition = 'TEXT' | 'INTEGER' | 'INTEGER NOT NULL DEFAULT 1'
  | "TEXT NOT NULL DEFAULT '[]'" | "TEXT NOT NULL DEFAULT '{}'"
  | `TEXT NOT NULL DEFAULT '${typeof DEFAULT_PERMISSION_PROFILE}'`;

function ensureColumn(db: DatabaseSync, table: string, column: string, definition: ColumnDefinition) {
  const identifier = /^[a-z_][a-z_0-9]*$/i;
  if (!identifier.test(table) || !identifier.test(column)) throw new Error('Invalid migration identifier');
  const existing = db.prepare('SELECT 1 FROM pragma_table_info(?) WHERE name = ? COLLATE NOCASE')
    .get(table, column);
  if (!existing) db.exec(`ALTER TABLE "${table}" ADD COLUMN "${column}" ${definition}`);
}

export const migrations: readonly Migration[] = [
  {
    version: 1,
    name: 'core_tables',
    up(db) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS sessions (
          id TEXT PRIMARY KEY,
          title TEXT NOT NULL,
          provider_id TEXT,
          execution_node_id TEXT NOT NULL,
          workspace_dir TEXT NOT NULL,
          status TEXT NOT NULL DEFAULT 'idle',
          plan_steps_json TEXT NOT NULL DEFAULT '[]',
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS messages (
          id TEXT PRIMARY KEY,
          session_id TEXT NOT NULL,
          role TEXT NOT NULL,
          content TEXT NOT NULL,
          reasoning TEXT,
          tool_calls_json TEXT NOT NULL DEFAULT '[]',
          checkpoint_id TEXT,
          usage_json TEXT,
          created_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_messages_session ON messages(session_id, created_at);

        CREATE TABLE IF NOT EXISTS checkpoints (
          id TEXT PRIMARY KEY,
          session_id TEXT NOT NULL,
          workspace_tree_hash TEXT NOT NULL,
          snapshot_json TEXT NOT NULL,
          created_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS notes (
          id TEXT PRIMARY KEY,
          title TEXT NOT NULL,
          tags_json TEXT NOT NULL DEFAULT '[]',
          content TEXT NOT NULL,
          source_session_id TEXT,
          enabled INTEGER NOT NULL DEFAULT 1,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS providers (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          kind TEXT NOT NULL,
          base_url TEXT NOT NULL,
          model TEXT NOT NULL,
          models_json TEXT NOT NULL DEFAULT '[]',
          enabled_models_json TEXT NOT NULL DEFAULT '[]',
          available_models_json TEXT NOT NULL DEFAULT '[]',
          encrypted_api_key TEXT,
          context_window INTEGER NOT NULL,
          is_default INTEGER NOT NULL DEFAULT 0,
          updated_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS app_settings (
          key TEXT PRIMARY KEY,
          value_json TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS custom_tools (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL UNIQUE,
          description TEXT NOT NULL,
          tier TEXT NOT NULL,
          version TEXT NOT NULL,
          digest TEXT NOT NULL,
          source_code TEXT NOT NULL,
          input_schema_json TEXT NOT NULL DEFAULT '{"type":"object"}',
          output_schema_json TEXT NOT NULL DEFAULT '{"type":"object"}',
          sample_input_json TEXT NOT NULL DEFAULT '{}',
          permissions_json TEXT NOT NULL,
          enabled INTEGER NOT NULL DEFAULT 1,
          evidence_count INTEGER NOT NULL DEFAULT 0,
          versions_json TEXT NOT NULL DEFAULT '[]',
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS scheduled_jobs (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          cron_expression TEXT NOT NULL,
          prompt TEXT NOT NULL,
          session_id TEXT,
          workspace_dir TEXT,
          provider_id TEXT,
          model TEXT,
          enabled INTEGER NOT NULL DEFAULT 1,
          last_run_at TEXT,
          last_status TEXT NOT NULL DEFAULT 'idle',
          last_output TEXT,
          run_count INTEGER NOT NULL DEFAULT 0,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS events (
          id TEXT PRIMARY KEY,
          task_id TEXT NOT NULL,
          parent_event_id TEXT,
          node_id TEXT,
          seq INTEGER NOT NULL,
          timestamp TEXT NOT NULL,
          origin_runtime_id TEXT NOT NULL,
          kind TEXT NOT NULL,
          payload_json TEXT NOT NULL,
          prefix_hash TEXT NOT NULL,
          digest TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_events_task_seq ON events(task_id, seq);
        CREATE INDEX IF NOT EXISTS idx_events_seq ON events(seq);
      `);
    },
  },
  {
    version: 2,
    name: 'session_context_and_provider_models',
    up(db) {
      ensureColumn(db, 'sessions', 'model', 'TEXT');
      ensureColumn(db, 'sessions', 'permission_profile', `TEXT NOT NULL DEFAULT '${DEFAULT_PERMISSION_PROFILE}'`);
      ensureColumn(db, 'sessions', 'compress_at', 'INTEGER');
      ensureColumn(db, 'sessions', 'compacted_summary', 'TEXT');
      ensureColumn(db, 'sessions', 'compacted_up_to_msg_id', 'TEXT');
      ensureColumn(db, 'sessions', 'active_branch_id', 'TEXT');
      ensureColumn(db, 'sessions', 'last_manifest_json', 'TEXT');
      ensureColumn(db, 'messages', 'attachments_json', "TEXT NOT NULL DEFAULT '[]'");
      ensureColumn(db, 'providers', 'models_json', "TEXT NOT NULL DEFAULT '[]'");
      ensureColumn(db, 'providers', 'enabled_models_json', "TEXT NOT NULL DEFAULT '[]'");
      ensureColumn(db, 'providers', 'available_models_json', "TEXT NOT NULL DEFAULT '[]'");
    },
  },
  {
    version: 3,
    name: 'note_revisions',
    up(db) {
      ensureColumn(db, 'notes', 'version', 'INTEGER NOT NULL DEFAULT 1');
      ensureColumn(db, 'notes', 'constraints_json', "TEXT NOT NULL DEFAULT '{}'");
      db.exec(`CREATE TABLE IF NOT EXISTS note_history (
          id TEXT NOT NULL, version INTEGER NOT NULL, body TEXT NOT NULL, PRIMARY KEY(id,version)
        );
        CREATE TRIGGER IF NOT EXISTS archive_note BEFORE UPDATE ON notes
        BEGIN
          INSERT INTO note_history VALUES(OLD.id,OLD.version,json_object('id', OLD.id, 'title', OLD.title,
            'version', OLD.version, 'tags', json(OLD.tags_json), 'content', OLD.content,
            'sourceSessionId', OLD.source_session_id, 'enabled', json(CASE OLD.enabled WHEN 1 THEN 'true' ELSE 'false' END),
            'envConstraints', json(OLD.constraints_json), 'createdAt', OLD.created_at, 'updatedAt', OLD.updated_at));
        END;
        CREATE TRIGGER IF NOT EXISTS remove_note_revisions AFTER DELETE ON notes
        BEGIN DELETE FROM note_history WHERE id=OLD.id; END;`);
    },
  },
  {
    version: 4,
    name: 'durable_dag_node_runs',
    up(db) {
      db.exec(`CREATE TABLE dag_node_runs (
        session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        node_id TEXT NOT NULL,
        title TEXT NOT NULL,
        goal TEXT,
        depends_on_json TEXT NOT NULL DEFAULT '[]',
        status TEXT NOT NULL CHECK(status IN ('pending','running','done','failed','interrupted','skipped','invalidated')),
        attempt_count INTEGER NOT NULL DEFAULT 0 CHECK(attempt_count >= 0),
        started_at TEXT,
        ended_at TEXT,
        duration_ms INTEGER CHECK(duration_ms >= 0),
        summary TEXT,
        failure_reason TEXT,
        checkpoint_id TEXT,
        artifacts_json TEXT NOT NULL DEFAULT '[]',
        updated_at TEXT NOT NULL,
        PRIMARY KEY(session_id, node_id)
      );
      CREATE INDEX dag_running_sessions ON dag_node_runs(session_id) WHERE status = 'running';`);
    },
  },
  {
    version: 5,
    name: 'session_title_ownership',
    up(db) {
      ensureColumn(db, 'sessions', 'title_owner', 'TEXT');
    },
  },
];

export function applyMigrations(db: DatabaseSync, steps: readonly Migration[] = migrations): void {
  db.exec(`CREATE TABLE IF NOT EXISTS schema_migrations (
    version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL
  )`);
  const lookup = db.prepare('SELECT name FROM schema_migrations WHERE version = ?');
  const record = db.prepare('INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)');
  let previous = 0;
  for (const { version, name, up } of steps) {
    if (!Number.isSafeInteger(version) || version <= previous) {
      throw new Error(`Migration versions must strictly increase: ${version}`);
    }
    previous = version;
    // Acquire the writer lock before checking the ledger. Another process may be starting too.
    db.exec('BEGIN IMMEDIATE');
    try {
      const applied = lookup.get(version);
      if (applied && applied.name !== name) throw new Error(`Version already used by ${applied.name}`);
      if (!applied) {
        up(db);
        record.run(version, name, new Date().toISOString());
        if (lookup.get(version)?.name !== name) throw new Error('Migration record missing');
      }
      db.exec('COMMIT');
    } catch (cause) {
      const message = `Migration ${version} (${name}) failed`;
      try {
        db.exec('ROLLBACK');
      } catch (rollback) {
        throw new AggregateError([cause, rollback], message + ' and rollback failed');
      }
      throw new Error(message + ': ' + String(cause), { cause });
    }
  }
}
