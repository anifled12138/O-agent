import { realpathSync } from 'node:fs';
import { rewriteWorkspace } from './step-graph.js';
import type { PlanStep } from './store.js';
import { computeDigest } from '@harness/protocol';
import type { TurnLease, CapabilityExecutionContext } from '@harness/kernel';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { type WorkspaceManifest, type StepEvidence, recordStep, WorkspaceCAS } from '@harness/dag';

interface RewriteIntent {
  session: string;
  invocation: string;
  root: string;
  before: string;
  target: WorkspaceManifest;
  retained: StepEvidence[];
  steps: PlanStep[];
  invalid: string[];
}

// A pending intent survives a crash. Never replay an uncertain external operation.
export class WorkspaceStore {
  constructor(
    private readonly db: DatabaseSync,
    readonly cas: WorkspaceCAS,
    private readonly commitPlan?: (intent: RewriteIntent) => void,
  ) {
    db.exec(`CREATE TABLE IF NOT EXISTS workspace_manifests (digest TEXT PRIMARY KEY, body TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS rewrite_intents (session TEXT PRIMARY KEY, body TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS workspace_rebases (seq INTEGER PRIMARY KEY, retained TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS workspace_effects (
      seq INTEGER PRIMARY KEY, session TEXT NOT NULL, invocation TEXT NOT NULL,
      workspace TEXT, step TEXT NOT NULL, before_json TEXT NOT NULL, after_json TEXT, evidence_json TEXT,
      UNIQUE(session,invocation));
      CREATE UNIQUE INDEX IF NOT EXISTS workspace_writer ON workspace_effects(workspace) WHERE after_json IS NULL;
      CREATE UNIQUE INDEX IF NOT EXISTS workspace_one_pending ON workspace_effects(session) WHERE after_json IS NULL`);
  }

  private saveManifest(manifest: WorkspaceManifest) {
    const digest = computeDigest(manifest);
    this.db
      .prepare('INSERT OR IGNORE INTO workspace_manifests VALUES(?,?)')
      .run(digest, JSON.stringify(manifest));
    return digest;
  }

  private loadManifest(digest: unknown): WorkspaceManifest {
    const row = this.db.prepare('SELECT body FROM workspace_manifests WHERE digest=?').get(String(digest));
    if (!row) throw new Error('Missing manifest');
    const data = JSON.parse(String(row.body));
    if (computeDigest(data) !== digest) throw new Error('Corrupt manifest');
    return data;
  }

  retainedHistory(session: string): StepEvidence[] {
    const rows = this.db.prepare(`SELECT w.evidence_json,r.retained FROM workspace_effects w
      LEFT JOIN workspace_rebases r USING(seq) WHERE session=? ORDER BY seq`).all(session);
    let history: StepEvidence[] = [];
    for (const row of rows) {
      if (row.retained) history = JSON.parse(String(row.retained));
      else if (row.evidence_json) history.push(JSON.parse(String(row.evidence_json)));
      else throw new Error('Missing or uncertain workspace head');
    }
    return history;
  }

  async rewrite(
    session: string,
    invocation: string,
    root: string,
    steps: PlanStep[],
    targetStepId: string,
    instruction: string,
    keepTarget = false,
    validateBeforeApply?: () => void,
  ) {
    const last = this.db.prepare('SELECT after_json FROM workspace_effects WHERE session=? ORDER BY seq DESC LIMIT 1').get(session);
    if (!last?.after_json) throw new Error('Missing or uncertain workspace head');
    const head = this.loadManifest(last.after_json);
    const history = this.retainedHistory(session);
    const live = await this.cas.capture(root, true);
    if (live.captureStatus !== 'complete' || live.workspaceTreeHash !== head.workspaceTreeHash)
      throw new Error('Workspace conflict before rewrite');
    let intent: RewriteIntent | undefined;
    try {
      const result = await rewriteWorkspace({
        root, cas: this.cas, head, history, steps, targetStepId, instruction, keepTarget,
        beforeApply: (target, retained, updated, invalid) => {
          validateBeforeApply?.();
          const pending = { session, invocation, root, before: head.workspaceTreeHash, target, retained, steps: updated, invalid };
          this.atomicRewrite(() => {
            this.begin(session, invocation, targetStepId, head, root);
            this.db.prepare('INSERT INTO rewrite_intents VALUES (?,?)').run(session, JSON.stringify(pending));
          });
          intent = pending;
        },
      });
      this.commitRewrite(intent!);
      return result;
    } catch (error) {
      // Only discard an intent when the filesystem still matches the verified preimage.
      if (intent) await this.reconcileRewrite(intent, false);
      throw error;
    }
  }

  private atomicRewrite(fn: () => void) {
    this.db.exec('SAVEPOINT record_rewrite');
    try {
      fn();
      this.db.exec('RELEASE record_rewrite');
    } catch (e) {
      this.db.exec('ROLLBACK TO record_rewrite; RELEASE record_rewrite');
      throw e;
    }
  }

  private commitRewrite(intent: RewriteIntent) {
    const { session, invocation, target, retained } = intent;
    this.atomicRewrite(() => {
      this.finish(session, invocation, target, []);
      this.db.prepare('INSERT INTO workspace_rebases SELECT seq,? FROM workspace_effects WHERE session=? AND invocation=?')
        .run(JSON.stringify(retained), session, invocation);
      this.commitPlan?.(intent);
      this.db.prepare('DELETE FROM rewrite_intents WHERE session=?').run(session);
    });
  }

  private async reconcileRewrite(intent: RewriteIntent, resume: boolean) {
    const live = await this.cas.capture(intent.root, true);
    if (live.captureStatus !== 'complete') return;
    if (live.workspaceTreeHash === intent.before) {
      this.atomicRewrite(() => {
        this.db.prepare('DELETE FROM workspace_effects WHERE session=? AND invocation=? AND after_json IS NULL')
          .run(intent.session, intent.invocation);
        this.db.prepare('DELETE FROM rewrite_intents WHERE session=?').run(intent.session);
      });
    } else if (resume && live.workspaceTreeHash === intent.target.workspaceTreeHash) {
      this.commitRewrite(intent);
    }
  }

  async resumeRewrites() {
    for (const row of this.db.prepare('SELECT body FROM rewrite_intents').all()) {
      await this.reconcileRewrite(JSON.parse(String(row.body)), true);
    }
  }

  assertNoRewrite(session: string) {
    if (this.db.prepare('SELECT 1 FROM rewrite_intents WHERE session=?').get(session))
      throw new Error('Workspace conflict or pending rewrite. Check files and restart to reconcile.');
  }

  /** A single writer per workspace. Reconcile uncertain rows before admitting new work. */
  async invoke(
    lease: TurnLease,
    step: string,
    tool: string,
    args: Record<string, unknown>,
    ctx: Omit<CapabilityExecutionContext, 'epoch'> & { sessionId: string },
  ) {
    return this.trackFile(ctx, step, (record) =>
      lease.invoke(tool, args, {
        ...ctx,
        onAccess: (kind, file) => {
          record(kind, file);
          ctx.onAccess?.(kind, file);
        },
      }),
    );
  }

  async trackFile<T extends { output: unknown }>(
    { sessionId, toolCallId, workspaceDir }: { sessionId: string; toolCallId: string; workspaceDir: string },
    step: string,
    execute: (record: NonNullable<CapabilityExecutionContext['onAccess']>) => Promise<T>,
    recordChanges?: (effects: StepEvidence['effects']) => void,
    signal?: AbortSignal,
  ) {
    const before = await this.cas.capture(workspaceDir);
    signal?.throwIfAborted();
    const reads = new Set<string>();
    const writes = new Set<string>();
    this.begin(sessionId, toolCallId, step, before, workspaceDir);
    let result: T;
    try {
      result = await execute((kind, file) => {
        (kind === 'read' ? reads : writes).add(path.posix.normalize(file.replaceAll('\\', '/')));
      });
    } catch (err) {
      // A rejected edit or missing file is recoverable only with a proven unchanged tree.
      const after = await this.cas.capture(workspaceDir);
      if (after.captureStatus === 'complete' && after.workspaceTreeHash === before.workspaceTreeHash) {
        this.finish(sessionId, toolCallId, after, reads);
      }
      throw err;
    }
    const after = await this.cas.capture(workspaceDir);
    const changes = recordStep(step, before, after, reads);
    const digest = (result.output as { digest?: unknown } | null)?.digest;
    if (changes.writes.some((file) => !writes.has(file)))
      throw new Error('Unattributed workspace change, reconciliation required');
    if (
      typeof digest === 'string' &&
      changes.writes.some((p) => 'sha256:' + after.files[p] !== digest)
    )
      throw new Error('Written file changed before capture, reconciliation required');
    const evidence = this.finish(sessionId, toolCallId, after, reads);
    recordChanges?.(evidence.effects);
    return result;
  }

  begin(session: string, invocation: string, step: string, before: WorkspaceManifest, root?: string) {
    const real = root ? realpathSync(root) : null;
    const workspace = process.platform === 'win32' ? (real?.toLowerCase() ?? null) : real;
    if (before.captureStatus !== 'complete') throw new Error('Incomplete preimage');
    const latest = this.db
      .prepare('SELECT after_json FROM workspace_effects WHERE session=? ORDER BY seq DESC LIMIT 1')
      .get(session);
    if (
      latest &&
      (!latest.after_json ||
        this.loadManifest(latest.after_json).workspaceTreeHash !== before.workspaceTreeHash)
    )
      throw new Error('Workspace conflict or pending operation');
    this.db
      .prepare(
        'INSERT INTO workspace_effects(session,invocation,step,before_json,workspace) VALUES(?,?,?,?,?)',
      )
      .run(session, invocation, step, this.saveManifest(before), workspace);
  }

  finish(session: string, invocation: string, after: WorkspaceManifest, reads: Iterable<string>,
    completeness?: StepEvidence['readCompleteness']) {
    const row = this.db
      .prepare('SELECT * FROM workspace_effects WHERE session=? AND invocation=? AND after_json IS NULL')
      .get(session, invocation);
    if (!row) throw new Error('Missing pending invocation');
    const evidence = recordStep(String(row.step), this.loadManifest(row.before_json), after, reads);
    if (completeness) evidence.readCompleteness = completeness;
    const result = this.db
      .prepare(
        'UPDATE workspace_effects SET after_json=?, evidence_json=? WHERE seq=? AND after_json IS NULL',
      )
      .run(this.saveManifest(after), JSON.stringify(evidence), row.seq);
    if (!result.changes) throw new Error('Concurrent completion');
    return evidence;
  }

  history(session: string) {
    return this.db
      .prepare('SELECT * FROM workspace_effects WHERE session=? ORDER BY seq')
      .all(session)
      .map((r) => ({
        invocation: String(r.invocation),
        stepId: String(r.step),
        state: r.after_json ? 'recorded' : 'uncertain',
        before: this.loadManifest(r.before_json),
        after: r.after_json ? this.loadManifest(r.after_json) : undefined,
        evidence: r.evidence_json ? (JSON.parse(String(r.evidence_json)) as StepEvidence) : undefined,
      }));
  }
}
