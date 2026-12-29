import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import {
  DEFAULT_PERMISSION_PROFILE,
  computeDigest,
  computePrefixHash,
  type CapabilityTier,
  type EventEnvelope,
  type EventKind,
  type JsonSchema,
  type MessageAttachment,
  type ModelUsage,
  type PermissionManifest,
} from '@harness/protocol';
import { workspaceCAS, type WorkspaceManifest } from '@harness/dag';
import { constrain, defaultWindow, type ModelLimits, inferModelDefaults, type ModelOption, type ProviderConfig } from '@harness/provider';
import { normalizePermissionProfile, type PermissionProfile } from './approval.js';
import { RuntimeStore } from './store-runtime.js';
import { WorkspaceStore } from './store-workspace.js';
import { EvolutionStore } from './store-evolution.js';
import { AsyncTaskStore } from './store-async.js';
import { GitStore } from './store-git.js';
import { AgentsStore } from './store-agents.js';
import { MemoryStore } from './store-memory.js';
import { A2AStore } from './store-a2a.js';
import { PluginsStore } from './store-plugins.js';
import { OpsStore } from './store-ops.js';

export interface PlanStep {
  id: string;
  title: string;
  goal?: string;
  status: 'pending' | 'in_progress' | 'done' | 'failed' | 'invalidated';
  dependsOn?: string[];
  revision?: number;
  summary?: string;
  checkpointId?: string;
  failureReason?: string;
  updatedAt?: string;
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
  permissionProfile: PermissionProfile;
  compressAt?: number | null;
  compactedSummary?: string;
  compactedUpToMessageId?: string;
  status:
    | 'idle'
    | 'running'
    | 'waiting_approval'
    | 'waiting_user'
    | 'waiting_async'
    | 'verifying'
    | 'budget_exhausted'
    | 'interrupted'
    | 'needs_reconciliation'
    | 'error';
  planSteps: PlanStep[];
  activeBranchId?: string | null;
  lastWorkspaceManifest?: WorkspaceManifest;
  messageCount?: number;
  createdAt: string;
  updatedAt: string;
}

export interface StoredMessage {
  id: string;
  sessionId: string;
  role: 'user' | 'assistant';
  content: string;
  attachments?: MessageAttachment[];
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
  version?: number;
  envConstraints?: import('@harness/protocol').WikiEntry['envConstraints'];
  id: string;
  title: string;
  tags: string[];
  content: string;
  sourceSessionId?: string;
  enabled: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface ToolVersionSnapshot {
  version: string;
  digest: string;
  tier: Exclude<CapabilityTier, 'BUILTIN'>;
  sourceCode: string;
  permissions: PermissionManifest;
  sampleInput: Record<string, unknown>;
  note?: string;
  savedAt: string;
}

export interface StoredCustomTool {
  id: string;
  name: string;
  description: string;
  tier: Exclude<CapabilityTier, 'BUILTIN'>;
  version: string;
  digest: string;
  sourceCode: string;
  inputSchema: JsonSchema;
  outputSchema: JsonSchema;
  sampleInput: Record<string, unknown>;
  permissions: PermissionManifest;
  enabled: boolean;
  evidenceCount: number;
  versions: ToolVersionSnapshot[];
  createdAt: string;
  updatedAt: string;
}

export interface ScheduledJob {
  id: string;
  name: string;
  cronExpression: string;
  prompt: string;
  sessionId?: string;
  workspaceDir?: string;
  providerId?: string;
  model?: string;
  enabled: boolean;
  lastRunAt?: string;
  lastStatus: 'idle' | 'running' | 'ok' | 'budget_exhausted' | 'interrupted' | 'error';
  lastOutput?: string;
  runCount: number;
  createdAt: string;
  updatedAt: string;
}

export interface StoredProvider extends ProviderConfig {
  models: ModelOption[];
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
  public readonly runtime: RuntimeStore;
  public readonly workspace: WorkspaceStore;
  public readonly evolution: EvolutionStore;
  public readonly async: AsyncTaskStore;
  public readonly git: GitStore;
  public readonly agents: AgentsStore;
  public readonly memory: MemoryStore;
  public readonly a2a: A2AStore;
  public readonly plugins: PluginsStore;
  public readonly ops: OpsStore;

  constructor(dbPath: string) {
    if (dbPath !== ':memory:') {
      mkdirSync(path.dirname(dbPath), { recursive: true });
    }
    this.db = new DatabaseSync(dbPath);
    this.db.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000; PRAGMA synchronous = NORMAL;');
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

    this.ensureColumn('sessions', 'model', 'TEXT');
<<<<<<< HEAD
    this.ensureColumn('sessions', 'permission_profile', `TEXT NOT NULL DEFAULT '${DEFAULT_PERMISSION_PROFILE}'`);
=======
    this.ensureColumn('sessions', 'permission_profile', "TEXT NOT NULL DEFAULT 'workspace_auto'");
    this.ensureColumn('sessions', 'compress_at', 'INTEGER');
>>>>>>> feat/p3-compact-plugins
    this.ensureColumn('sessions', 'compacted_summary', 'TEXT');
    this.ensureColumn('sessions', 'compacted_up_to_msg_id', 'TEXT');
    this.ensureColumn('sessions', 'active_branch_id', 'TEXT');
    this.ensureColumn('sessions', 'last_manifest_json', 'TEXT');
    this.ensureColumn('messages', 'attachments_json', "TEXT NOT NULL DEFAULT '[]'");
    this.ensureColumn('providers', 'models_json', "TEXT NOT NULL DEFAULT '[]'");
    this.ensureColumn('providers', 'enabled_models_json', "TEXT NOT NULL DEFAULT '[]'");
    this.ensureColumn('providers', 'available_models_json', "TEXT NOT NULL DEFAULT '[]'");
    this.ensureColumn('notes', 'version', 'INTEGER NOT NULL DEFAULT 1');
    this.ensureColumn('notes', 'constraints_json', "TEXT NOT NULL DEFAULT '{}'");
    this.db.exec(`CREATE TABLE IF NOT EXISTS note_history (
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
    this.runtime = new RuntimeStore(this.db);
    this.workspace = new WorkspaceStore(this.db, workspaceCAS(), intent => {
      const session = this.getSession(intent.session);
      if (!session) throw new Error('Missing rewrite session');
      const original = new Map(session.planSteps.map(step => [step.id, step.dependsOn]));
      session.planSteps = intent.steps.map(step => ({ ...step, dependsOn: original.get(step.id) }));
      session.lastWorkspaceManifest = intent.target;
      session.updatedAt = new Date().toISOString();
      this.runtime.markStepsSuperseded(session.id, intent.invalid, intent.invocation);
      this.saveSession(session);
    });
    this.evolution = new EvolutionStore(this.db);
    this.async = new AsyncTaskStore(this.db);
    this.git = new GitStore(this.db);
    this.agents = new AgentsStore(this.db);
    this.memory = new MemoryStore(this.db);
    this.a2a = new A2AStore(this.db);
    this.plugins = new PluginsStore(this.db);
    this.ops = new OpsStore(this.db);
  }

  getRawDb(): DatabaseSync {
    return this.db;
  }

  private ensureColumn(table: string, column: string, definition: string): void {
    const cols = this.db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
    if (!cols.some((c) => c.name === column)) {
      this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
    }
  }

  /** Verify related session writes together, even inside an existing transaction. */
  withSessionWrite<T>(write: () => T): T {
    this.db.exec('SAVEPOINT session_write');
    try {
      const value = write();
      this.db.exec('RELEASE session_write');
      return value;
    } catch (error) {
      this.db.exec('ROLLBACK TO session_write; RELEASE session_write');
      throw error;
    }
  }

  saveCompaction(sessionId: string, summary: string, cutoffId: string): void {
    const result = this.db.prepare(`
      UPDATE sessions SET compacted_summary = ?, compacted_up_to_msg_id = ?, updated_at = ?
      WHERE id = ? AND EXISTS (SELECT 1 FROM messages WHERE session_id = ? AND id = ?)
    `).run(summary, cutoffId, new Date().toISOString(), sessionId, sessionId, cutoffId);
    if (!result.changes) throw new Error('压缩边界已失效');
  }

  getSessionCompressAt(id: string): number | null {
    const row = this.db.prepare('SELECT compress_at FROM sessions WHERE id = ?').get(id);
    return row?.compress_at == null ? null : Number(row.compress_at);
  }

  allowWorkspaceAuto(id: string): PermissionProfile {
    this.db.prepare(`UPDATE sessions SET permission_profile = 'workspace_auto'
      WHERE id = ? AND permission_profile IN ('ask_every_time', 'readonly')`).run(id);
    const profile = this.getSession(id)?.permissionProfile;
    if (!profile || profile === 'ask_every_time') throw new Error('工作区自动权限保存验证失败');
    return profile;
  }

  // A running turn holds an older session object while PATCH may change its permissions or compressAt.
  saveRunSession(s: ChatSession): void {
    const row = this.db.prepare('SELECT permission_profile FROM sessions WHERE id = ?').get(s.id);
    if (row) s.permissionProfile = normalizePermissionProfile(row.permission_profile);
    this.saveSession(s, false);
  }

  saveSession(s: ChatSession, updateCompressAt = s.compressAt !== undefined): void {
    this.db
      .prepare(
        `INSERT INTO sessions (id, title, provider_id, model, execution_node_id, workspace_dir, permission_profile, compress_at, compacted_summary, compacted_up_to_msg_id, status, plan_steps_json, active_branch_id, last_manifest_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           title = excluded.title,
           provider_id = excluded.provider_id,
           model = excluded.model,
           execution_node_id = excluded.execution_node_id,
           workspace_dir = excluded.workspace_dir,
           permission_profile = excluded.permission_profile,
           ${updateCompressAt ? 'compress_at = excluded.compress_at,' : ''}
           compacted_summary = excluded.compacted_summary,
           compacted_up_to_msg_id = excluded.compacted_up_to_msg_id,
           status = excluded.status,
           plan_steps_json = excluded.plan_steps_json,
           active_branch_id = excluded.active_branch_id,
           last_manifest_json = excluded.last_manifest_json,
           updated_at = excluded.updated_at`,
      )
      .run(
        s.id,
        s.title,
        s.providerId,
        s.model,
        s.executionNodeId,
        s.workspaceDir,
        normalizePermissionProfile(s.permissionProfile),
        s.compressAt ?? null,
        s.compactedSummary ?? null,
        s.compactedUpToMessageId ?? null,
        s.status,
        JSON.stringify(s.planSteps),
        s.activeBranchId ?? null,
        s.lastWorkspaceManifest ? JSON.stringify(s.lastWorkspaceManifest) : null,
        s.createdAt,
        s.updatedAt,
      );
  }

  getSession(id: string): ChatSession | undefined {
    const row = this.db
      .prepare(
        `SELECT s.*, (SELECT COUNT(*) FROM messages m WHERE m.session_id = s.id) AS message_count
         FROM sessions s WHERE s.id = ?`,
      )
      .get(id) as Record<string, unknown> | undefined;
    return row ? this.mapSession(row) : undefined;
  }

  listSessions(): ChatSession[] {
    const rows = this.db
      .prepare(
        `SELECT s.*, (SELECT COUNT(*) FROM messages m WHERE m.session_id = s.id) AS message_count
         FROM sessions s ORDER BY s.updated_at DESC LIMIT 100`,
      )
      .all() as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapSession(r));
  }

  deleteSession(id: string): void {
    this.async.deleteSessionData(id);
    this.evolution.deleteSessionData(id);
    this.runtime.deleteSessionData(id);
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
      permissionProfile: normalizePermissionProfile(r.permission_profile),
      compressAt: r.compress_at == null ? null : Number(r.compress_at),
      compactedSummary: r.compacted_summary ? String(r.compacted_summary) : undefined,
      compactedUpToMessageId: r.compacted_up_to_msg_id ? String(r.compacted_up_to_msg_id) : undefined,
      status: String(r.status) as ChatSession['status'],
      planSteps: JSON.parse(String(r.plan_steps_json || '[]')) as PlanStep[],
      activeBranchId: r.active_branch_id ? String(r.active_branch_id) : null,
      lastWorkspaceManifest: r.last_manifest_json
        ? (JSON.parse(String(r.last_manifest_json)) as WorkspaceManifest)
        : undefined,
      messageCount: r.message_count !== undefined ? Number(r.message_count) : undefined,
      createdAt: String(r.created_at),
      updatedAt: String(r.updated_at),
    };
  }

  saveMessage(m: StoredMessage): void {
    this.db
      .prepare(
        `INSERT INTO messages (id, session_id, role, content, attachments_json, reasoning, tool_calls_json, checkpoint_id, usage_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           content = excluded.content,
           attachments_json = excluded.attachments_json,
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
        JSON.stringify(m.attachments ?? []),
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
    return rows.map((r) => {
      let attachments: MessageAttachment[] = [];
      try {
        attachments = JSON.parse(String(r.attachments_json || '[]')) as MessageAttachment[];
      } catch {
        attachments = [];
      }
      return {
        id: String(r.id),
        sessionId: String(r.session_id),
        role: String(r.role) as 'user' | 'assistant',
        content: String(r.content),
        attachments: attachments.length > 0 ? attachments : undefined,
        reasoning: r.reasoning ? String(r.reasoning) : undefined,
        toolCalls: JSON.parse(String(r.tool_calls_json || '[]')) as ToolCallTrace[],
        checkpointId: r.checkpoint_id ? String(r.checkpoint_id) : undefined,
        usage: r.usage_json ? (JSON.parse(String(r.usage_json)) as ModelUsage) : undefined,
        createdAt: String(r.created_at),
      };
    });
  }

  deleteMessagesFrom(sessionId: string, fromMessageId: string): void {
    const row = this.db
      .prepare('SELECT rowid, created_at FROM messages WHERE session_id = ? AND id = ?')
      .get(sessionId, fromMessageId) as { rowid: number; created_at: string } | undefined;
    if (!row) return;
    this.runtime.truncateTurnsFromTimestamp(sessionId, String(row.created_at));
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
        `INSERT INTO notes (id, title, tags_json, content, source_session_id, enabled, created_at, updated_at, constraints_json)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           title = excluded.title,
           tags_json = excluded.tags_json,
           constraints_json = excluded.constraints_json,
           version = notes.version + 1,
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
        JSON.stringify(note.envConstraints ?? {}),
      );
  }

  listNotes(): ExperienceNote[] {
    const rows = this.db.prepare('SELECT * FROM notes ORDER BY updated_at DESC').all() as Array<
      Record<string, unknown>
    >;
    return rows.map((r) => ({
      id: String(r.id),
      title: String(r.title),
      version: Number(r.version),
      envConstraints: JSON.parse(String(r.constraints_json || '{}')),
      tags: JSON.parse(String(r.tags_json || '[]')) as string[],
      content: String(r.content),
      sourceSessionId: r.source_session_id ? String(r.source_session_id) : undefined,
      enabled: Number(r.enabled) === 1,
      createdAt: String(r.created_at),
      updatedAt: String(r.updated_at),
    }));
  }

  noteHistory(id: string): ExperienceNote[] {
    return this.db.prepare('SELECT body FROM note_history WHERE id=? ORDER BY version DESC')
      .all(id).map(r => JSON.parse(String(r.body)));
  }

  deleteNote(id: string): void {
    this.db.prepare('DELETE FROM notes WHERE id = ?').run(id);
  }

  private readonly pendingLimits = new Map<string, ModelLimits>();

  modelPolicy(kind: ProviderConfig['kind'], base: string, model: ModelOption, observed?: ModelLimits, prior?: ModelLimits) {
    const key = computeDigest([kind, base.trim().replace(/\/+$/, ''), model.id]);
    if (observed) {
      if (this.pendingLimits.size >= 4096) this.pendingLimits.delete(this.pendingLimits.keys().next().value!);
      this.pendingLimits.set(key, observed);
    }
    return constrain(model, kind, base, { ...prior, ...this.pendingLimits.get(key) });
  }

  saveProvider(
    cfg: ProviderConfig & {
      models?: ModelOption[];
      enabledModels?: string[];
      availableModels?: string[];
    },
    encryptedApiKey: string | null,
    isDefault = false,
  ): void {
    if (isDefault) {
      this.db.exec('UPDATE providers SET is_default = 0');
    }

    // Build normalized canonical ModelOption[]
    let normalizedModels: ModelOption[] = [];
    if (cfg.models && cfg.models.length > 0) {
      const seen = new Set<string>();
      for (const m of cfg.models) {
        const id = m.id.trim();
        if (!id || seen.has(id)) continue;
        seen.add(id);

        normalizedModels.push({
          id,
          displayName: m.displayName?.trim() || undefined,
          enabled: Boolean(m.enabled),
          contextWindow: m.contextWindow,
          maxTokens: m.maxTokens,
          effort: m.effort,
          compressAt: m.compressAt,
          rates: m.rates,
          taskTokens: m.taskTokens,
          supportsVision: Boolean(m.supportsVision),
          supportsReasoning: Boolean(m.supportsReasoning),
          origin: m.origin ?? 'custom',
          missingUpstream: Boolean(m.missingUpstream),
        });
      }
    } else {
      const enabledSet = new Set(
        (cfg.enabledModels && cfg.enabledModels.length > 0 ? cfg.enabledModels : [cfg.model])
          .map((s) => s.trim())
          .filter(Boolean),
      );
      const allIds = Array.from(
        new Set([...(cfg.availableModels ?? []), ...enabledSet].map((s) => s.trim()).filter(Boolean)),
      );
      normalizedModels = allIds.map((id) => ({
        id,
        enabled: enabledSet.has(id),
        ...inferModelDefaults(id),
      }));
    }

    const previous = this.getProvider(cfg.id);
    const trusted = previous?.kind === cfg.kind && previous.baseUrl === cfg.baseUrl
      ? new Map(previous.models.map(m => [m.id, m.limits])) : undefined;
    normalizedModels = normalizedModels.map(m => this.modelPolicy(cfg.kind, cfg.baseUrl,
      cfg.models?.length ? m : { ...m, contextWindow: defaultWindow(cfg.kind, cfg.baseUrl) },
      undefined, trusted?.get(m.id)));
    const enabledIds = normalizedModels.filter((m) => m.enabled).map((m) => m.id);
    if (enabledIds.length === 0 && normalizedModels.length > 0) {
      normalizedModels[0].enabled = true;
      enabledIds.push(normalizedModels[0].id);
    }
    const availableIds = normalizedModels.map((m) => m.id);
    const defaultModel =
      (cfg.model && enabledIds.includes(cfg.model) ? cfg.model : enabledIds[0]) ||
      availableIds[0] ||
      '';

    this.db
      .prepare(
        `INSERT INTO providers (id, name, kind, base_url, model, models_json, enabled_models_json, available_models_json, encrypted_api_key, context_window, is_default, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           name = excluded.name,
           kind = excluded.kind,
           base_url = excluded.base_url,
           model = excluded.model,
           models_json = excluded.models_json,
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
        JSON.stringify(normalizedModels),
        JSON.stringify(enabledIds),
        JSON.stringify(availableIds),
        encryptedApiKey,
        normalizedModels.find(m => m.id === defaultModel)?.contextWindow ?? cfg.contextWindow,
        isDefault ? 1 : 0,
        new Date().toISOString(),
      );
  }

  renameSessionModel(providerId: string, oldModelId: string, newModelId: string): void {
    this.db
      .prepare('UPDATE sessions SET model = ? WHERE provider_id = ? AND model = ?')
      .run(newModelId, providerId, oldModelId);
  }

  getProvider(id: string): StoredProvider | undefined {
    const row = this.db.prepare('SELECT * FROM providers WHERE id = ?').get(id) as
      | Record<string, unknown>
      | undefined;
    return row ? this.mapProvider(row) : undefined;
  }

  deleteProvider(id: string): void {
    const target = this.getProvider(id);
    this.db.prepare('DELETE FROM providers WHERE id = ?').run(id);
    if (target?.isDefault) {
      const next = this.listProviders()[0];
      if (next) {
        this.db.prepare('UPDATE providers SET is_default = 1 WHERE id = ?').run(next.id);
      }
    }
  }

  listProviders(): StoredProvider[] {
    const rows = this.db.prepare('SELECT * FROM providers ORDER BY is_default DESC, updated_at DESC').all() as Array<
      Record<string, unknown>
    >;
    return rows.map((r) => this.mapProvider(r));
  }

  private mapProvider(r: Record<string, unknown>): StoredProvider {
    const model = String(r.model);
    let models: ModelOption[] = [];
    try {
      const parsed = JSON.parse(String(r.models_json || '[]')) as ModelOption[];
      if (Array.isArray(parsed) && parsed.length > 0) {
        models = parsed;
      }
    } catch {
      models = [];
    }

    if (models.length === 0) {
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
      const allIds = Array.from(new Set([...enabled, ...available].filter(Boolean)));
      const enabledSet = new Set(enabled);
      models = allIds.map((id) => ({
        id,
        enabled: enabledSet.has(id),
        ...inferModelDefaults(id),
      }));
    }

    models = models.map(m => constrain(m, String(r.kind) as ProviderConfig['kind'], String(r.base_url), m.limits));
    const enabledModels = models.filter((m) => m.enabled).map((m) => m.id);
    const availableModels = models.map((m) => m.id);

    return {
      id: String(r.id),
      name: String(r.name),
      kind: String(r.kind) as ProviderConfig['kind'],
      baseUrl: String(r.base_url),
      model: model || enabledModels[0] || availableModels[0] || '',
      models,
      enabledModels: enabledModels.length > 0 ? enabledModels : model ? [model] : [],
      availableModels,
      contextWindow: models.find(m => m.id === model)?.contextWindow ?? Number(r.context_window),
      hasApiKey: Boolean(r.encrypted_api_key),
      isDefault: Number(r.is_default) === 1,
      encryptedApiKey: r.encrypted_api_key ? String(r.encrypted_api_key) : undefined,
    };
  }

  saveCustomTool(tool: StoredCustomTool): void {
    this.db
      .prepare(
        `INSERT INTO custom_tools (
           id, name, description, tier, version, digest, source_code,
           input_schema_json, output_schema_json, sample_input_json,
           permissions_json, enabled, evidence_count, versions_json,
           created_at, updated_at
         )
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           name = excluded.name,
           description = excluded.description,
           tier = excluded.tier,
           version = excluded.version,
           digest = excluded.digest,
           source_code = excluded.source_code,
           input_schema_json = excluded.input_schema_json,
           output_schema_json = excluded.output_schema_json,
           sample_input_json = excluded.sample_input_json,
           permissions_json = excluded.permissions_json,
           enabled = excluded.enabled,
           evidence_count = excluded.evidence_count,
           versions_json = excluded.versions_json,
           updated_at = excluded.updated_at`,
      )
      .run(
        tool.id,
        tool.name,
        tool.description,
        tool.tier,
        tool.version,
        tool.digest,
        tool.sourceCode,
        JSON.stringify(tool.inputSchema),
        JSON.stringify(tool.outputSchema),
        JSON.stringify(tool.sampleInput),
        JSON.stringify(tool.permissions),
        tool.enabled ? 1 : 0,
        tool.evidenceCount,
        JSON.stringify(tool.versions),
        tool.createdAt,
        tool.updatedAt,
      );
  }

  getCustomTool(idOrName: string): StoredCustomTool | undefined {
    const row = this.db
      .prepare('SELECT * FROM custom_tools WHERE id = ? OR name = ?')
      .get(idOrName, idOrName) as Record<string, unknown> | undefined;
    return row ? this.mapCustomTool(row) : undefined;
  }

  listCustomTools(): StoredCustomTool[] {
    const rows = this.db
      .prepare('SELECT * FROM custom_tools ORDER BY updated_at DESC')
      .all() as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapCustomTool(r));
  }

  deleteCustomTool(id: string): void {
    this.db.prepare('DELETE FROM custom_tools WHERE id = ?').run(id);
  }

  saveScheduledJob(job: ScheduledJob): void {
    this.db
      .prepare(
        `INSERT INTO scheduled_jobs (
           id, name, cron_expression, prompt, session_id, workspace_dir,
           provider_id, model, enabled, last_run_at, last_status, last_output,
           run_count, created_at, updated_at
         )
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           name = excluded.name,
           cron_expression = excluded.cron_expression,
           prompt = excluded.prompt,
           session_id = excluded.session_id,
           workspace_dir = excluded.workspace_dir,
           provider_id = excluded.provider_id,
           model = excluded.model,
           enabled = excluded.enabled,
           last_run_at = excluded.last_run_at,
           last_status = excluded.last_status,
           last_output = excluded.last_output,
           run_count = excluded.run_count,
           updated_at = excluded.updated_at`,
      )
      .run(
        job.id,
        job.name,
        job.cronExpression,
        job.prompt,
        job.sessionId ?? null,
        job.workspaceDir ?? null,
        job.providerId ?? null,
        job.model ?? null,
        job.enabled ? 1 : 0,
        job.lastRunAt ?? null,
        job.lastStatus,
        job.lastOutput ?? null,
        job.runCount,
        job.createdAt,
        job.updatedAt,
      );
  }

  getScheduledJob(id: string): ScheduledJob | undefined {
    const row = this.db.prepare('SELECT * FROM scheduled_jobs WHERE id = ?').get(id) as
      | Record<string, unknown>
      | undefined;
    return row ? this.mapScheduledJob(row) : undefined;
  }

  listScheduledJobs(): ScheduledJob[] {
    const rows = this.db
      .prepare('SELECT * FROM scheduled_jobs ORDER BY updated_at DESC')
      .all() as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapScheduledJob(r));
  }

  deleteScheduledJob(id: string): void {
    this.db.prepare('DELETE FROM scheduled_jobs WHERE id = ?').run(id);
  }

  createEventJournal(): import('@harness/kernel').EventJournal {
    const db = this.db;
    const last = db.prepare('SELECT id FROM events WHERE task_id=? ORDER BY seq DESC, rowid DESC LIMIT 1');
    const seq = db.prepare('SELECT MAX(seq) AS n FROM events');
    const byId = db.prepare('SELECT * FROM events WHERE id=?');
    return {
      transaction<T>(write: () => T): T {
        db.exec('BEGIN IMMEDIATE');
        try {
          const result = write();
          db.exec('COMMIT');
          return result;
        } catch (err) {
          db.exec('ROLLBACK');
          throw err;
        }
      },
      lastId: (taskId) => (last.get(taskId)?.id as string | undefined) ?? null,
      lastSeq: () => Number(seq.get()?.n ?? 0),
      get: (id) => {
        const row = byId.get(id);
        return row && this.eventFromRow(row);
      },
      read: (taskId, afterSeq = 0) => {
        const rows = taskId === undefined
          ? db.prepare('SELECT * FROM events ORDER BY rowid').all()
          : db.prepare('SELECT * FROM events WHERE task_id=? AND seq>? ORDER BY seq,rowid').all(taskId, afterSeq);
        return rows.map(row => this.eventFromRow(row));
      },
      put: (event) => this.saveEvent(event),
    };
  }

  saveEvent(evt: EventEnvelope): void {
    this.db
      .prepare(
        `INSERT INTO events (
           id, task_id, parent_event_id, node_id, seq, timestamp,
           origin_runtime_id, kind, payload_json, prefix_hash, digest
         )
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        evt.id,
        evt.taskId,
        evt.parentEventId ?? null,
        evt.nodeId ?? null,
        evt.seq,
        evt.timestamp,
        evt.originRuntimeId,
        evt.kind,
        JSON.stringify(evt.payload),
        evt.prefixHash,
        evt.digest,
      );
  }

  /** Forward-only event pages. IDs are stable across restarts and imported sequence collisions. */
  replayEvents(afterId: string, taskId?: string, kind?: string, limit = 100) {
    const cursor = afterId === 'start' ? 0
      : this.db.prepare('SELECT rowid AS pos FROM events WHERE id=?').get(afterId)?.pos;
    if (cursor === undefined) return undefined;
    const clauses = ['rowid > ?'];
    const args: (number | string)[] = [Number(cursor)];
    if (taskId) { clauses.push('task_id=?'); args.push(taskId); }
    if (kind) { clauses.push('kind=?'); args.push(kind); }
    args.push(limit + 1);
    const rows = this.db.prepare(
      'SELECT * FROM events WHERE ' + clauses.join(' AND ') + ' ORDER BY rowid LIMIT ?',
    ).all(...args);
    const events = rows.slice(0, limit).map(row => this.eventFromRow(row));
    return { events, nextCursor: events.at(-1)?.id ?? afterId, hasMore: rows.length > limit };
  }

  listEvents(filters?: { taskId?: string; kind?: string; limit?: number }): EventEnvelope[] {
    const limit = Math.min(Math.max(Number(filters?.limit ?? 200), 1), 1000);
    const clauses: string[] = [];
    const args: Array<string | number> = [];
    if (filters?.taskId) {
      clauses.push('task_id = ?');
      args.push(filters.taskId);
    }
    if (filters?.kind) {
      clauses.push('kind = ?');
      args.push(filters.kind);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    args.push(limit);
    const rows = this.db
      .prepare(`SELECT * FROM events ${where} ORDER BY rowid DESC LIMIT ?`)
      .all(...args) as Array<Record<string, unknown>>;
    return rows.reverse().map(row => this.eventFromRow(row));
  }

  private eventFromRow(r: Record<string, unknown>): EventEnvelope {
    return {
      id: String(r.id),
      taskId: String(r.task_id),
      parentEventId: r.parent_event_id ? String(r.parent_event_id) : null,
      nodeId: r.node_id ? String(r.node_id) : undefined,
      seq: Number(r.seq),
      timestamp: String(r.timestamp),
      originRuntimeId: String(r.origin_runtime_id),
      kind: String(r.kind) as EventKind,
      payload: JSON.parse(String(r.payload_json || '{}')) as Record<string, unknown>,
      prefixHash: String(r.prefix_hash),
      digest: String(r.digest),
    };
  }

  verifyEventChain(): { totalEvents: number; valid: boolean; brokenEventId?: string } {
    const rows = this.db.prepare('SELECT * FROM events ORDER BY rowid ASC').all() as Array<
      Record<string, unknown>
    >;
    const prefixById = new Map<string, string>();
    for (const r of rows) {
      const payload = JSON.parse(String(r.payload_json || '{}')) as Record<string, unknown>;
      const parentEventId = r.parent_event_id ? String(r.parent_event_id) : null;
      const nodeId = r.node_id ? String(r.node_id) : undefined;
      const kind = String(r.kind) as EventKind;
      const prefixHash = String(r.prefix_hash);
      const baseRecord = {
        id: String(r.id),
        taskId: String(r.task_id),
        parentEventId,
        nodeId,
        seq: Number(r.seq),
        timestamp: String(r.timestamp),
        originRuntimeId: String(r.origin_runtime_id),
        kind,
        payload,
        prefixHash,
      };
      // 1. Verify standalone content-addressed digest
      if (computeDigest(baseRecord) !== String(r.digest)) {
        return { totalEvents: rows.length, valid: false, brokenEventId: baseRecord.id };
      }
      // 2. Verify cryptographic parent -> prefixHash chain continuity (detects deleted/reordered events)
      let expectedParentPrefix: string | null = null;
      if (parentEventId) {
        if (!prefixById.has(parentEventId)) {
          return { totalEvents: rows.length, valid: false, brokenEventId: baseRecord.id };
        }
        expectedParentPrefix = prefixById.get(parentEventId)!;
      }
      const recomputedPrefix = computePrefixHash(expectedParentPrefix, {
        kind,
        nodeId,
        payload,
      });
      if (recomputedPrefix !== prefixHash) {
        return { totalEvents: rows.length, valid: false, brokenEventId: baseRecord.id };
      }
      prefixById.set(baseRecord.id, prefixHash);
    }
    return { totalEvents: rows.length, valid: true };
  }

  getUsageStats(): {
    totalSessions: number;
    totalMessages: number;
    totalPromptTokens: number;
    totalCompletionTokens: number;
    totalCachedPromptTokens: number;
    totalTokens: number;
    cacheHitRate: number;
    totalEvents: number;
  } {
    const sessCount = (this.db.prepare('SELECT COUNT(*) AS c FROM sessions').get() as { c: number }).c;
    const evtCount = (this.db.prepare('SELECT COUNT(*) AS c FROM events').get() as { c: number }).c;
    const rows = this.db.prepare('SELECT usage_json FROM messages').all() as Array<{ usage_json: string | null }>;
    let prompt = 0;
    let completion = 0;
    let cached = 0;
    let total = 0;
    for (const r of rows) {
      if (!r.usage_json) continue;
      try {
        const u = JSON.parse(r.usage_json) as ModelUsage;
        prompt += Number(u.promptTokens ?? 0);
        completion += Number(u.completionTokens ?? 0);
        cached += Number(u.cachedPromptTokens ?? 0);
        total += Number(u.totalTokens ?? 0);
      } catch {
        // ignore
      }
    }
    return {
      totalSessions: sessCount,
      totalMessages: rows.length,
      totalPromptTokens: prompt,
      totalCompletionTokens: completion,
      totalCachedPromptTokens: cached,
      totalTokens: total,
      cacheHitRate: prompt > 0 ? Number((cached / prompt).toFixed(4)) : 0,
      totalEvents: evtCount,
    };
  }

  private mapScheduledJob(r: Record<string, unknown>): ScheduledJob {
    return {
      id: String(r.id),
      name: String(r.name),
      cronExpression: String(r.cron_expression),
      prompt: String(r.prompt),
      sessionId: r.session_id ? String(r.session_id) : undefined,
      workspaceDir: r.workspace_dir ? String(r.workspace_dir) : undefined,
      providerId: r.provider_id ? String(r.provider_id) : undefined,
      model: r.model ? String(r.model) : undefined,
      enabled: Number(r.enabled) === 1,
      lastRunAt: r.last_run_at ? String(r.last_run_at) : undefined,
      lastStatus: String(r.last_status || 'idle') as ScheduledJob['lastStatus'],
      lastOutput: r.last_output ? String(r.last_output) : undefined,
      runCount: Number(r.run_count ?? 0),
      createdAt: String(r.created_at),
      updatedAt: String(r.updated_at),
    };
  }

  private mapCustomTool(r: Record<string, unknown>): StoredCustomTool {
    return {
      id: String(r.id),
      name: String(r.name),
      description: String(r.description),
      tier: String(r.tier) as StoredCustomTool['tier'],
      version: String(r.version),
      digest: String(r.digest),
      sourceCode: String(r.source_code),
      inputSchema: JSON.parse(String(r.input_schema_json || '{"type":"object"}')) as JsonSchema,
      outputSchema: JSON.parse(String(r.output_schema_json || '{"type":"object"}')) as JsonSchema,
      sampleInput: JSON.parse(String(r.sample_input_json || '{}')) as Record<string, unknown>,
      permissions: JSON.parse(String(r.permissions_json)) as PermissionManifest,
      enabled: Number(r.enabled) === 1,
      evidenceCount: Number(r.evidence_count ?? 0),
      versions: JSON.parse(String(r.versions_json || '[]')) as ToolVersionSnapshot[],
      createdAt: String(r.created_at),
      updatedAt: String(r.updated_at),
    };
  }

  getSetting<T>(key: string, fallback: T): T {
    const row = this.db.prepare('SELECT value_json FROM app_settings WHERE key = ?').get(key) as
      | { value_json: string }
      | undefined;
    if (!row) return fallback;
    try {
      return JSON.parse(row.value_json) as T;
    } catch {
      return fallback;
    }
  }

  setSetting(key: string, value: unknown): void {
    this.db
      .prepare(
        `INSERT INTO app_settings (key, value_json, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET
           value_json = excluded.value_json,
           updated_at = excluded.updated_at`,
      )
      .run(key, JSON.stringify(value), new Date().toISOString());
  }

  resetRunningSessionsOnBoot(currentRuntimeId = 'default'): number {
    const summary = this.runtime.recoverOrphanedRunsOnBoot(currentRuntimeId);
    return summary.interruptedSessionIds.length;
  }

  close(): void {
    this.db.close();
  }
}
