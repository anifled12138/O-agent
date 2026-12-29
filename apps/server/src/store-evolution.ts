import type { DatabaseSync } from 'node:sqlite';
import type { BrowserCheckProposal, PermissionManifest, RuntimeFailureClass } from '@harness/protocol';
import type { WorkspaceManifest } from '@harness/dag';

export interface ExplorationBranch {
  id: string;
  sessionId: string;
  parentBranchId: string;
  title: string;
  baseManifest?: WorkspaceManifest;
  status: 'active' | 'committed' | 'aborted';
  summary?: string;
  createdAt: string;
  closedAt?: string;
}

export interface StagedBranchTool {
  id: string;
  branchId: string;
  sessionId: string;
  name: string;
  description: string;
  tier: 'L1_FRAGMENT' | 'L3_RELEASE';
  sourceCode: string;
  sampleInput: Record<string, unknown>;
  permissions: PermissionManifest;
  status: 'staged' | 'committed' | 'aborted';
  createdAt: string;
  updatedAt: string;
}

export interface StagedBranchAutomation {
  id: string;
  branchId: string;
  sessionId: string;
  name: string;
  cronExpression: string;
  prompt: string;
  workspaceDir?: string;
  providerId?: string;
  model?: string;
  status: 'pending_commit' | 'committed' | 'aborted';
  createdAt: string;
  updatedAt: string;
}

export interface StagedBranchNote {
  id: string;
  branchId: string;
  sessionId: string;
  title: string;
  tags: string[];
  content: string;
  status: 'staged' | 'committed' | 'aborted';
  createdAt: string;
  updatedAt: string;
}

export interface ImmunityCard {
  id: string;
  workspaceHash: string;
  toolName: string;
  commandPrefix?: string;
  errorPattern: string;
  failureClass: RuntimeFailureClass;
  avoidAction: string;
  recommendedFix: string;
  confidence: number;
  hits: number;
  falsePositives: number;
  confirmations: number;
  status: 'candidate' | 'active' | 'deprecated';
  createdAt: string;
  updatedAt: string;
  expiresAt?: string;
}

export type CrystallizationForm = 'preset_script' | 'skill' | 'l1_fragment' | 'l2_capsule';

export interface CrystallizationRoiBreakdown {
  observations?: { baseline: number; preset: number };
  expectedReuses: number;
  baselineTokensPerUse: number;
  crystallizedTokensPerUse: number;
  generationCostTokens: number;
  verificationCostTokens: number;
  maintenanceCostTokens: number;
  exposureCostTokens: number;
  netUtilityTokens: number;
}

export interface CrystallizationCandidate {
  id: string;
  workspaceHash: string;
  fingerprint: string;
  title: string;
  recommendedForm: CrystallizationForm;
  occurrences: number;
  sampleCommand?: string;
  sampleCwd?: string;
  toolSequence: string[];
  roi: CrystallizationRoiBreakdown;
  status: 'proposed' | 'materialized' | 'dismissed';
  materializedTarget?: string;
  createdAt: string;
  updatedAt: string;
}

export interface AcceptanceContractRecord {
  sessionId: string;
  goal: string;
  allowedPaths: string[];
  forbiddenPaths: string[];
  criteria: string[];
  requiredFiles: string[];
  verificationCommands: string[];
  browserCheck?: BrowserCheckProposal;
  status: 'active' | 'satisfied' | 'violated';
  lastViolation?: string;
  updatedAt: string;
}

/**
 * Durable SQLite store for Iteration 2 plugins:
 * - Single-layer exploration branches & staged assets (tools, notes, pending_commit cron Outbox)
 * - Conditional execution-fingerprint Failure Immunity Cards (0 resident tokens)
 */
export interface AbortIntent {
  undo: string;
  root: string;
  before: import('@harness/dag').WorkspaceManifest;
  target: import('@harness/dag').WorkspaceManifest;
  reason?: string;
  issue?: string;
}

export class EvolutionStore {
  constructor(private readonly db: DatabaseSync) {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS branch_abort_intents (
        branch_id TEXT PRIMARY KEY, intent_json TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS branches (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        parent_branch_id TEXT NOT NULL DEFAULT 'main',
        title TEXT NOT NULL,
        base_manifest_json TEXT,
        status TEXT NOT NULL DEFAULT 'active',
        summary TEXT,
        created_at TEXT NOT NULL,
        closed_at TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_branches_session ON branches(session_id, created_at);
      CREATE TABLE IF NOT EXISTS branch_rewound_checkpoints (
        branch_id TEXT NOT NULL, checkpoint_id TEXT NOT NULL, PRIMARY KEY(branch_id, checkpoint_id)
      );

      CREATE TABLE IF NOT EXISTS branch_staged_tools (
        id TEXT PRIMARY KEY,
        branch_id TEXT NOT NULL,
        session_id TEXT NOT NULL,
        name TEXT NOT NULL,
        description TEXT NOT NULL,
        tier TEXT NOT NULL,
        source_code TEXT NOT NULL,
        sample_input_json TEXT NOT NULL DEFAULT '{}',
        permissions_json TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'staged',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_staged_tools_branch ON branch_staged_tools(branch_id);

      CREATE TABLE IF NOT EXISTS branch_staged_automations (
        id TEXT PRIMARY KEY,
        branch_id TEXT NOT NULL,
        session_id TEXT NOT NULL,
        name TEXT NOT NULL,
        cron_expression TEXT NOT NULL,
        prompt TEXT NOT NULL,
        workspace_dir TEXT,
        provider_id TEXT,
        model TEXT,
        status TEXT NOT NULL DEFAULT 'pending_commit',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_staged_auto_branch ON branch_staged_automations(branch_id);

      CREATE TABLE IF NOT EXISTS branch_staged_notes (
        id TEXT PRIMARY KEY,
        branch_id TEXT NOT NULL,
        session_id TEXT NOT NULL,
        title TEXT NOT NULL,
        tags_json TEXT NOT NULL DEFAULT '[]',
        content TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'staged',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_staged_notes_branch ON branch_staged_notes(branch_id);

      CREATE TABLE IF NOT EXISTS immunity_cards (
        id TEXT PRIMARY KEY,
        workspace_hash TEXT NOT NULL,
        tool_name TEXT NOT NULL,
        command_prefix TEXT,
        error_pattern TEXT NOT NULL,
        failure_class TEXT NOT NULL,
        avoid_action TEXT NOT NULL,
        recommended_fix TEXT NOT NULL,
        confidence REAL NOT NULL DEFAULT 0.5,
        hits INTEGER NOT NULL DEFAULT 0,
        false_positives INTEGER NOT NULL DEFAULT 0,
        confirmations INTEGER NOT NULL DEFAULT 1,
        status TEXT NOT NULL DEFAULT 'candidate',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        expires_at TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_immunity_lookup ON immunity_cards(workspace_hash, tool_name, status);

      CREATE TABLE IF NOT EXISTS crystallization_candidates (
        id TEXT PRIMARY KEY,
        workspace_hash TEXT NOT NULL,
        fingerprint TEXT NOT NULL,
        title TEXT NOT NULL,
        recommended_form TEXT NOT NULL,
        occurrences INTEGER NOT NULL DEFAULT 1,
        sample_command TEXT,
        tool_sequence_json TEXT NOT NULL DEFAULT '[]',
        roi_json TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'proposed',
        materialized_target TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE UNIQUE INDEX IF NOT EXISTS idx_crystallization_fp ON crystallization_candidates(workspace_hash, fingerprint);

      CREATE TABLE IF NOT EXISTS acceptance_contracts (
        session_id TEXT PRIMARY KEY,
        goal TEXT NOT NULL,
        allowed_paths_json TEXT NOT NULL DEFAULT '[]',
        forbidden_paths_json TEXT NOT NULL DEFAULT '[]',
        criteria_json TEXT NOT NULL DEFAULT '[]',
        required_files_json TEXT NOT NULL DEFAULT '[]',
        verification_commands_json TEXT NOT NULL DEFAULT '[]',
        browser_check_json TEXT,
        status TEXT NOT NULL DEFAULT 'active',
        last_violation TEXT,
        updated_at TEXT NOT NULL
      );
    `);
    if (!db.prepare('PRAGMA table_info(acceptance_contracts)').all().some(row => row.name === 'browser_check_json'))
      db.exec('ALTER TABLE acceptance_contracts ADD COLUMN browser_check_json TEXT');
    if (!db.prepare('PRAGMA table_info(crystallization_candidates)').all().some(row => row.name === 'sample_cwd'))
      db.exec('ALTER TABLE crystallization_candidates ADD COLUMN sample_cwd TEXT');
  }

  // Synchronous only. Never yield a shared SQLite connection inside this savepoint.
  publishBranch<T>(publish: () => T): T {
    this.db.exec('SAVEPOINT publish_branch');
    try {
      const result = publish();
      if (result instanceof Promise) throw new Error('Async branch publication is not supported');
      this.db.exec('RELEASE publish_branch');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK TO publish_branch; RELEASE publish_branch');
      throw error;
    }
  }

  abortIntent(branchId: string): AbortIntent | undefined {
    const row = this.db.prepare('SELECT intent_json FROM branch_abort_intents WHERE branch_id=?').get(branchId);
    return row ? JSON.parse(String(row.intent_json)) : undefined;
  }

  saveAbortIntent(branchId: string, intent: AbortIntent) {
    this.db.prepare('INSERT INTO branch_abort_intents VALUES(?,?)').run(branchId, JSON.stringify(intent));
  }

  abortIssue(branchId: string, issue: string) {
    this.db.prepare("UPDATE branch_abort_intents SET intent_json=json_set(intent_json,'$.issue',?) WHERE branch_id=?")
      .run(issue, branchId);
  }

  clearAbortIntent(branchId: string) {
    const result = this.db.prepare('DELETE FROM branch_abort_intents WHERE branch_id=?').run(branchId);
    if (!result.changes) throw new Error('Missing abort intent');
  }

  saveBranch(branch: ExplorationBranch): void {
    this.db
      .prepare(
        `INSERT INTO branches (
           id, session_id, parent_branch_id, title, base_manifest_json, status, summary, created_at, closed_at
         )
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           title = excluded.title,
           status = excluded.status,
           summary = excluded.summary,
           closed_at = excluded.closed_at`,
      )
      .run(
        branch.id,
        branch.sessionId,
        branch.parentBranchId,
        branch.title,
        branch.baseManifest ? JSON.stringify(branch.baseManifest) : null,
        branch.status,
        branch.summary ?? null,
        branch.createdAt,
        branch.closedAt ?? null,
      );
  }

  getBranch(branchId: string): ExplorationBranch | undefined {
    const r = this.db.prepare('SELECT * FROM branches WHERE id = ?').get(branchId) as
      | Record<string, unknown>
      | undefined;
    return r ? this.mapBranch(r) : undefined;
  }

  listBranchesBySession(sessionId: string): ExplorationBranch[] {
    const rows = this.db
      .prepare('SELECT * FROM branches WHERE session_id = ? ORDER BY rowid DESC')
      .all(sessionId) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapBranch(r));
  }

  branchWorkspace(branch: ExplorationBranch) {
    return this.db.prepare('SELECT workspace FROM workspace_effects WHERE session=? AND invocation=?')
      .get(branch.sessionId, `open:${branch.id}`)?.workspace;
  }

  // Both pre-turn and completed-step snapshots live here, including checkpoints
  // no longer referenced by the current plan. Never send snapshot contents to the UI.
  branchCheckpoints(branch: ExplorationBranch) {
    return this.db.prepare(`SELECT id, created_at, workspace_tree_hash,
        EXISTS (SELECT 1 FROM branch_rewound_checkpoints WHERE branch_id=? AND checkpoint_id=checkpoints.id) AS rewound,
        (SELECT count(*) FROM json_each(snapshot_json) WHERE key <> '') AS file_count
      FROM checkpoints WHERE session_id=? AND created_at > ? AND (? IS NULL OR created_at <= ?)
      ORDER BY created_at DESC, rowid DESC`)
      .all(branch.id, branch.sessionId, branch.createdAt, branch.closedAt ?? null, branch.closedAt ?? null)
      .map(row => ({
        id: String(row.id), createdAt: String(row.created_at), fileCount: Number(row.file_count),
        treeHash: String(row.workspace_tree_hash), rewound: Boolean(row.rewound),
      }));
  }

  markRewound(branchId: string, ids: string[]) {
    const insert = this.db.prepare('INSERT OR IGNORE INTO branch_rewound_checkpoints VALUES (?,?)');
    for (const id of ids) insert.run(branchId, id);
  }

  saveStagedTool(tool: StagedBranchTool): void {
    this.db
      .prepare(
        `INSERT INTO branch_staged_tools (
           id, branch_id, session_id, name, description, tier, source_code,
           sample_input_json, permissions_json, status, created_at, updated_at
         )
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           description = excluded.description,
           source_code = excluded.source_code,
           sample_input_json = excluded.sample_input_json,
           permissions_json = excluded.permissions_json,
           status = excluded.status,
           updated_at = excluded.updated_at`,
      )
      .run(
        tool.id,
        tool.branchId,
        tool.sessionId,
        tool.name,
        tool.description,
        tool.tier,
        tool.sourceCode,
        JSON.stringify(tool.sampleInput),
        JSON.stringify(tool.permissions),
        tool.status,
        tool.createdAt,
        tool.updatedAt,
      );
  }

  listStagedTools(branchId: string): StagedBranchTool[] {
    const rows = this.db
      .prepare('SELECT * FROM branch_staged_tools WHERE branch_id = ? ORDER BY rowid ASC')
      .all(branchId) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: String(r.id),
      branchId: String(r.branch_id),
      sessionId: String(r.session_id),
      name: String(r.name),
      description: String(r.description),
      tier: String(r.tier) as StagedBranchTool['tier'],
      sourceCode: String(r.source_code),
      sampleInput: JSON.parse(String(r.sample_input_json || '{}')) as Record<string, unknown>,
      permissions: JSON.parse(String(r.permissions_json)) as PermissionManifest,
      status: String(r.status) as StagedBranchTool['status'],
      createdAt: String(r.created_at),
      updatedAt: String(r.updated_at),
    }));
  }

  saveStagedAutomation(auto: StagedBranchAutomation): void {
    this.db
      .prepare(
        `INSERT INTO branch_staged_automations (
           id, branch_id, session_id, name, cron_expression, prompt,
           workspace_dir, provider_id, model, status, created_at, updated_at
         )
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           status = excluded.status,
           updated_at = excluded.updated_at`,
      )
      .run(
        auto.id,
        auto.branchId,
        auto.sessionId,
        auto.name,
        auto.cronExpression,
        auto.prompt,
        auto.workspaceDir ?? null,
        auto.providerId ?? null,
        auto.model ?? null,
        auto.status,
        auto.createdAt,
        auto.updatedAt,
      );
  }

  listStagedAutomations(branchId: string): StagedBranchAutomation[] {
    const rows = this.db
      .prepare('SELECT * FROM branch_staged_automations WHERE branch_id = ? ORDER BY rowid ASC')
      .all(branchId) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: String(r.id),
      branchId: String(r.branch_id),
      sessionId: String(r.session_id),
      name: String(r.name),
      cronExpression: String(r.cron_expression),
      prompt: String(r.prompt),
      workspaceDir: r.workspace_dir ? String(r.workspace_dir) : undefined,
      providerId: r.provider_id ? String(r.provider_id) : undefined,
      model: r.model ? String(r.model) : undefined,
      status: String(r.status) as StagedBranchAutomation['status'],
      createdAt: String(r.created_at),
      updatedAt: String(r.updated_at),
    }));
  }

  saveStagedNote(note: StagedBranchNote): void {
    this.db
      .prepare(
        `INSERT INTO branch_staged_notes (
           id, branch_id, session_id, title, tags_json, content, status, created_at, updated_at
         )
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           status = excluded.status,
           updated_at = excluded.updated_at`,
      )
      .run(
        note.id,
        note.branchId,
        note.sessionId,
        note.title,
        JSON.stringify(note.tags),
        note.content,
        note.status,
        note.createdAt,
        note.updatedAt,
      );
  }

  listStagedNotes(branchId: string): StagedBranchNote[] {
    const rows = this.db
      .prepare('SELECT * FROM branch_staged_notes WHERE branch_id = ? ORDER BY rowid ASC')
      .all(branchId) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: String(r.id),
      branchId: String(r.branch_id),
      sessionId: String(r.session_id),
      title: String(r.title),
      tags: JSON.parse(String(r.tags_json || '[]')) as string[],
      content: String(r.content),
      status: String(r.status) as StagedBranchNote['status'],
      createdAt: String(r.created_at),
      updatedAt: String(r.updated_at),
    }));
  }

  saveImmunityCard(card: ImmunityCard): void {
    this.db
      .prepare(
        `INSERT INTO immunity_cards (
           id, workspace_hash, tool_name, command_prefix, error_pattern, failure_class,
           avoid_action, recommended_fix, confidence, hits, false_positives, confirmations,
           status, created_at, updated_at, expires_at
         )
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           avoid_action = excluded.avoid_action,
           recommended_fix = excluded.recommended_fix,
           confidence = excluded.confidence,
           hits = excluded.hits,
           false_positives = excluded.false_positives,
           confirmations = excluded.confirmations,
           status = excluded.status,
           updated_at = excluded.updated_at,
           expires_at = excluded.expires_at`,
      )
      .run(
        card.id,
        card.workspaceHash,
        card.toolName,
        card.commandPrefix ?? null,
        card.errorPattern,
        card.failureClass,
        card.avoidAction,
        card.recommendedFix,
        card.confidence,
        card.hits,
        card.falsePositives,
        card.confirmations,
        card.status,
        card.createdAt,
        card.updatedAt,
        card.expiresAt ?? null,
      );
  }

  getImmunityCard(id: string): ImmunityCard | undefined {
    const r = this.db.prepare('SELECT * FROM immunity_cards WHERE id = ?').get(id) as
      | Record<string, unknown>
      | undefined;
    return r ? this.mapImmunity(r) : undefined;
  }

  listImmunityCards(filters?: {
    workspaceHash?: string;
    toolName?: string;
    status?: ImmunityCard['status'];
  }): ImmunityCard[] {
    const clauses: string[] = [];
    const args: string[] = [];
    if (filters?.workspaceHash) {
      clauses.push('workspace_hash = ?');
      args.push(filters.workspaceHash);
    }
    if (filters?.toolName) {
      clauses.push('tool_name = ?');
      args.push(filters.toolName);
    }
    if (filters?.status) {
      clauses.push('status = ?');
      args.push(filters.status);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const rows = this.db
      .prepare(`SELECT * FROM immunity_cards ${where} ORDER BY confidence DESC, updated_at DESC LIMIT 200`)
      .all(...args) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapImmunity(r));
  }

  deleteImmunityCard(id: string): void {
    this.db.prepare('DELETE FROM immunity_cards WHERE id = ?').run(id);
  }

  saveCrystallizationCandidate(c: CrystallizationCandidate): void {
    this.db
      .prepare(
        `INSERT INTO crystallization_candidates (
           id, workspace_hash, fingerprint, title, recommended_form, occurrences,
           sample_command, sample_cwd, tool_sequence_json, roi_json, status, materialized_target, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(workspace_hash, fingerprint) DO UPDATE SET
           title = excluded.title,
           recommended_form = excluded.recommended_form,
           occurrences = excluded.occurrences,
           sample_command = excluded.sample_command,
           sample_cwd = excluded.sample_cwd,
           tool_sequence_json = excluded.tool_sequence_json,
           roi_json = excluded.roi_json,
           status = excluded.status,
           materialized_target = excluded.materialized_target,
           updated_at = excluded.updated_at`,
      )
      .run(
        c.id,
        c.workspaceHash,
        c.fingerprint,
        c.title,
        c.recommendedForm,
        c.occurrences,
        c.sampleCommand ?? null,
        c.sampleCwd ?? null,
        JSON.stringify(c.toolSequence),
        JSON.stringify(c.roi),
        c.status,
        c.materializedTarget ?? null,
        c.createdAt,
        c.updatedAt,
      );
  }

  getCrystallizationCandidate(id: string): CrystallizationCandidate | undefined {
    const r = this.db.prepare('SELECT * FROM crystallization_candidates WHERE id = ?').get(id) as
      | Record<string, unknown>
      | undefined;
    return r ? this.mapCrystallization(r) : undefined;
  }

  listCrystallizationCandidates(filters?: {
    workspaceHash?: string;
    status?: CrystallizationCandidate['status'];
  }): CrystallizationCandidate[] {
    const clauses: string[] = [];
    const args: string[] = [];
    if (filters?.workspaceHash) {
      clauses.push('workspace_hash = ?');
      args.push(filters.workspaceHash);
    }
    if (filters?.status) {
      clauses.push('status = ?');
      args.push(filters.status);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const rows = this.db
      .prepare(`SELECT * FROM crystallization_candidates ${where} ORDER BY updated_at DESC LIMIT 100`)
      .all(...args) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapCrystallization(r));
  }

  /**
   * Reads recent successful tool invocations joined with their session workspaceDir
   * for trace-driven ROI crystallization scanning.
   */
  listRecentSuccessfulInvocationsForWorkspace(
    workspaceDir: string,
    limit = 400,
  ): Array<{
    runId: string;
    sessionId: string;
    toolName: string;
    argsJson: string;
    modelTokensShare?: number;
    durationMs: number;
    startedAt: string;
  }> {
    const rows = this.db
      .prepare(
        `SELECT ti.run_id, ti.session_id, ti.tool_name, ti.args_json, ti.duration_ms, ti.started_at,
                json_extract(ti.evidence_json, '$.modelTokensShare') AS share
         FROM tool_invocations ti
         JOIN sessions s ON s.id = ti.session_id
         JOIN runs r ON r.id = ti.run_id AND r.session_id = ti.session_id
         LEFT JOIN turns t ON t.id = ti.turn_id
         LEFT JOIN branches b ON b.id = ti.branch_id
         WHERE s.workspace_dir = ? AND ti.status = 'done' AND r.status = 'completed'
           AND (ti.branch_id IS NULL OR b.status = 'committed')
           AND t.superseded_by IS NULL
           AND (ti.evidence_json IS NULL OR json_extract(ti.evidence_json,'$.outcome') = 'confirmed_success')
         ORDER BY ti.started_at DESC, ti.rowid DESC
         LIMIT ?`,
      )
      .all(workspaceDir, limit) as Array<Record<string, unknown>>;
    return rows.reverse().map((r) => ({
      modelTokensShare: Number(r.share) || undefined,
      runId: String(r.run_id),
      sessionId: String(r.session_id),
      toolName: String(r.tool_name),
      argsJson: String(r.args_json || '{}'),
      durationMs: Number(r.duration_ms || 0),
      startedAt: String(r.started_at),
    }));
  }

  private mapCrystallization(r: Record<string, unknown>): CrystallizationCandidate {
    return {
      id: String(r.id),
      workspaceHash: String(r.workspace_hash),
      fingerprint: String(r.fingerprint),
      title: String(r.title),
      recommendedForm: String(r.recommended_form) as CrystallizationForm,
      occurrences: Number(r.occurrences),
      sampleCwd: r.sample_cwd ? String(r.sample_cwd) : undefined,
      sampleCommand: r.sample_command ? String(r.sample_command) : undefined,
      toolSequence: JSON.parse(String(r.tool_sequence_json || '[]')) as string[],
      roi: JSON.parse(String(r.roi_json)) as CrystallizationRoiBreakdown,
      status: String(r.status) as CrystallizationCandidate['status'],
      materializedTarget: r.materialized_target ? String(r.materialized_target) : undefined,
      createdAt: String(r.created_at),
      updatedAt: String(r.updated_at),
    };
  }

  saveAcceptanceContract(contract: AcceptanceContractRecord): void {
    this.db
      .prepare(
        `INSERT INTO acceptance_contracts (
           session_id, goal, allowed_paths_json, forbidden_paths_json,
           criteria_json, required_files_json, verification_commands_json,
           browser_check_json, status, last_violation, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(session_id) DO UPDATE SET
           goal = excluded.goal,
           allowed_paths_json = excluded.allowed_paths_json,
           forbidden_paths_json = excluded.forbidden_paths_json,
           criteria_json = excluded.criteria_json,
           required_files_json = excluded.required_files_json,
           verification_commands_json = excluded.verification_commands_json,
           browser_check_json = excluded.browser_check_json,
           status = excluded.status,
           last_violation = excluded.last_violation,
           updated_at = excluded.updated_at`,
      )
      .run(
        contract.sessionId,
        contract.goal,
        JSON.stringify(contract.allowedPaths),
        JSON.stringify(contract.forbiddenPaths),
        JSON.stringify(contract.criteria),
        JSON.stringify(contract.requiredFiles),
        JSON.stringify(contract.verificationCommands),
        contract.browserCheck ? JSON.stringify(contract.browserCheck) : null,
        contract.status,
        contract.lastViolation ?? null,
        contract.updatedAt,
      );
  }

  getAcceptanceContract(sessionId: string): AcceptanceContractRecord | undefined {
    const r = this.db
      .prepare('SELECT * FROM acceptance_contracts WHERE session_id = ?')
      .get(sessionId) as Record<string, unknown> | undefined;
    if (!r) return undefined;
    return {
      sessionId: String(r.session_id),
      goal: String(r.goal),
      allowedPaths: JSON.parse(String(r.allowed_paths_json || '[]')) as string[],
      forbiddenPaths: JSON.parse(String(r.forbidden_paths_json || '[]')) as string[],
      criteria: JSON.parse(String(r.criteria_json || '[]')) as string[],
      requiredFiles: JSON.parse(String(r.required_files_json || '[]')) as string[],
      browserCheck: r.browser_check_json ? JSON.parse(String(r.browser_check_json)) : undefined,
      verificationCommands: JSON.parse(String(r.verification_commands_json || '[]')) as string[],
      status: String(r.status) as AcceptanceContractRecord['status'],
      lastViolation: r.last_violation ? String(r.last_violation) : undefined,
      updatedAt: String(r.updated_at),
    };
  }

  deleteAcceptanceContract(sessionId: string): void {
    this.db.prepare('DELETE FROM acceptance_contracts WHERE session_id = ?').run(sessionId);
  }

  deleteSessionData(sessionId: string): void {
    this.db.prepare('DELETE FROM branch_rewound_checkpoints WHERE branch_id IN (SELECT id FROM branches WHERE session_id=?)').run(sessionId);
    this.db.prepare('DELETE FROM acceptance_contracts WHERE session_id = ?').run(sessionId);
    this.db.prepare('DELETE FROM branch_staged_tools WHERE session_id = ?').run(sessionId);
    this.db.prepare('DELETE FROM branch_staged_automations WHERE session_id = ?').run(sessionId);
    this.db.prepare('DELETE FROM branch_staged_notes WHERE session_id = ?').run(sessionId);
    this.db.prepare('DELETE FROM branches WHERE session_id = ?').run(sessionId);
  }

  private mapBranch(r: Record<string, unknown>): ExplorationBranch {
    return {
      id: String(r.id),
      sessionId: String(r.session_id),
      parentBranchId: String(r.parent_branch_id || 'main'),
      title: String(r.title),
      baseManifest: r.base_manifest_json
        ? (JSON.parse(String(r.base_manifest_json)) as WorkspaceManifest)
        : undefined,
      status: String(r.status) as ExplorationBranch['status'],
      summary: r.summary ? String(r.summary) : undefined,
      createdAt: String(r.created_at),
      closedAt: r.closed_at ? String(r.closed_at) : undefined,
    };
  }

  private mapImmunity(r: Record<string, unknown>): ImmunityCard {
    return {
      id: String(r.id),
      workspaceHash: String(r.workspace_hash),
      toolName: String(r.tool_name),
      commandPrefix: r.command_prefix ? String(r.command_prefix) : undefined,
      errorPattern: String(r.error_pattern),
      failureClass: String(r.failure_class) as RuntimeFailureClass,
      avoidAction: String(r.avoid_action),
      recommendedFix: String(r.recommended_fix),
      confidence: Number(r.confidence),
      hits: Number(r.hits),
      falsePositives: Number(r.false_positives),
      confirmations: Number(r.confirmations),
      status: String(r.status) as ImmunityCard['status'],
      createdAt: String(r.created_at),
      updatedAt: String(r.updated_at),
      expiresAt: r.expires_at ? String(r.expires_at) : undefined,
    };
  }
}
