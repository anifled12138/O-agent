import type { DatabaseSync } from 'node:sqlite';
import { isDeepStrictEqual } from 'node:util';
import type { ChatSession, HarnessStore, PlanStep, StoredCheckpoint } from './store.js';

export interface DagNode extends Omit<PlanStep, 'status' | 'revision'> {
  sessionId: string;
  status: 'pending' | 'running' | 'done' | 'failed' | 'interrupted' | 'skipped' | 'invalidated';
  dependsOn: string[];
  attemptCount: number;
  startedAt?: string;
  endedAt?: string;
  durationMs?: number;
  artifacts: string[];
  updatedAt: string;
}

export interface DagTransition {
  status: DagNode['status'];
  revision?: number;
  summary?: string;
  failureReason?: string;
  checkpoint?: StoredCheckpoint;
  artifacts?: string[];
  invalidated?: Set<string>;
}

function fromPlan(session: ChatSession, step: PlanStep): DagNode {
  return {
    sessionId: session.id, id: step.id, title: step.title, goal: step.goal,
    dependsOn: step.dependsOn ?? [], status: step.status === 'in_progress' ? 'running' : step.status,
    attemptCount: 0, startedAt: undefined, endedAt: undefined, durationMs: undefined,
    summary: step.summary, failureReason: step.failureReason,
    checkpointId: step.checkpointId, artifacts: [], updatedAt: step.updatedAt ?? session.updatedAt,
  };
}

function transition(node: DagNode, change: DagTransition, updatedAt: string): DagNode {
  const { status, summary, failureReason, checkpoint } = change;
  const starting = status === 'running';
  const ending = node.status === 'running' && !starting;
  const startedAt = starting ? updatedAt : ending ? node.startedAt : undefined;
  const endedAt = ending || status === 'skipped' ? updatedAt : undefined;
  return {
    ...node, status, summary, failureReason, checkpointId: checkpoint?.id,
    attemptCount: node.attemptCount + Number(starting), startedAt, endedAt,
    durationMs: startedAt && endedAt ? Math.max(0, Date.parse(endedAt) - Date.parse(startedAt)) : undefined,
    artifacts: change.artifacts ?? (ending ? node.artifacts : []), updatedAt,
  };
}

export class DagStore {
  constructor(private readonly db: DatabaseSync, private readonly store: HarnessStore) {}

  listDagNodes(sessionId: string): DagNode[] {
    return this.db.prepare('SELECT * FROM dag_node_runs WHERE session_id = ? ORDER BY rowid').all(sessionId)
      .map(row => ({
        sessionId, id: String(row.node_id), title: String(row.title), goal: row.goal == null ? undefined : String(row.goal),
        dependsOn: JSON.parse(String(row.depends_on_json)), status: row.status as DagNode['status'],
        attemptCount: Number(row.attempt_count), startedAt: row.started_at == null ? undefined : String(row.started_at),
        endedAt: row.ended_at == null ? undefined : String(row.ended_at),
        durationMs: row.duration_ms == null ? undefined : Number(row.duration_ms),
        summary: row.summary == null ? undefined : String(row.summary),
        failureReason: row.failure_reason == null ? undefined : String(row.failure_reason),
        checkpointId: row.checkpoint_id == null ? undefined : String(row.checkpoint_id),
        artifacts: JSON.parse(String(row.artifacts_json)), updatedAt: String(row.updated_at),
      }));
  }

  graph(session: ChatSession, rows = this.listDagNodes(session.id)) {
    const nodes = rows.length ? rows : session.planSteps.map(step => fromPlan(session, step));
    const edges = nodes.flatMap(node => node.dependsOn.map(from => ({ from, to: node.id })));
    const updatedAt = nodes.reduce((last, node) => node.updatedAt > last ? node.updatedAt : last, '');
    return { sessionId: session.id, nodes, edges, updatedAt: updatedAt || session.updatedAt };
  }

  private upsert(node: DagNode) {
    this.db.prepare(`INSERT INTO dag_node_runs (
      session_id, node_id, title, goal, depends_on_json, status, attempt_count, started_at, ended_at,
      duration_ms, summary, failure_reason, checkpoint_id, artifacts_json, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(session_id, node_id) DO UPDATE SET
      title=excluded.title, goal=excluded.goal, depends_on_json=excluded.depends_on_json, status=excluded.status,
      attempt_count=excluded.attempt_count, started_at=excluded.started_at, ended_at=excluded.ended_at,
      duration_ms=excluded.duration_ms, summary=excluded.summary, failure_reason=excluded.failure_reason,
      checkpoint_id=excluded.checkpoint_id, artifacts_json=excluded.artifacts_json, updated_at=excluded.updated_at`)
      .run(node.sessionId, node.id, node.title, node.goal ?? null, JSON.stringify(node.dependsOn),
        node.status, node.attemptCount, node.startedAt ?? null, node.endedAt ?? null, node.durationMs ?? null,
        node.summary ?? null, node.failureReason ?? null, node.checkpointId ?? null,
        JSON.stringify(node.artifacts), node.updatedAt);
  }

  apply(session: ChatSession, id: string, change: DagTransition) {
    return this.store.withSessionWrite(() => {
      const current = this.store.getSession(session.id);
      if (!current || !isDeepStrictEqual(current.planSteps, session.planSteps))
        throw new Error('DAG plan changed during execution');
      const rows = this.listDagNodes(session.id);
      const previous = new Map(rows.map(node => [node.id, node]));
      const updatedAt = new Date().toISOString();
      const expected: DagNode[] = [];
      const steps = current.planSteps.map(step => {
        const before = previous.get(step.id) ?? fromPlan(current, step);
        const patch = step.id === id ? change : change.invalidated?.has(step.id)
          ? { status: 'invalidated' as const } : undefined;
        const node = patch ? transition(before, patch, updatedAt) : before;
        expected.push(node);
        if (patch || !previous.has(step.id)) this.upsert(node);
        if (!patch) return step;
        // The session JSON keeps the established in_progress spelling for live streams.
        return { ...step, status: node.status === 'running' ? 'in_progress' : node.status,
          revision: patch.revision ?? step.revision, summary: node.summary, failureReason: node.failureReason,
          checkpointId: node.checkpointId, updatedAt };
      });
      if (!steps.some(step => step.id === id)) throw new Error('Missing DAG node');
      if (change.checkpoint) {
        this.store.saveCheckpoint(change.checkpoint);
        if (!isDeepStrictEqual(this.store.getCheckpoint(change.checkpoint.id), change.checkpoint))
          throw new Error('DAG checkpoint readback failed');
      }
      const json = JSON.stringify(steps);
      this.db.prepare('UPDATE sessions SET plan_steps_json = ?, updated_at = ? WHERE id = ?')
        .run(json, updatedAt, session.id);
      const saved = this.store.getSession(session.id);
      if (!saved || JSON.stringify(saved.planSteps) !== json) throw new Error('DAG plan readback failed');
      const nodes = this.listDagNodes(session.id);
      if (!isDeepStrictEqual(expected, nodes))
        throw new Error('DAG node readback failed');
      return { session: saved, nodes };
    });
  }

  // RuntimeStore has already released dead owners and retained foreign live leases.
  recoverInterruptedDagNodes() {
    return this.store.withSessionWrite(() => {
      const running = this.db.prepare(`SELECT session_id, node_id FROM dag_node_runs
        WHERE status='running' AND NOT EXISTS (
          SELECT 1 FROM run_leases WHERE session_id=dag_node_runs.session_id
        )`).all();
      for (const row of running) {
        const session = this.store.getSession(String(row.session_id));
        if (!session) throw new Error('Missing DAG session during recovery');
        this.apply(session, String(row.node_id), { status: 'interrupted', failureReason: '执行进程中断，可继续运行' });
      }
      return running.length;
    });
  }
}
