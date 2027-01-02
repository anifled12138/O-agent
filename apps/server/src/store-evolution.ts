import { newId, sha256Hex, type EvolutionInboxItem } from '@harness/protocol';
import { resolveProjectIdentity } from './plugins/project-identity.js';
import { learningAllowed, commitEvolution, type EvolutionChange, classifyEvolutionProposal, commandFamily, normalizeErrorSignature, isPermissionAdjacentInstruction } from '@harness/wiki';
import { pitfallId, type MemoryStore } from './store-memory.js';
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

type DecisionAction = 'approval_required' | 'auto_activated' | 'suspended' | 'reconciled' | 'pruned_stale' | 'crystallized_skill' | 'refined' | 'retired';
type DecisionKind = 'immunity_card' | 'advisory_sop' | 'inbox' | 'preference' | 'memory' | 'skill';

function fingerprint(card: ImmunityCard) {
  return sha256Hex(JSON.stringify([card.workspaceHash, card.toolName, card.commandPrefix,
    card.errorPattern, card.avoidAction, card.recommendedFix, card.failureClass]));
}

export class EvolutionStore {
  // HarnessStore constructs the memory facade after this store on the same connection.
  private memory!: MemoryStore;

  bindMemory(memory: MemoryStore) {
    if (memory.db !== this.db) throw new Error('Evolution requires the shared memory transaction');
    this.memory = memory;
  }

  constructor(private readonly db: DatabaseSync) {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS evolution_decisions (
        id TEXT PRIMARY KEY, workspace_hash TEXT NOT NULL, target_id TEXT NOT NULL,
        target_kind TEXT NOT NULL, action TEXT NOT NULL, reason TEXT NOT NULL,
        automated INTEGER NOT NULL, reversible INTEGER NOT NULL, reverted_at TEXT, created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS evolution_receipts (
        evidence_key TEXT PRIMARY KEY, decision_id TEXT UNIQUE NOT NULL REFERENCES evolution_decisions(id) ON DELETE CASCADE,
        target_version TEXT NOT NULL, evidence_count INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS evolution_by_target ON evolution_decisions(target_id, target_kind);
      CREATE TABLE IF NOT EXISTS immunity_recoveries (
        card_id TEXT NOT NULL REFERENCES immunity_cards(id) ON DELETE CASCADE,
        fingerprint TEXT NOT NULL, run_id TEXT NOT NULL, verified INTEGER NOT NULL,
        PRIMARY KEY(card_id, fingerprint, run_id)
      );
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

      CREATE TRIGGER IF NOT EXISTS supersede_immunity_decision AFTER UPDATE ON immunity_cards
      WHEN old.status<>new.status OR old.recommended_fix<>new.recommended_fix OR old.avoid_action<>new.avoid_action BEGIN
        UPDATE evolution_decisions SET reversible=0 WHERE target_kind='immunity_card' AND target_id=new.id;
      END;
      CREATE TRIGGER IF NOT EXISTS retire_immunity_decision AFTER DELETE ON immunity_cards BEGIN
        UPDATE evolution_decisions SET reversible=0 WHERE target_kind='immunity_card' AND target_id=old.id;
      END;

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
    this.installMiningCursor();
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

  // The work queue is a durable per-workspace cursor. A changed or late-finalized
  // run gets a new position even if its invocation rowid predates the last scan.
  private installMiningCursor() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS mining_queue (
        position INTEGER PRIMARY KEY AUTOINCREMENT, workspace TEXT NOT NULL, run_id TEXT NOT NULL,
        UNIQUE(workspace,run_id)
      );
      CREATE TABLE IF NOT EXISTS mining_cursor (workspace TEXT PRIMARY KEY, position INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS mining_facts (
        workspace TEXT NOT NULL, run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
        pattern TEXT NOT NULL, occurrences INTEGER NOT NULL, tokens INTEGER NOT NULL, samples INTEGER NOT NULL,
        PRIMARY KEY(workspace,run_id,pattern)
      );
      CREATE TRIGGER IF NOT EXISTS mine_run_change AFTER UPDATE OF status ON runs
      WHEN old.status<>new.status BEGIN
        INSERT INTO mining_queue(workspace,run_id) VALUES(new.workspace_dir,new.id)
        ON CONFLICT(workspace,run_id) DO UPDATE SET position=excluded.position;
      END;
      CREATE TRIGGER IF NOT EXISTS mine_run_delete AFTER DELETE ON runs BEGIN
        DELETE FROM mining_facts WHERE run_id=old.id;
        DELETE FROM mining_queue WHERE run_id=old.id;
      END;
      CREATE TRIGGER IF NOT EXISTS mine_branch AFTER UPDATE OF status ON branches BEGIN
        INSERT INTO mining_queue(workspace,run_id)
        SELECT workspace_dir,id FROM runs WHERE session_id=new.session_id
        ON CONFLICT(workspace,run_id) DO UPDATE SET position=excluded.position;
      END;
    `);
    for (const [table, action, ref] of [
      ['tool_invocations', 'INSERT', 'new'], ['tool_invocations', 'UPDATE', 'new'],
      ['tool_invocations', 'DELETE', 'old'], ['turns', 'UPDATE OF superseded_by', 'new'],
    ]) this.db.exec(`CREATE TRIGGER IF NOT EXISTS mine_${table}_${action.split(' ')[0]} AFTER ${action} ON ${table} BEGIN
      INSERT INTO mining_queue(workspace,run_id)
      SELECT workspace_dir,id FROM runs WHERE id=${ref}.run_id AND status='completed'
      ON CONFLICT(workspace,run_id) DO UPDATE SET position=excluded.position;
    END;`);
  }

  mine(workspace: string, extract: (calls: { tool: string; args: string; share: number }[]) =>
    Map<string, { count: number; tokens: number; samples: number }>) {
    return this.publishBranch(() => {
      const cursor = this.db.prepare('SELECT position FROM mining_cursor WHERE workspace=?');
      const last = cursor.get(workspace);
      if (!last) this.db.prepare(`INSERT INTO mining_queue(workspace,run_id)
        SELECT workspace_dir,id FROM runs WHERE workspace_dir=? AND status='completed'
        ON CONFLICT(workspace,run_id) DO NOTHING`).run(workspace);
      const queue = this.db.prepare('SELECT position,run_id FROM mining_queue WHERE workspace=? AND position>? ORDER BY position')
        .all(workspace, last?.position ?? 0);
      const calls = this.db.prepare(`SELECT i.tool_name,i.args_json,json_extract(i.evidence_json,'$.modelTokensShare') share
        FROM tool_invocations i JOIN runs r ON r.id=i.run_id AND r.session_id=i.session_id
        JOIN sessions s ON s.id=i.session_id LEFT JOIN turns t ON t.id=i.turn_id
        LEFT JOIN branches b ON b.id=i.branch_id AND b.session_id=i.session_id
        WHERE i.run_id=? AND r.workspace_dir=? AND s.workspace_dir=? AND r.status='completed' AND i.status='done'
          AND (i.branch_id IS NULL OR i.branch_id='main' OR b.status='committed') AND t.superseded_by IS NULL
          AND (i.evidence_json IS NULL OR json_extract(i.evidence_json,'$.outcome')='confirmed_success')
        ORDER BY i.started_at,i.rowid`);
      const insert = this.db.prepare('INSERT INTO mining_facts VALUES(?,?,?,?,?,?)');
      for (const row of queue) {
        const facts = extract(calls.all(row.run_id, workspace, workspace).map(r => ({
          tool: String(r.tool_name), args: String(r.args_json), share: Number(r.share) || 0,
        })));
        this.db.prepare('DELETE FROM mining_facts WHERE workspace=? AND run_id=?').run(workspace, row.run_id);
        for (const [pattern, fact] of facts)
          if (!insert.run(workspace, row.run_id, pattern, fact.count, fact.tokens, fact.samples).changes)
            throw new Error('Mining evidence missing');
      }
      if (queue.length || !last) {
        const position = queue.at(-1)?.position ?? 0;
        this.db.prepare('INSERT OR REPLACE INTO mining_cursor VALUES(?,?)').run(workspace, position);
        this.db.prepare('DELETE FROM mining_queue WHERE workspace=? AND position<=?').run(workspace, position);
        if (cursor.get(workspace)?.position !== position ||
            this.db.prepare('SELECT 1 FROM mining_queue WHERE workspace=? AND position<=?').get(workspace, position))
          throw new Error('Mining cursor readback failed');
      }
      return this.db.prepare(`SELECT pattern,sum(occurrences) occurrences,sum(tokens) tokens,sum(samples) samples
        FROM mining_facts WHERE workspace=? GROUP BY pattern`).all(workspace);
    });
  }

  activateWorkflow(candidate: CrystallizationCandidate, workspace: string, projectId: string) {
    const item = this.memory.item(candidate.id);
    if (!item || item.status !== 'pending' || candidate.recommendedForm !== 'skill') return;
    const runIds = this.db.prepare('SELECT run_id FROM mining_facts WHERE workspace=? AND pattern=?')
      .all(workspace, JSON.stringify(['seq', ...candidate.toolSequence])).map(r => String(r.run_id));
    const content = candidate.toolSequence.map((tool, i) => `${i + 1}. 调用 ${tool} 并核验结果。`).join('\n');
    return this.adopt({
      projectId, workspace: candidate.workspaceHash, subject: candidate.id, kind: 'advisory_sop',
      evidenceIds: runIds, reason: 'Repeated read-only workflow',
      expectedRevision: JSON.stringify(item), revision: () => JSON.stringify(this.memory.item(candidate.id)),
      proposal: { kind: 'advisory_sop', toolSequence: candidate.toolSequence, content },
      apply: () => {
        const sop = this.memory.create({
          kind: 'sop', scope: 'workspace', workspaceHash: candidate.workspaceHash, workspaceId: candidate.workspaceHash,
          projectId, title: candidate.title, content, pinned: false, enabled: true, tags: candidate.toolSequence,
          sourceSessionId: item.sourceSessionId, sourceRunId: item.sourceRunId,
        }, item);
        this.memory.resolve({ ...item, payload: { ...item.payload, memoryId: sop.id } }, 'accepted');
        return { targetId: sop.id, version: String(sop.version) };
      },
      readVersion: id => {
        const saved = this.memory.get(id);
        const accepted = this.memory.item(candidate.id);
        if (saved?.enabled && !saved.pinned && saved.content === content && accepted?.status === 'accepted' &&
            accepted.payload.memoryId === id) return String(saved.version);
      },
    });
  }

  adopt(change: EvolutionChange & { kind: DecisionKind; reason: string; action?: 'refined' | 'retired' | 'crystallized_skill' }) {
    const receipt = this.db.prepare('SELECT * FROM evolution_receipts WHERE evidence_key=?');
    const result = commitEvolution({
      transaction: work => this.memory.transaction(work),
      privacy: () => this.memory.getPrivacySettings(),
      recorded: key => !!receipt.get(key),
      record: (key, target, version, count) => {
        const id = this.recordDecision(change.workspace, target, change.kind, change.action ?? 'auto_activated', change.reason);
        this.db.prepare('INSERT INTO evolution_receipts VALUES(?,?,?,?)').run(key, id, version, count);
        const saved = receipt.get(key);
        if (saved?.decision_id !== id || saved.target_version !== version || saved.evidence_count !== count)
          throw Error('Evolution receipt readback failed');
      },
    }, change);
    if (result === 'approval_required') this.recordDecision(change.workspace, change.subject, change.kind, 'approval_required', change.reason);
    return result;
  }

  recordDecision(workspace: string, targetId: string, kind: DecisionKind, action: DecisionAction, reason: string) {
    const id = newId('decision');
    const reversible = !['reconciled','refined','retired','approval_required'].includes(action);
    this.db.prepare(`UPDATE evolution_decisions SET reversible=0 WHERE target_id=? AND target_kind=?
      AND (workspace_hash=? OR target_kind='preference') AND reversible=1`).run(targetId, kind, workspace);
    this.db.prepare('INSERT INTO evolution_decisions VALUES(?,?,?,?,?,?,1,?,NULL,?)')
      .run(id, workspace, targetId, kind, action, reason, Number(reversible), new Date().toISOString());
    if (!this.db.prepare(`SELECT id FROM evolution_decisions WHERE id=? AND target_id=? AND action=? AND reason=?
        AND target_kind=? AND workspace_hash=? AND reversible=? AND automated=1`)
      .get(id, targetId, action, reason, kind, workspace, Number(reversible)))
      throw new Error('Evolution decision was not recorded');
    return id;
  }

  private pending(workspace?: string): EvolutionInboxItem[] {
    return this.db.prepare(`SELECT data FROM evolution_inbox WHERE status='pending'
      AND (? IS NULL OR workspace_hash=?) ORDER BY rowid`).all(workspace ?? null, workspace ?? null)
      .map(row => JSON.parse(String(row.data)));
  }

  activity(workspace?: string) {
    const decisions = this.db.prepare(`SELECT id, target_id AS targetId, target_kind AS targetKind,
      (SELECT evidence_count FROM evolution_receipts WHERE decision_id=evolution_decisions.id) AS evidenceCount,
      action, reason, automated, reversible, reverted_at AS revertedAt, created_at AS createdAt
      FROM evolution_decisions WHERE (? IS NULL OR workspace_hash=?) ORDER BY rowid DESC`)
      .all(workspace ?? null, workspace ?? null).map(row => ({
        ...row, action: String(row.action), automated: Boolean(row.automated), reversible: Boolean(row.reversible),
        undoId: row.reversible ? row.id : undefined,
      }));
    return {
      autoActivatedCount: decisions.filter(d => d.action === 'auto_activated').length,
      suspendedCount: decisions.filter(d => d.action === 'suspended').length,
      pendingHumanApprovalCount: this.pending(workspace).filter(item => this.needsApproval(item)).length,
      decisions,
    };
  }

  undoDecision(id: string) {
    return this.memory.transaction(() => {
      const row = this.db.prepare(`SELECT * FROM evolution_decisions WHERE id=? AND automated=1
        AND reversible=1 AND reverted_at IS NULL`).get(id);
      if (!row) throw new Error('No reversible decision');
      const target = String(row.target_id);
      const now = new Date().toISOString();
      const receipt = this.db.prepare('SELECT target_version FROM evolution_receipts WHERE decision_id=?').get(id);
      if (row.target_kind === 'immunity_card') {
        const card = this.getImmunityCard(target);
        if (!card || (receipt && receipt.target_version !== fingerprint(card)) || card.status !== (row.action === 'suspended' ? 'deprecated' : 'active'))
          throw new Error('Card has changed');
        // Undo never restores a contradicted instruction to active use.
        this.saveVerifiedCard({ ...card, status: 'deprecated', updatedAt: now });
      } else {
        const savedKind = { advisory_sop: 'sop', preference: 'preference' }[String(row.target_kind)];
        const entry = this.memory.get(target);
        if (!savedKind || !entry || entry.kind !== savedKind || entry.status !== 'active' || entry.pinned ||
            entry.source !== 'auto_distilled' || String(entry.version) !== (receipt?.target_version ?? '1'))
          throw new Error('Learning target has changed');
        this.memory.edit(entry, { enabled: false, status: 'archived' });
        const saved = this.memory.get(target);
        if (saved?.status !== 'archived' || saved.enabled) throw new Error('Memory archive failed');
      }
      this.db.prepare('UPDATE evolution_decisions SET reverted_at=?, reversible=0 WHERE id=?').run(now, id);
      if (!this.db.prepare('SELECT id FROM evolution_decisions WHERE id=? AND reverted_at=? AND reversible=0').get(id, now))
        throw new Error('Undo was not persisted');
      return { id, targetId: target, status: 'archived', revertedAt: now };
    });
  }

  saveVerifiedCard(card: ImmunityCard) {
    this.saveImmunityCard(card);
    const saved = this.getImmunityCard(card.id);
    const memory = this.memory.get(pitfallId(card.id));
    if (!saved || fingerprint(saved) !== fingerprint(card) || saved.status !== card.status ||
        saved.confirmations !== card.confirmations || saved.hits !== card.hits ||
        saved.falsePositives !== card.falsePositives || memory?.enabled !== (card.status === 'active') ||
        memory.status !== (card.status === 'deprecated' ? 'archived' : card.status))
      throw new Error('Immunity card or pitfall readback failed');
  }

  suspend(card: ImmunityCard, reason = 'Failure after delivered advisory') {
    this.memory.transaction(() => {
      const memory = this.memory.get(pitfallId(card.id));
      if (!memory) throw new Error('Missing pitfall');
      this.memory.counterexample(memory);
      this.saveVerifiedCard({ ...card, status: 'deprecated', falsePositives: card.falsePositives + 1,
        updatedAt: new Date().toISOString() });
      if (this.memory.get(memory.id)?.counterexamples !== memory.counterexamples + 1)
        throw new Error('Counterexample readback failed');
      this.recordDecision(card.workspaceHash, card.id, 'immunity_card', 'suspended', reason);
    });
  }

  private recoveryEvidence(card: ImmunityCard) {
    return this.db.prepare('SELECT run_id, verified FROM immunity_recoveries WHERE card_id=? AND fingerprint=?')
      .all(card.id, fingerprint(card));
  }

  private recoveryProposal(card: ImmunityCard) {
    const rows = this.recoveryEvidence(card);
    return {
      kind: 'execution_pitfall', toolName: card.toolName,
      content: [card.avoidAction, card.recommendedFix, card.errorPattern, card.commandPrefix, card.failureClass].join('\n'),
      failedCommand: card.commandPrefix, correction: card.recommendedFix,
      verifiedFailure: !!rows.length, verifiedRecovery: !!rows.length, changedInput: !!rows.length,
      verificationPassed: rows.some(r => r.verified), runIds: rows.map(r => String(r.run_id)),
    };
  }

  private classifyCard(card: ImmunityCard) {
    return classifyEvolutionProposal(this.recoveryProposal(card));
  }

  private promote(card: ImmunityCard) {
    if (card.status !== 'candidate' || card.falsePositives || (card.expiresAt && Date.parse(card.expiresAt) <= Date.now())) return false;
    const revision = (value?: ImmunityCard) => value ? JSON.stringify([fingerprint(value), value.status,
      value.confirmations, value.falsePositives, value.expiresAt, value.updatedAt]) : '';
    const { runIds, ...proposal } = this.recoveryProposal(card);
    return this.adopt({
      kind: 'immunity_card', workspace: card.workspaceHash, projectId: card.workspaceHash, subject: fingerprint(card),
      reason: 'Corroborated changed-input recovery',
      evidenceIds: runIds, proposal,
      expectedRevision: revision(card), revision: () => revision(this.getImmunityCard(card.id)),
      apply: () => {
        const active = { ...card, status: 'active' as const, updatedAt: new Date().toISOString() };
        this.saveVerifiedCard(active);
        return { targetId: active.id, version: fingerprint(active) };
      },
      readVersion: id => {
        const saved = this.getImmunityCard(id);
        return saved?.status === 'active' ? fingerprint(saved) : undefined;
      },
    }) === 'applied';
  }

  recordRecovery(card: ImmunityCard, runId: string, passed: boolean) {
    const key = fingerprint(card);
    this.db.prepare(`INSERT INTO immunity_recoveries VALUES(?,?,?,?)
      ON CONFLICT(card_id,fingerprint,run_id) DO UPDATE SET verified=max(verified,excluded.verified)`)
      .run(card.id, key, runId, Number(passed));
    const rows = this.db.prepare('SELECT run_id,verified FROM immunity_recoveries WHERE card_id=? AND fingerprint=?')
      .all(card.id, key);
    if (!rows.some(row => row.run_id === runId && (!passed || row.verified))) throw new Error('Missing recovery');
    if (rows.length > card.confirmations) this.saveVerifiedCard({ ...card, confirmations: rows.length });
    const item = this.memory.item(card.id);
    if (item?.status === 'pending' && this.needsApproval(item)) return;
    if (this.promote({ ...card, confirmations: Math.max(card.confirmations, rows.length) })) {
      for (const item of this.pending(card.workspaceHash))
        if (item.kind === 'immunity_card' && (item.id === card.id || item.payload.cardId === card.id))
          this.memory.resolve(item, 'accepted');
    }
  }

  // Older cards have retry counts but no independent run IDs. Rebuild evidence
  // only on explicit reconciliation, from completed, non-superseded main runs.
  private recoverLegacyEvidence(card: ImmunityCard, item: EvolutionInboxItem) {
    if (!item.sourceSessionId || !card.errorPattern || card.workspaceHash !== item.workspaceHash ||
        this.classifyCard(card) !== 'insufficient_evidence') return;
    const workspace = this.db.prepare('SELECT workspace_dir FROM sessions WHERE id=?').get(item.sourceSessionId)?.workspace_dir;
    const privacy = this.memory.getPrivacySettings();
    if (!learningAllowed(privacy, card.workspaceHash)) return;
    if (typeof workspace !== 'string' || resolveProjectIdentity(workspace).projectId !== card.workspaceHash) return;
    const rows = this.db.prepare(`SELECT i.run_id,i.status,i.args_json,i.failure_class,i.error
      FROM runs r JOIN tool_invocations i ON i.run_id=r.id AND i.session_id=r.session_id
      JOIN sessions s ON s.id=r.session_id LEFT JOIN turns t ON t.id=i.turn_id
      WHERE r.workspace_dir=? AND s.workspace_dir=? AND r.status='completed' AND i.tool_name=?
        AND (i.branch_id IS NULL OR i.branch_id='main') AND t.superseded_by IS NULL
        AND (i.evidence_json IS NULL OR json_extract(i.evidence_json,'$.outcome')=
          CASE i.status WHEN 'error' THEN 'confirmed_failure' ELSE 'confirmed_success' END)
      ORDER BY i.run_id,i.started_at,i.rowid`).iterate(workspace, workspace, card.toolName);
    const recovered = new Set<string>();
    let failed: { run: string; input: string } | undefined;
    for (const row of rows) {
      let args;
      try { args = JSON.parse(String(row.args_json)); }
      catch { failed = undefined; continue; } // Truncated historical arguments cannot prove recovery.
      const input = card.commandPrefix ? String(args?.command ?? '').trim() :
        card.toolName + '(' + JSON.stringify(args) + ')';
      const run = String(row.run_id);
      if (row.status === 'error') {
        failed = row.failure_class === card.failureClass && normalizeErrorSignature(String(row.error)) === card.errorPattern &&
          (!card.commandPrefix || card.commandPrefix === input) && !isPermissionAdjacentInstruction(input)
          ? { run, input } : undefined;
      } else if (row.status === 'done' && failed?.run === run) {
        if (card.commandPrefix && commandFamily(input) !== commandFamily(card.commandPrefix)) continue;
        if (input !== failed.input && input === card.recommendedFix) recovered.add(run);
        failed = undefined;
      }
    }
    const key = fingerprint(card);
    for (const run of recovered) {
      this.db.prepare('INSERT OR IGNORE INTO immunity_recoveries VALUES(?,?,?,0)').run(card.id, key, run);
      if (!this.db.prepare('SELECT 1 FROM immunity_recoveries WHERE card_id=? AND fingerprint=? AND run_id=?')
        .get(card.id, key, run)) throw new Error('Historical evidence missing');
    }
    if (recovered.size > card.confirmations) {
      card.confirmations = recovered.size;
      this.saveVerifiedCard(card);
    }
  }

  private needsApproval(item: EvolutionInboxItem) {
    if (item.kind === 'preset_script' || item.payload.type === 'conflict' ||
        item.payload.executable || item.payload.mutating || item.payload.sourceCode ||
        isPermissionAdjacentInstruction([item.title, item.summary, JSON.stringify(item.payload)].join('\n'))) return true;
    if (item.kind === 'immunity_card') {
      const card = this.getImmunityCard(item.id);
      return card?.status === 'candidate' && this.classifyCard(card) === 'approval_required';
    }
    const candidate = this.getCrystallizationCandidate(item.id);
    if (candidate) return candidate.status === 'proposed' && (candidate.recommendedForm !== 'skill' ||
      classifyEvolutionProposal({ kind: 'advisory_sop', content: candidate.title,
        toolSequence: candidate.toolSequence }) === 'approval_required');
    return !!item.payload.recommendedForm && item.payload.recommendedForm !== 'advisory_sop';
  }

  reconcilePendingInbox(workspaceHash?: string) {
    return this.memory.transaction(() => {
      const seen = new Set<string>();
      let archivedCount = 0;
      let activatedCount = 0;
      for (const item of this.pending(workspaceHash)) {
        const card = item.kind === 'immunity_card' ? this.getImmunityCard(item.id) : undefined;
        const candidate = this.getCrystallizationCandidate(item.id);
        const approval = this.needsApproval(item);
        const key = JSON.stringify([item.workspaceHash, item.kind, approval, card ? fingerprint(card) :
          candidate?.fingerprint ?? [item.payload.content ?? item.summary, item.payload.cwd, item.payload.command,
            item.payload.scope, item.payload.sourceCode, item.payload.toolSequence, item.payload.executable, item.payload.mutating,
            item.payload.type, item.payload.recommendedForm, item.payload.type === 'conflict' ? item.payload : null]]);
        const duplicate = seen.has(key);
        const obsolete = (item.kind === 'immunity_card' && (!card || card.status !== 'candidate' ||
          !!(card.expiresAt && Date.parse(card.expiresAt) <= Date.now()))) ||
          (candidate && candidate.status !== 'proposed');
        if (!obsolete) seen.add(key);
        if (!duplicate && !obsolete && approval) continue;
        if (!duplicate && !obsolete && card) this.recoverLegacyEvidence(card, item);
        const activated = !duplicate && !obsolete && card && card.workspaceHash === item.workspaceHash && this.promote(card);
        if (activated) activatedCount++;
        const reason = duplicate ? 'Duplicate proposal' : obsolete ? 'Obsolete proposal' :
          activated ? 'Activated from recovery evidence' : 'Retained as database evidence only';
        this.memory.resolve({ ...item, payload: { ...item.payload, reconciliationReason: reason } },
          activated || card?.status === 'active' ? 'accepted' : 'dismissed');
        if (!activated && card?.status !== 'active') archivedCount++;
        this.recordDecision(item.workspaceHash, item.id, 'inbox', 'reconciled', reason);
      }
      const remaining = this.pending(workspaceHash);
      if (remaining.some(item => !this.needsApproval(item))) throw new Error('Unresolved advisory');
      return { archivedCount, autoActivatedCount: activatedCount, pendingHumanApprovalCount: remaining.length };
    });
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
      .prepare(`SELECT * FROM immunity_cards ${where} ORDER BY confidence DESC, updated_at DESC`)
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
      .prepare(`SELECT * FROM crystallization_candidates ${where} ORDER BY updated_at DESC`)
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
