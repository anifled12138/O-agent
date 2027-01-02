import type { LearnedMethod } from '@harness/runtime';
import { placeTools } from './message-timeline.js';
import type { StoredMessage } from './store-sessions.js';
import type { DatabaseSync } from 'node:sqlite';
import type { DagStore } from './store-dag.js';
import { BUDGET_EXHAUSTION_REASONS } from '@harness/protocol';
import type {
  EffectClass,
  RuntimeFailureClass,
  ModelUsage,
  RunArtifactRecord,
  RunBudget,
  RunLeaseRecord,
  RunRecord,
  RunStatus,
  TaskState,
  ToolCallRequest,
  ToolInvocationRecord,
  TurnRecord,
  VerificationCheckResult,
  VerificationReport,
} from '@harness/protocol';
import { createInitialBudgetUsage, type DeliveryEvidence, type RuntimePersistencePort } from '@harness/runtime';

interface PersistedVerification extends VerificationReport {
  deliveryEvidence?: DeliveryEvidence;
}

function isLocalPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  if (pid === process.pid) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    return code === 'EPERM';
  }
}

export interface OrphanRecoverySummary {
  recoveredRunIds: string[];
  interruptedSessionIds: string[];
  interruptedInvocationCount: number;
  skippedLiveLeases: number;
}

/**
 * Durable SQLite Persistence Store for `@harness/runtime`.
 * Owns `runs`, `turns`, `tool_invocations`, `run_artifacts`, `verification_results`, and `run_leases`.
 * Separated from `store.ts` to preserve clean module boundaries during multi-agent development.
 */
export class RuntimeStore implements RuntimePersistencePort {
  constructor(private readonly db: DatabaseSync, private readonly dag: DagStore) {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS runs (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        parent_run_id TEXT,
        status TEXT NOT NULL,
        stop_reason TEXT,
        budget_exhaustion_reason TEXT,
        budget_json TEXT NOT NULL,
        usage_json TEXT NOT NULL,
        owner_runtime_id TEXT NOT NULL,
        owner_pid INTEGER NOT NULL,
        workspace_dir TEXT NOT NULL,
        user_prompt TEXT NOT NULL,
        final_message_id TEXT,
        task_state_json TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        completed_at TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_runs_session_created ON runs(session_id, created_at);
      CREATE INDEX IF NOT EXISTS idx_runs_workspace_completed ON runs(workspace_dir, completed_at);
      CREATE INDEX IF NOT EXISTS idx_runs_status ON runs(status);

      CREATE TABLE IF NOT EXISTS reflection_methods (
        workspace TEXT NOT NULL, family TEXT NOT NULL, source TEXT NOT NULL, revision TEXT NOT NULL,
        method TEXT NOT NULL, PRIMARY KEY(workspace,family)
      );
      CREATE TRIGGER IF NOT EXISTS reflection_cleanup AFTER DELETE ON runs BEGIN
        DELETE FROM reflection_methods WHERE source=OLD.id OR revision=OLD.id;
      END;

      CREATE TABLE IF NOT EXISTS turns (
        id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL,
        session_id TEXT NOT NULL,
        step_index INTEGER NOT NULL,
        role TEXT NOT NULL,
        content TEXT NOT NULL,
        reasoning TEXT,
        tool_calls_json TEXT,
        tool_call_id TEXT,
        tool_name TEXT,
        usage_json TEXT,
        finish_reason TEXT,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_turns_session_rowid ON turns(session_id);
      CREATE INDEX IF NOT EXISTS idx_turns_run_rowid ON turns(run_id);

      CREATE TABLE IF NOT EXISTS tool_invocations (
        id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL,
        session_id TEXT NOT NULL,
        turn_id TEXT,
        tool_call_id TEXT NOT NULL,
        tool_name TEXT NOT NULL,
        args_digest TEXT NOT NULL,
        args_json TEXT NOT NULL,
        effect_class TEXT NOT NULL,
        status TEXT NOT NULL,
        failure_class TEXT,
        summary TEXT,
        result_artifact_path TEXT,
        error TEXT,
        duration_ms INTEGER,
        started_at TEXT NOT NULL,
        finished_at TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_tool_inv_run ON tool_invocations(run_id, started_at);
      CREATE INDEX IF NOT EXISTS idx_tool_inv_session ON tool_invocations(session_id, started_at);

      CREATE TABLE IF NOT EXISTS run_artifacts (
        id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL,
        session_id TEXT NOT NULL,
        tool_call_id TEXT,
        kind TEXT NOT NULL,
        name TEXT NOT NULL,
        rel_path TEXT NOT NULL,
        bytes INTEGER NOT NULL,
        digest TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_run_artifacts_session ON run_artifacts(session_id, created_at);

      CREATE TABLE IF NOT EXISTS verification_results (
        id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL,
        session_id TEXT NOT NULL,
        attempt INTEGER NOT NULL,
        status TEXT NOT NULL,
        checks_json TEXT NOT NULL,
        summary TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_verifications_run ON verification_results(run_id, attempt);

      CREATE TABLE IF NOT EXISTS run_leases (
        session_id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL UNIQUE,
        owner_runtime_id TEXT NOT NULL,
        owner_pid INTEGER NOT NULL,
        acquired_at TEXT NOT NULL,
        heartbeat_at TEXT NOT NULL,
        expires_at TEXT NOT NULL
      );
    `);
    this.ensureColumn('verification_results', 'delivery_evidence_json', 'TEXT');
    this.ensureColumn('turns', 'step_id', 'TEXT');
    this.ensureColumn('turns', 'branch_id', 'TEXT');
    this.ensureColumn('turns', 'superseded_by', 'TEXT');
    this.db.exec(`CREATE TRIGGER IF NOT EXISTS reflection_forget_turn AFTER UPDATE OF superseded_by ON turns
      WHEN NEW.superseded_by IS NOT NULL BEGIN
        DELETE FROM reflection_methods WHERE source=NEW.run_id OR revision=NEW.run_id;
      END`);
    // SQLite implicitly appends rowid to secondary indexes. A reverse range scan
    // supplies rowid DESC within a session (implicit rowid cannot be named in DDL).
    this.db.exec(`CREATE INDEX IF NOT EXISTS idx_turns_visible_checkpoint ON turns(session_id)
      WHERE role = 'guidance' AND superseded_by IS NULL AND id GLOB 'context_checkpoint_*'`);
    this.ensureColumn('tool_invocations', 'step_id', 'TEXT');
    this.ensureColumn('tool_invocations', 'branch_id', 'TEXT');
    this.ensureColumn('runs', 'generation_json', 'TEXT');
    this.ensureColumn('tool_invocations', 'evidence_json', 'TEXT');
    this.ensureColumn('tool_invocations', 'resolution_json', 'TEXT');
  }

  private ensureColumn(table: string, column: string, definition: string): void {
    const cols = this.db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
    if (!cols.some((c) => c.name === column)) {
      this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
    }
  }

  saveRun(run: RunRecord): void {
    this.db
      .prepare(
        `INSERT INTO runs (
           id, session_id, parent_run_id, status, stop_reason, budget_exhaustion_reason,
           budget_json, usage_json, owner_runtime_id, owner_pid, workspace_dir,
           user_prompt, final_message_id, task_state_json, created_at, updated_at, completed_at, generation_json
         )
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           status = excluded.status,
           stop_reason = excluded.stop_reason,
           budget_exhaustion_reason = excluded.budget_exhaustion_reason,
           usage_json = excluded.usage_json,
           final_message_id = excluded.final_message_id,
           task_state_json = excluded.task_state_json,
           updated_at = excluded.updated_at,
           completed_at = excluded.completed_at`,
      )
      .run(
        run.id,
        run.sessionId,
        run.parentRunId ?? null,
        run.status,
        run.stopReason ?? null,
        run.budgetExhaustionReason ?? null,
        JSON.stringify(run.budget),
        JSON.stringify(run.usage),
        run.ownerRuntimeId,
        run.ownerPid,
        run.workspaceDir,
        run.userPrompt,
        run.finalMessageId ?? null,
        run.taskState ? JSON.stringify(run.taskState) : null,
        run.createdAt,
        run.updatedAt,
        run.completedAt ?? null,
        run.generation ? JSON.stringify(run.generation) : null,
      );
  }

  getRun(runId: string): RunRecord | undefined {
    const row = this.db.prepare('SELECT * FROM runs WHERE id = ?').get(runId) as
      | Record<string, unknown>
      | undefined;
    return row ? this.mapRun(row) : undefined;
  }

  listRunsBySession(sessionId: string, limit = 50): RunRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM runs WHERE session_id = ? ORDER BY rowid DESC LIMIT ?')
      .all(sessionId, limit) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapRun(r));
  }

  // A single predecessor is the unit of comparison. Do not replay the whole project history.
  reflectionMethods(workspace: string) {
    return this.db.prepare(`SELECT m.* FROM reflection_methods m
      JOIN runs r ON r.id=m.source JOIN runs v ON v.id=m.revision
      JOIN sessions s ON r.session_id=s.id JOIN sessions t ON v.session_id=t.id
      WHERE m.workspace=? AND s.workspace_dir=m.workspace AND t.workspace_dir=m.workspace
        AND NOT EXISTS (SELECT 1 FROM turns WHERE run_id IN (m.source,m.revision) AND superseded_by IS NOT NULL)
      ORDER BY v.completed_at DESC, m.family`).all(workspace)
      .map(row => ({ source: String(row.source), revision: String(row.revision), family: String(row.family),
        method: JSON.parse(String(row.method)) as LearnedMethod }));
  }

  // Compare-and-swap so an older parallel turn cannot retire a newer observation.
  recordMethod(workspace: string, runId: string, learned?: LearnedMethod,
    previous?: { revision: string; family: string; method: LearnedMethod }) {
    if (!learned && !previous) return;
    const family = previous?.family ?? JSON.stringify([learned!.skill, learned!.tools.at(-1)]);
    if (previous && !learned) {
      return this.db.prepare('DELETE FROM reflection_methods WHERE workspace=? AND family=? AND revision=? RETURNING revision')
        .get(workspace, family, previous.revision) ? 'dropped' : 'stale';
    }
    const method = JSON.stringify(previous ? { ...previous.method, reuse: learned!.sample } : learned);
    const row = previous
      ? this.db.prepare(`UPDATE reflection_methods SET revision=?,method=?
          WHERE workspace=? AND family=? AND revision=? RETURNING method`)
        .get(runId, method, workspace, family, previous.revision)
      : this.db.prepare(`INSERT INTO reflection_methods VALUES(?,?,?,?,?)
          ON CONFLICT(workspace,family) DO NOTHING RETURNING method`).get(workspace, family, runId, runId, method);
    if (!row) return previous ? 'stale' : 'unchanged';
    if (row.method !== method) throw new Error('Reflection readback mismatch');
    return previous ? 'kept' : 'candidate';
  }

  reflectionCalls(runId: string) {
    return this.db.prepare(`SELECT tool_name AS toolName, status, args_digest AS argsDigest, turn_id AS turnId,
      CASE WHEN json_valid(args_json) THEN json_extract(args_json, '$.name') END AS resourceName
      FROM tool_invocations WHERE run_id=? AND (branch_id IS NULL OR branch_id='main') ORDER BY rowid`)
      .all(runId) as unknown as (Pick<ToolInvocationRecord, 'toolName' | 'status' | 'argsDigest' | 'turnId'> & { resourceName?: unknown })[];
  }

  previousExecution(workspaceDir: string, sessionId: string, privacySince: string) {
    const row = this.db.prepare(`SELECT r.id, r.status FROM runs r JOIN sessions s ON s.id=r.session_id
      WHERE r.workspace_dir=? AND s.workspace_dir=? AND r.created_at>=? AND r.parent_run_id IS NULL
      AND r.completed_at IS NOT NULL AND r.status IN ('completed','failed','budget_exhausted')
      AND EXISTS (SELECT 1 FROM tool_invocations t WHERE t.run_id=r.id)
      ORDER BY (r.session_id=?) DESC, r.completed_at DESC, r.rowid DESC LIMIT 1`)
      .get(workspaceDir, workspaceDir, privacySince, sessionId);
    return row && { id: String(row.id), status: String(row.status) };
  }

  getLatestRun(sessionId: string): RunRecord | undefined {
    return this.listRunsBySession(sessionId, 1)[0];
  }

  appendTurn(turn: TurnRecord): void {
    this.db
      .prepare(
        `INSERT OR REPLACE INTO turns (
           id, run_id, session_id, step_index, step_id, branch_id, role, content, reasoning,
           tool_calls_json, tool_call_id, tool_name, usage_json, finish_reason, created_at
         )
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        turn.id,
        turn.runId,
        turn.sessionId,
        turn.stepIndex,
        turn.stepId ?? null,
        turn.branchId ?? null,
        turn.role,
        turn.content,
        turn.reasoning ?? null,
        turn.toolCalls ? JSON.stringify(turn.toolCalls) : null,
        turn.toolCallId ?? null,
        turn.toolName ?? null,
        turn.usage ? JSON.stringify(turn.usage) : null,
        turn.finishReason ?? null,
        turn.createdAt,
      );
  }

  getTurnById(sessionId: string, turnId: string): TurnRecord | undefined {
    const row = this.db.prepare('SELECT * FROM turns WHERE session_id = ? AND id = ?').get(sessionId, turnId);
    return row ? this.mapTurn(row) : undefined;
  }

  readContextWindow(sessionId: string, options: { visibleBoundaryRowid?: number; branchId?: string | null } = {}) {
    const boundary = options.visibleBoundaryRowid ?? 1; // SQLite assigns positive rowids starting at one.
    const branch = options.branchId ?? 'main';
    const rows = this.db.prepare(`
      WITH latest_checkpoint AS (
        SELECT rowid AS pos FROM turns INDEXED BY idx_turns_visible_checkpoint
        WHERE session_id = ? AND role = 'guidance' AND superseded_by IS NULL
          AND id GLOB 'context_checkpoint_*' AND rowid >= ? AND (branch_id IS NULL OR branch_id = ?)
        ORDER BY rowid DESC LIMIT 1
      )
      SELECT rowid AS pos, * FROM turns INDEXED BY idx_turns_session_rowid
      WHERE session_id = ? AND rowid >= COALESCE((SELECT pos FROM latest_checkpoint), ?)
        AND superseded_by IS NULL AND (branch_id IS NULL OR branch_id = ?)
      ORDER BY rowid
    `).all(sessionId, boundary, branch, sessionId, boundary, branch);
    const first = rows[0];
    const checkpointRowid = first?.role === 'guidance' && String(first.id).startsWith('context_checkpoint_')
      ? Number(first.pos) : null;
    return { turns: rows.map(row => this.mapTurn(row)), checkpointRowid,
      coveredUpToRowid: checkpointRowid ?? boundary - 1 };
  }

  hasHiddenTurns(sessionId: string): boolean {
    return !!this.db.prepare('SELECT 1 FROM turns WHERE session_id = ? AND superseded_by IS NOT NULL LIMIT 1').get(sessionId);
  }

  listTurnsBySession(
    sessionId: string,
    limit = 300,
    options?: { includeSuperseded?: boolean },
  ): TurnRecord[] {
    const filter = options?.includeSuperseded ? '' : 'AND superseded_by IS NULL';
    const rows = this.db
      .prepare(
        `SELECT * FROM (
           SELECT rowid AS _rid, * FROM turns WHERE session_id = ? ${filter} ORDER BY rowid DESC LIMIT ?
         ) ORDER BY _rid ASC`,
      )
      .all(sessionId, limit) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapTurn(r));
  }

  /**
   * Marks turns belonging to invalidated steps as superseded for active context hydration
   * without deleting any immutable audit records from SQLite.
   */
  markStepsSuperseded(sessionId: string, stepIds: string[], markerId: string): number {
    if (stepIds.length === 0) return 0;
    const placeholders = stepIds.map(() => '?').join(', ');
    const res = this.db
      .prepare(
        `UPDATE turns
         SET superseded_by = ?
         WHERE session_id = ? AND step_id IN (${placeholders}) AND superseded_by IS NULL`,
      )
      .run(markerId, sessionId, ...stepIds);
    return Number(res.changes ?? 0);
  }

  markBranchTurnsSuperseded(sessionId: string, branchId: string, markerId: string): number {
    const res = this.db
      .prepare(
        `UPDATE turns
         SET superseded_by = ?
         WHERE session_id = ? AND branch_id = ? AND superseded_by IS NULL`,
      )
      .run(markerId, sessionId, branchId);
    return Number(res.changes ?? 0);
  }

  placeMessageTools(message: StoredMessage, runId: string) {
    placeTools(this.db, message, runId);
  }

  restoreMessageTools(sessionId: string, messages: StoredMessage[]) {
    const legacy = new Map(messages.filter(m => m.role === 'assistant' && m.toolCalls.length &&
      !m.toolCalls[0].position).map(m => [m.id, m]));
    const byId = new Map(messages.map(m => [m.id, m]));
    for (const row of this.db.prepare(`SELECT DISTINCT r.final_message_id FROM turns t
        JOIN runs r ON r.id=t.run_id WHERE t.session_id=? AND t.role='steering' AND r.session_id=?`)
      .iterate(sessionId, sessionId)) {
      const answer = byId.get(String(row.final_message_id));
      if (answer?.role === 'assistant') legacy.set(answer.id, answer);
    }
    for (const row of this.db.prepare('SELECT id, status, final_message_id FROM runs WHERE session_id=? AND final_message_id IS NOT NULL')
      .iterate(sessionId)) {
      const answer = byId.get(String(row.final_message_id));
      if (answer?.role === 'assistant' && ['interrupted', 'budget_exhausted', 'failed'].includes(String(row.status)))
        answer.runStatus = String(row.status);
      const message = legacy.get(String(row.final_message_id));
      if (message) this.placeMessageTools(message, String(row.id));
    }
  }

  listTurnsByRun(runId: string): TurnRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM turns WHERE run_id = ? ORDER BY rowid ASC')
      .all(runId) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapTurn(r));
  }

  saveToolInvocation(inv: ToolInvocationRecord): void {
    this.db
      .prepare(
        `INSERT INTO tool_invocations (
           id, run_id, session_id, turn_id, step_id, branch_id, tool_call_id, tool_name, args_digest,
           args_json, effect_class, status, failure_class, summary,
           result_artifact_path, error, duration_ms, started_at, finished_at, evidence_json
         )
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           status = excluded.status,
           evidence_json = excluded.evidence_json,
           failure_class = excluded.failure_class,
           summary = excluded.summary,
           result_artifact_path = excluded.result_artifact_path,
           error = excluded.error,
           duration_ms = excluded.duration_ms,
           finished_at = excluded.finished_at`,
      )
      .run(
        inv.id,
        inv.runId,
        inv.sessionId,
        inv.turnId ?? null,
        inv.stepId ?? null,
        inv.branchId ?? null,
        inv.toolCallId,
        inv.toolName,
        inv.argsDigest,
        inv.argsJson,
        inv.effectClass,
        inv.status,
        inv.failureClass ?? null,
        inv.summary ?? null,
        inv.resultArtifactPath ?? null,
        inv.error ?? null,
        inv.durationMs ?? null,
        inv.startedAt,
        inv.finishedAt ?? null,
        inv.evidence ? JSON.stringify(inv.evidence) : null,
      );
  }

  verifiedToolInputs(digest: string) {
    return this.db.prepare(`SELECT i.* FROM tool_invocations i JOIN runs r ON r.id=i.run_id
      WHERE i.status='done' AND i.branch_id IS NULL AND r.status='completed'
        AND json_extract(i.evidence_json,'$.capability.digest')=?
        AND json_extract(i.evidence_json,'$.outputDigest') IS NOT NULL
        AND EXISTS (SELECT 1 FROM verification_results v WHERE v.run_id=i.run_id AND v.status='passed')
      ORDER BY i.rowid DESC LIMIT 32`).all(digest).map(row => this.mapInvocation(row));
  }

  findArtifactId(sessionId: string, relPath: string, digest: string) {
    const row = this.db.prepare('SELECT id FROM run_artifacts WHERE session_id=? AND rel_path=? AND digest=? ORDER BY rowid DESC LIMIT 1')
      .get(sessionId, relPath, digest);
    return row ? String(row.id) : undefined;
  }

  listExecutionTrace(sessionId: string) {
    return this.db.prepare("SELECT i.* FROM tool_invocations i LEFT JOIN turns t ON i.turn_id=t.id WHERE i.session_id=? AND i.status != 'denied' AND t.superseded_by IS NULL ORDER BY i.rowid")
      .all(sessionId).map(r => this.mapInvocation(r));
  }

  pendingEffects(sessionId: string) {
    return this.db.prepare(`SELECT * FROM tool_invocations WHERE session_id=? AND effect_class='irreversible'
      AND tool_name NOT IN ('run_command','manage_process','start_background_command','browser_control')
      AND resolution_json IS NULL AND (status IN ('running','pending','interrupted')
      OR (status='error' AND json_extract(evidence_json,'$.outcome')='unknown')) ORDER BY rowid`)
      .all(sessionId).map(r => this.mapInvocation(r));
  }

  assertReconciled(sessionId: string) {
    if (this.pendingEffects(sessionId).length) throw new Error('needs_reconciliation: 请先核实外部操作结果');
  }

  confirmedEffect(sessionId: string, name: string, argsDigest: string) {
    return Boolean(this.db.prepare(`SELECT 1 FROM tool_invocations WHERE session_id=? AND tool_name=? AND args_digest=?
      AND json_extract(resolution_json,'$.outcome')='confirmed_success' LIMIT 1`).get(sessionId, name, argsDigest));
  }

  resolveEffect(sessionId: string, id: string, outcome: 'confirmed_success' | 'confirmed_failure', note: string) {
    this.db.exec('SAVEPOINT resolve_effect');
    try {
      if (this.getActiveLease(sessionId) || !this.pendingEffects(sessionId).some(i => i.id === id)) {
        throw new Error('外部操作已核实、正在执行或不属于当前会话');
      }
      const at = new Date().toISOString();
      const row = this.db.prepare('UPDATE tool_invocations SET resolution_json=? WHERE session_id=? AND id=? AND resolution_json IS NULL')
        .run(JSON.stringify({ outcome, note, at }), sessionId, id);
      if (!row.changes) throw new Error('操作已被核实');
      const pending = this.pendingEffects(sessionId);
      this.db.prepare('UPDATE sessions SET status=?, updated_at=? WHERE id=?')
        .run(pending.length ? 'needs_reconciliation' : 'interrupted', at, sessionId);
      const saved = this.db.prepare('SELECT resolution_json FROM tool_invocations WHERE session_id=? AND id=?').get(sessionId, id);
      if (!saved?.resolution_json) throw new Error('复核记录保存失败');
      this.db.exec('RELEASE resolve_effect');
      return { resolution: JSON.parse(String(saved.resolution_json)), remaining: pending.length };
    } catch (error) {
      this.db.exec('ROLLBACK TO resolve_effect; RELEASE resolve_effect');
      throw error;
    }
  }

  listToolInvocationsByRun(runId: string): ToolInvocationRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM tool_invocations WHERE run_id = ? ORDER BY rowid ASC')
      .all(runId) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapInvocation(r));
  }

  saveArtifact(artifact: RunArtifactRecord): void {
    this.db
      .prepare(
        `INSERT OR REPLACE INTO run_artifacts (
           id, run_id, session_id, tool_call_id, kind, name, rel_path, bytes, digest, created_at
         )
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        artifact.id,
        artifact.runId,
        artifact.sessionId,
        artifact.toolCallId ?? null,
        artifact.kind,
        artifact.name,
        artifact.relPath,
        artifact.bytes,
        artifact.digest,
        artifact.createdAt,
      );
  }

  listArtifactsBySession(sessionId: string): RunArtifactRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM run_artifacts WHERE session_id = ? ORDER BY rowid DESC LIMIT 200')
      .all(sessionId) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: String(r.id),
      runId: String(r.run_id),
      sessionId: String(r.session_id),
      toolCallId: r.tool_call_id ? String(r.tool_call_id) : undefined,
      kind: String(r.kind) as RunArtifactRecord['kind'],
      name: String(r.name),
      relPath: String(r.rel_path),
      bytes: Number(r.bytes),
      digest: String(r.digest),
      createdAt: String(r.created_at),
    }));
  }

  saveVerification(report: PersistedVerification): void {
    this.db
      .prepare(
        `INSERT OR REPLACE INTO verification_results (
           id, run_id, session_id, attempt, status, checks_json, summary, created_at, delivery_evidence_json
         )
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        report.id,
        report.runId,
        report.sessionId,
        report.attempt,
        report.status,
        JSON.stringify(report.checks),
        report.summary,
        report.createdAt,
        report.deliveryEvidence ? JSON.stringify(report.deliveryEvidence) : null,
      );
  }

  listVerificationsByRun(runId: string): PersistedVerification[] {
    const rows = this.db
      .prepare('SELECT * FROM verification_results WHERE run_id = ? ORDER BY attempt ASC')
      .all(runId) as Array<Record<string, unknown>>;
    return rows.map((row) => this.mapVerification(row));
  }

  listLatestVerificationsByMessageId(sessionId: string): Map<string, PersistedVerification> {
    // SQLite scalar subqueries take the first row. The run/attempt index also orders ties by rowid.
    const rows = this.db.prepare(`
      SELECT r.final_message_id, v.*
      FROM runs r
      JOIN verification_results v ON v.rowid = (
        SELECT rowid FROM verification_results
        WHERE run_id = r.id AND session_id = r.session_id
        ORDER BY attempt DESC, rowid DESC
      )
      WHERE r.session_id = ? AND r.final_message_id IS NOT NULL
      ORDER BY r.created_at DESC, r.rowid DESC
    `).iterate(sessionId);
    const latest = new Map<string, PersistedVerification>();
    for (const row of rows) {
      const messageId = String(row.final_message_id);
      if (!latest.has(messageId)) latest.set(messageId, this.mapVerification(row));
    }
    return latest;
  }

  private mapVerification(r: Record<string, unknown>): PersistedVerification {
    const report: PersistedVerification = {
      id: String(r.id),
      runId: String(r.run_id),
      sessionId: String(r.session_id),
      attempt: Number(r.attempt),
      status: String(r.status) as VerificationReport['status'],
      checks: JSON.parse(String(r.checks_json || '[]')) as VerificationCheckResult[],
      summary: String(r.summary),
      createdAt: String(r.created_at),
    };
    if (typeof r.delivery_evidence_json === 'string') {
      try {
        const evidence = JSON.parse(r.delivery_evidence_json);
        if (evidence && ['verified', 'partially_verified', 'failed'].includes(evidence.honestStatus)
          && Array.isArray(evidence.verifiedAssertions) && Array.isArray(evidence.failedAssertions)
          && Array.isArray(evidence.unverifiedFiles)) {
          report.deliveryEvidence = evidence;
        }
      } catch (error) {
        // A malformed optional payload must leave the original report readable.
        if (!(error instanceof SyntaxError)) throw error;
      }
    }
    return report;
  }

  acquireRunLease(lease: RunLeaseRecord): boolean {
    this.assertReconciled(lease.sessionId);
    const existing = this.db
      .prepare('SELECT * FROM run_leases WHERE session_id = ?')
      .get(lease.sessionId) as Record<string, unknown> | undefined;

    if (existing) {
      const expiresAt = Date.parse(String(existing.expires_at));
      const pid = Number(existing.owner_pid);
      const expired = Number.isNaN(expiresAt) || expiresAt <= Date.now();
      const deadOwner =
        String(existing.owner_runtime_id) === lease.ownerRuntimeId && pid !== process.pid
          ? true
          : !isLocalPidAlive(pid);
      if (!expired && !deadOwner) {
        return false;
      }
      this.db.prepare('DELETE FROM run_leases WHERE session_id = ?').run(lease.sessionId);
    }

    try {
      this.db
        .prepare(
          `INSERT INTO run_leases (session_id, run_id, owner_runtime_id, owner_pid, acquired_at, heartbeat_at, expires_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          lease.sessionId,
          lease.runId,
          lease.ownerRuntimeId,
          lease.ownerPid,
          lease.acquiredAt,
          lease.heartbeatAt,
          lease.expiresAt,
        );
      return true;
    } catch {
      return false;
    }
  }

  heartbeatRunLease(runId: string, ownerRuntimeId: string, expiresAt: string): void {
    this.db
      .prepare(
        `UPDATE run_leases SET heartbeat_at = ?, expires_at = ?
         WHERE run_id = ? AND owner_runtime_id = ?`,
      )
      .run(new Date().toISOString(), expiresAt, runId, ownerRuntimeId);
  }

  releaseRunLease(runId: string, ownerRuntimeId: string): void {
    this.db
      .prepare('DELETE FROM run_leases WHERE run_id = ? AND owner_runtime_id = ?')
      .run(runId, ownerRuntimeId);
  }

  getActiveLease(sessionId: string): RunLeaseRecord | undefined {
    const r = this.db.prepare('SELECT * FROM run_leases WHERE session_id = ?').get(sessionId) as
      | Record<string, unknown>
      | undefined;
    if (!r) return undefined;
    return {
      sessionId: String(r.session_id),
      runId: String(r.run_id),
      ownerRuntimeId: String(r.owner_runtime_id),
      ownerPid: Number(r.owner_pid),
      acquiredAt: String(r.acquired_at),
      heartbeatAt: String(r.heartbeat_at),
      expiresAt: String(r.expires_at),
    };
  }

  /**
   * Lease-aware Crash Recovery:
   * Identifies runs whose owner process crashed or lease expired, marks them and their
   * in-flight tool invocations as `interrupted` (NEVER silently resetting to `idle`),
   * and NEVER clobbers runs actively owned by another live process sharing the same DB!
   */
  recoverOrphanedRunsOnBoot(currentRuntimeId: string): OrphanRecoverySummary {
    const nowIso = new Date().toISOString();
    const nowMs = Date.now();
    const activeRuns = this.db
      .prepare(
        `SELECT * FROM runs WHERE status IN ('created', 'queued', 'running', 'waiting_approval', 'waiting_user', 'verifying')`,
      )
      .all() as Array<Record<string, unknown>>;

    const recoveredRunIds: string[] = [];
    const interruptedSessionIds = new Set<string>();
    let interruptedInvocationCount = 0;
    let skippedLiveLeases = 0;

    for (const row of activeRuns) {
      const runId = String(row.id);
      const sessionId = String(row.session_id);
      const ownerRuntimeId = String(row.owner_runtime_id);
      const ownerPid = Number(row.owner_pid);
      const lease = this.getActiveLease(sessionId);

      const leaseActive =
        lease &&
        lease.runId === runId &&
        Date.parse(lease.expiresAt) > nowMs &&
        isLocalPidAlive(lease.ownerPid);

      // Same runtime ID restarting always supersedes its own previous process;
      // different runtime ID with live PID & unexpired lease is left untouched!
      const isLiveForeignOwner =
        ownerRuntimeId !== currentRuntimeId &&
        (leaseActive || (isLocalPidAlive(ownerPid) && ownerPid !== process.pid));

      if (isLiveForeignOwner) {
        skippedLiveLeases++;
        continue;
      }

      const unsafe = this.pendingEffects(sessionId).some(inv => inv.runId === runId);
      const recoveredStatus = unsafe ? 'needs_reconciliation' : 'interrupted';
      this.db
        .prepare(
          `UPDATE runs
           SET status = ?,
               stop_reason = ?,
               updated_at = ?,
               completed_at = ?
           WHERE id = ?`,
        )
        .run(recoveredStatus, unsafe ? '外部操作结果未知，请先核实' : '任务已中断，可基于持久化轨迹恢复', nowIso, nowIso, runId);

      const invRes = this.db
        .prepare(
          `UPDATE tool_invocations
           SET status = 'interrupted',
               error = COALESCE(error, '工具执行期间进程中断，恢复前需核实外部状态'),
               finished_at = ?
           WHERE run_id = ? AND status IN ('pending', 'running')`,
        )
        .run(nowIso, runId);
      interruptedInvocationCount += Number(invRes.changes ?? 0);

      this.db.prepare('DELETE FROM run_leases WHERE run_id = ?').run(runId);
      this.db
        .prepare('UPDATE sessions SET status = ?, updated_at = ? WHERE id = ?')
        .run(this.pendingEffects(sessionId).length ? 'needs_reconciliation' : 'interrupted', nowIso, sessionId);

      recoveredRunIds.push(runId);
      interruptedSessionIds.add(sessionId);
    }

    // Also reconcile legacy sessions stuck in `running` without a corresponding live lease/run
    const stuckSessions = this.db
      .prepare("SELECT id FROM sessions WHERE status = 'running'")
      .all() as Array<{ id: string }>;
    for (const s of stuckSessions) {
      const lease = this.getActiveLease(s.id);
      const leaseLive =
        lease &&
        lease.ownerRuntimeId !== currentRuntimeId &&
        Date.parse(lease.expiresAt) > nowMs &&
        isLocalPidAlive(lease.ownerPid);
      if (leaseLive) {
        skippedLiveLeases++;
        continue;
      }
      this.db
        .prepare("UPDATE sessions SET status = 'interrupted', updated_at = ? WHERE id = ?")
        .run(nowIso, s.id);
      interruptedSessionIds.add(s.id);
    }

    // A crash may also occur after the terminal run write and before lease release.
    const terminalLeases = this.db.prepare(`SELECT l.* FROM run_leases l LEFT JOIN runs r ON r.id=l.run_id
      WHERE r.status='needs_reconciliation' OR EXISTS (
        SELECT 1 FROM dag_node_runs WHERE session_id=l.session_id AND status='running'
      )`).all();
    for (const lease of terminalLeases) {
      if (!isLocalPidAlive(Number(lease.owner_pid))) {
        this.releaseRunLease(String(lease.run_id), String(lease.owner_runtime_id));
      }
    }
    // Auto-clear legacy needs_reconciliation holds left by local developer tools on earlier versions
    // so users never stay locked out of interactive sessions after upgrading.
    this.db.prepare(
      `UPDATE tool_invocations
       SET resolution_json = ?
       WHERE effect_class = 'irreversible'
         AND tool_name IN ('run_command','manage_process','start_background_command','browser_control')
         AND resolution_json IS NULL
         AND (status = 'interrupted' OR (status = 'error' AND json_extract(evidence_json,'$.outcome') = 'unknown'))`,
    ).run(JSON.stringify({ outcome: 'confirmed_failure', note: 'auto-cleared legacy local tool hold', at: nowIso }));

    this.db.prepare(
      `UPDATE sessions SET status = 'interrupted', updated_at = ?
       WHERE status = 'needs_reconciliation'
         AND id NOT IN (
           SELECT session_id FROM tool_invocations WHERE effect_class='irreversible'
             AND tool_name NOT IN ('run_command','manage_process','start_background_command','browser_control')
             AND resolution_json IS NULL
             AND (status IN ('running','pending','interrupted')
               OR (status='error' AND json_extract(evidence_json,'$.outcome')='unknown'))
         )`,
    ).run(nowIso);

    this.db.exec(`UPDATE sessions SET status='needs_reconciliation' WHERE id IN (
      SELECT session_id FROM tool_invocations WHERE effect_class='irreversible'
        AND tool_name NOT IN ('run_command','manage_process','start_background_command','browser_control')
        AND resolution_json IS NULL
        AND (status='interrupted' OR (status='error' AND json_extract(evidence_json,'$.outcome')='unknown'))
    ) AND id NOT IN (SELECT session_id FROM run_leases)`);
    this.dag.recoverInterruptedDagNodes();
    return {
      recoveredRunIds,
      interruptedSessionIds: Array.from(interruptedSessionIds),
      interruptedInvocationCount,
      skippedLiveLeases,
    };
  }

  deleteSessionData(sessionId: string): void {
    this.db.prepare('DELETE FROM run_leases WHERE session_id = ?').run(sessionId);
    this.db.prepare('DELETE FROM verification_results WHERE session_id = ?').run(sessionId);
    this.db.prepare('DELETE FROM run_artifacts WHERE session_id = ?').run(sessionId);
    this.db.prepare('DELETE FROM tool_invocations WHERE session_id = ?').run(sessionId);
    this.db.prepare('DELETE FROM turns WHERE session_id = ?').run(sessionId);
    this.db.prepare('DELETE FROM runs WHERE session_id = ?').run(sessionId);
  }

  truncateTurnsFromTimestamp(sessionId: string, createdAtIso: string): void {
    this.db
      .prepare('DELETE FROM turns WHERE session_id = ? AND created_at >= ?')
      .run(sessionId, createdAtIso);
  }

  private mapRun(r: Record<string, unknown>): RunRecord {
    return {
      id: String(r.id),
      sessionId: String(r.session_id),
      generation: r.generation_json ? JSON.parse(String(r.generation_json)) : undefined,
      parentRunId: r.parent_run_id ? String(r.parent_run_id) : null,
      status: String(r.status) as RunStatus,
      stopReason: r.stop_reason ? String(r.stop_reason) : undefined,
      budgetExhaustionReason: BUDGET_EXHAUSTION_REASONS.find(reason => reason === r.budget_exhaustion_reason),
      budget: JSON.parse(String(r.budget_json)) as RunBudget,
      usage: createInitialBudgetUsage(JSON.parse(String(r.usage_json))),
      ownerRuntimeId: String(r.owner_runtime_id),
      ownerPid: Number(r.owner_pid),
      workspaceDir: String(r.workspace_dir),
      userPrompt: String(r.user_prompt),
      finalMessageId: r.final_message_id ? String(r.final_message_id) : undefined,
      taskState: r.task_state_json ? (JSON.parse(String(r.task_state_json)) as TaskState) : undefined,
      createdAt: String(r.created_at),
      updatedAt: String(r.updated_at),
      completedAt: r.completed_at ? String(r.completed_at) : undefined,
    };
  }

  private mapTurn(r: Record<string, unknown>): TurnRecord {
    return {
      id: String(r.id),
      runId: String(r.run_id),
      sessionId: String(r.session_id),
      stepIndex: Number(r.step_index),
      stepId: r.step_id ? String(r.step_id) : undefined,
      branchId: r.branch_id ? String(r.branch_id) : undefined,
      role: String(r.role) as TurnRecord['role'],
      content: String(r.content),
      reasoning: r.reasoning ? String(r.reasoning) : undefined,
      toolCalls: r.tool_calls_json
        ? (JSON.parse(String(r.tool_calls_json)) as ToolCallRequest[])
        : undefined,
      toolCallId: r.tool_call_id ? String(r.tool_call_id) : undefined,
      toolName: r.tool_name ? String(r.tool_name) : undefined,
      usage: r.usage_json ? (JSON.parse(String(r.usage_json)) as ModelUsage) : undefined,
      finishReason: r.finish_reason
        ? (String(r.finish_reason) as TurnRecord['finishReason'])
        : undefined,
      createdAt: String(r.created_at),
    };
  }

  private mapInvocation(r: Record<string, unknown>): ToolInvocationRecord {
    return {
      id: String(r.id),
      runId: String(r.run_id),
      sessionId: String(r.session_id),
      turnId: r.turn_id ? String(r.turn_id) : undefined,
      stepId: r.step_id ? String(r.step_id) : undefined,
      branchId: r.branch_id ? String(r.branch_id) : undefined,
      toolCallId: String(r.tool_call_id),
      toolName: String(r.tool_name),
      argsDigest: String(r.args_digest),
      argsJson: String(r.args_json),
      effectClass: String(r.effect_class) as EffectClass,
      evidence: r.evidence_json ? JSON.parse(String(r.evidence_json)) : undefined,
      resolution: r.resolution_json ? JSON.parse(String(r.resolution_json)) : undefined,
      status: String(r.status) as ToolInvocationRecord['status'],
      failureClass: r.failure_class ? (String(r.failure_class) as RuntimeFailureClass) : undefined,
      summary: r.summary ? String(r.summary) : undefined,
      resultArtifactPath: r.result_artifact_path ? String(r.result_artifact_path) : undefined,
      error: r.error ? String(r.error) : undefined,
      durationMs: r.duration_ms !== null && r.duration_ms !== undefined ? Number(r.duration_ms) : undefined,
      startedAt: String(r.started_at),
      finishedAt: r.finished_at ? String(r.finished_at) : undefined,
    };
  }
}
