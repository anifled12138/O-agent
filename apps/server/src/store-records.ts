import type { DatabaseSync } from 'node:sqlite';
import type { CapabilityTier, JsonSchema, PermissionManifest } from '@harness/protocol';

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

export class RecordsStore {
  constructor(private readonly db: DatabaseSync) {}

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
}
