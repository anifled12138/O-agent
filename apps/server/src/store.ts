import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import type { ModelUsage } from '@harness/protocol';
import type { ProviderConfig } from '@harness/provider';

export interface PlanStep {
  id: string;
  title: string;
  status: 'pending' | 'in_progress' | 'done' | 'failed';
}

export interface ToolCallTrace {
  id: string;
  name: string;
  args: Record<string, unknown>;
  status: 'running' | 'done' | 'error';
  summary?: string;
  output?: unknown;
  error?: string;
  durationMs?: number;
}

export interface ChatSession {
  id: string;
  title: string;
  providerId: string | null;
  model: string | null;
  executionNodeId: string;
  workspaceDir: string;
  status: 'idle' | 'running' | 'error';
  planSteps: PlanStep[];
  createdAt: string;
  updatedAt: string;
}

export interface StoredMessage {
  id: string;
  sessionId: string;
  role: 'user' | 'assistant';
  content: string;
  reasoning?: string;
  toolCalls: ToolCallTrace[];
  checkpointId?: string;
  usage?: ModelUsage;
  createdAt: string;
}

export interface StoredCheckpoint {
  id: string;
  sessionId: string;
  workspaceTreeHash: string;
  snapshot: Record<string, string>;
  createdAt: string;
}

export interface ExperienceNote {
  id: string;
  title: string;
  tags: string[];
  content: string;
  sourceSessionId?: string;
  enabled: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface StoredProvider extends ProviderConfig {
  enabledModels: string[];
  availableModels: string[];
  hasApiKey: boolean;
  isDefault: boolean;
  encryptedApiKey?: string;
}

/**
 * Clean SQLite store powered by Node 22 built-in `node:sqlite`.
 * Single source of truth for real sessions, messages, workspace checkpoints, notes, and encrypted providers.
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
        enabled_models_json TEXT NOT NULL DEFAULT '[]',
        available_models_json TEXT NOT NULL DEFAULT '[]',
        encrypted_api_key TEXT,
        context_window INTEGER NOT NULL,
        is_default INTEGER NOT NULL DEFAULT 0,
        updated_at TEXT NOT NULL
      );
    `);

    this.ensureColumn('sessions', 'model', 'TEXT');
    this.ensureColumn('providers', 'enabled_models_json', "TEXT NOT NULL DEFAULT '[]'");
    this.ensureColumn('providers', 'available_models_json', "TEXT NOT NULL DEFAULT '[]'");
  }

  private ensureColumn(table: string, column: string, definition: string): void {
    const cols = this.db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
    if (!cols.some((c) => c.name === column)) {
      this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
    }
  }

  saveSession(s: ChatSession): void {
    this.db
      .prepare(
        `INSERT INTO sessions (id, title, provider_id, model, execution_node_id, workspace_dir, status, plan_steps_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           title = excluded.title,
           provider_id = excluded.provider_id,
           model = excluded.model,
           execution_node_id = excluded.execution_node_id,
           workspace_dir = excluded.workspace_dir,
           status = excluded.status,
           plan_steps_json = excluded.plan_steps_json,
           updated_at = excluded.updated_at`,
      )
      .run(
        s.id,
        s.title,
        s.providerId,
        s.model,
        s.executionNodeId,
        s.workspaceDir,
        s.status,
        JSON.stringify(s.planSteps),
        s.createdAt,
        s.updatedAt,
      );
  }

  getSession(id: string): ChatSession | undefined {
    const row = this.db.prepare('SELECT * FROM sessions WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    return row ? this.mapSession(row) : undefined;
  }

  listSessions(): ChatSession[] {
    const rows = this.db.prepare('SELECT * FROM sessions ORDER BY updated_at DESC LIMIT 100').all() as Array<
      Record<string, unknown>
    >;
    return rows.map((r) => this.mapSession(r));
  }

  deleteSession(id: string): void {
    this.db.prepare('DELETE FROM messages WHERE session_id = ?').run(id);
    this.db.prepare('DELETE FROM checkpoints WHERE session_id = ?').run(id);
    this.db.prepare('DELETE FROM sessions WHERE id = ?').run(id);
  }

  private mapSession(r: Record<string, unknown>): ChatSession {
    return {
      id: String(r.id),
      title: String(r.title),
      providerId: r.provider_id ? String(r.provider_id) : null,
      model: r.model ? String(r.model) : null,
      executionNodeId: String(r.execution_node_id),
      workspaceDir: String(r.workspace_dir),
      status: String(r.status) as ChatSession['status'],
      planSteps: JSON.parse(String(r.plan_steps_json || '[]')) as PlanStep[],
      createdAt: String(r.created_at),
      updatedAt: String(r.updated_at),
    };
  }

  saveMessage(m: StoredMessage): void {
    this.db
      .prepare(
        `INSERT INTO messages (id, session_id, role, content, reasoning, tool_calls_json, checkpoint_id, usage_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           content = excluded.content,
           reasoning = excluded.reasoning,
           tool_calls_json = excluded.tool_calls_json,
           checkpoint_id = excluded.checkpoint_id,
           usage_json = excluded.usage_json`,
      )
      .run(
        m.id,
        m.sessionId,
        m.role,
        m.content,
        m.reasoning ?? null,
        JSON.stringify(m.toolCalls),
        m.checkpointId ?? null,
        m.usage ? JSON.stringify(m.usage) : null,
        m.createdAt,
      );
  }

  listMessages(sessionId: string): StoredMessage[] {
    const rows = this.db
      .prepare('SELECT * FROM messages WHERE session_id = ? ORDER BY rowid ASC')
      .all(sessionId) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: String(r.id),
      sessionId: String(r.session_id),
      role: String(r.role) as 'user' | 'assistant',
      content: String(r.content),
      reasoning: r.reasoning ? String(r.reasoning) : undefined,
      toolCalls: JSON.parse(String(r.tool_calls_json || '[]')) as ToolCallTrace[],
      checkpointId: r.checkpoint_id ? String(r.checkpoint_id) : undefined,
      usage: r.usage_json ? (JSON.parse(String(r.usage_json)) as ModelUsage) : undefined,
      createdAt: String(r.created_at),
    }));
  }

  deleteMessagesFrom(sessionId: string, fromMessageId: string): void {
    const row = this.db
      .prepare('SELECT rowid FROM messages WHERE session_id = ? AND id = ?')
      .get(sessionId, fromMessageId) as { rowid: number } | undefined;
    if (!row) return;
    this.db.prepare('DELETE FROM messages WHERE session_id = ? AND rowid >= ?').run(sessionId, row.rowid);
  }

  saveCheckpoint(ckpt: StoredCheckpoint): void {
    this.db
      .prepare(
        `INSERT OR REPLACE INTO checkpoints (id, session_id, workspace_tree_hash, snapshot_json, created_at)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(ckpt.id, ckpt.sessionId, ckpt.workspaceTreeHash, JSON.stringify(ckpt.snapshot), ckpt.createdAt);
  }

  getCheckpoint(id: string): StoredCheckpoint | undefined {
    const row = this.db.prepare('SELECT * FROM checkpoints WHERE id = ?').get(id) as
      | Record<string, unknown>
      | undefined;
    if (!row) return undefined;
    return {
      id: String(row.id),
      sessionId: String(row.session_id),
      workspaceTreeHash: String(row.workspace_tree_hash),
      snapshot: JSON.parse(String(row.snapshot_json)) as Record<string, string>,
      createdAt: String(row.created_at),
    };
  }

  saveNote(note: ExperienceNote): void {
    this.db
      .prepare(
        `INSERT INTO notes (id, title, tags_json, content, source_session_id, enabled, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           title = excluded.title,
           tags_json = excluded.tags_json,
           content = excluded.content,
           enabled = excluded.enabled,
           updated_at = excluded.updated_at`,
      )
      .run(
        note.id,
        note.title,
        JSON.stringify(note.tags),
        note.content,
        note.sourceSessionId ?? null,
        note.enabled ? 1 : 0,
        note.createdAt,
        note.updatedAt,
      );
  }

  listNotes(): ExperienceNote[] {
    const rows = this.db.prepare('SELECT * FROM notes ORDER BY updated_at DESC').all() as Array<
      Record<string, unknown>
    >;
    return rows.map((r) => ({
      id: String(r.id),
      title: String(r.title),
      tags: JSON.parse(String(r.tags_json || '[]')) as string[],
      content: String(r.content),
      sourceSessionId: r.source_session_id ? String(r.source_session_id) : undefined,
      enabled: Number(r.enabled) === 1,
      createdAt: String(r.created_at),
      updatedAt: String(r.updated_at),
    }));
  }

  deleteNote(id: string): void {
    this.db.prepare('DELETE FROM notes WHERE id = ?').run(id);
  }

  saveProvider(
    cfg: ProviderConfig & { enabledModels?: string[]; availableModels?: string[] },
    encryptedApiKey: string | null,
    isDefault = false,
  ): void {
    if (isDefault) {
      this.db.exec('UPDATE providers SET is_default = 0');
    }
    const enabled = Array.from(
      new Set((cfg.enabledModels && cfg.enabledModels.length > 0 ? cfg.enabledModels : [cfg.model]).filter(Boolean)),
    );
    const available = Array.from(
      new Set([...(cfg.availableModels ?? []), ...enabled].filter(Boolean)),
    );
    const defaultModel = cfg.model || enabled[0] || '';

    this.db
      .prepare(
        `INSERT INTO providers (id, name, kind, base_url, model, enabled_models_json, available_models_json, encrypted_api_key, context_window, is_default, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           name = excluded.name,
           kind = excluded.kind,
           base_url = excluded.base_url,
           model = excluded.model,
           enabled_models_json = excluded.enabled_models_json,
           available_models_json = excluded.available_models_json,
           encrypted_api_key = COALESCE(excluded.encrypted_api_key, providers.encrypted_api_key),
           context_window = excluded.context_window,
           is_default = CASE WHEN excluded.is_default = 1 THEN 1 ELSE providers.is_default END,
           updated_at = excluded.updated_at`,
      )
      .run(
        cfg.id,
        cfg.name,
        cfg.kind,
        cfg.baseUrl,
        defaultModel,
        JSON.stringify(enabled),
        JSON.stringify(available),
        encryptedApiKey,
        cfg.contextWindow,
        isDefault ? 1 : 0,
        new Date().toISOString(),
      );
  }

  getProvider(id: string): StoredProvider | undefined {
    const row = this.db.prepare('SELECT * FROM providers WHERE id = ?').get(id) as
      | Record<string, unknown>
      | undefined;
    return row ? this.mapProvider(row) : undefined;
  }

  deleteProvider(id: string): void {
    this.db.prepare('DELETE FROM providers WHERE id = ?').run(id);
  }

  listProviders(): StoredProvider[] {
    const rows = this.db.prepare('SELECT * FROM providers ORDER BY is_default DESC, updated_at DESC').all() as Array<
      Record<string, unknown>
    >;
    return rows.map((r) => this.mapProvider(r));
  }

  private mapProvider(r: Record<string, unknown>): StoredProvider {
    const model = String(r.model);
    let enabled: string[] = [];
    let available: string[] = [];
    try {
      enabled = JSON.parse(String(r.enabled_models_json || '[]')) as string[];
    } catch {
      enabled = [];
    }
    try {
      available = JSON.parse(String(r.available_models_json || '[]')) as string[];
    } catch {
      available = [];
    }
    if (enabled.length === 0 && model) enabled = [model];
    if (available.length === 0) available = [...enabled];
    return {
      id: String(r.id),
      name: String(r.name),
      kind: String(r.kind) as ProviderConfig['kind'],
      baseUrl: String(r.base_url),
      model,
      enabledModels: enabled,
      availableModels: available,
      contextWindow: Number(r.context_window),
      hasApiKey: Boolean(r.encrypted_api_key),
      isDefault: Number(r.is_default) === 1,
      encryptedApiKey: r.encrypted_api_key ? String(r.encrypted_api_key) : undefined,
    };
  }

  close(): void {
    this.db.close();
  }
}
