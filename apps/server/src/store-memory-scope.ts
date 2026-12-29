import type { RecallMemoryRequest } from '@harness/protocol';
import type { MemoryContext, StoredMemory } from './store-memory.js';

export function decodeCard(row: Record<string, unknown>): StoredMemory {
  const card: StoredMemory = JSON.parse(String(row.data));
  card.needsReverification = row.needs_reverification === 1;
  return card;
}

// All access paths (including linked cards) use the same scope predicate.
export function visibility(ctx: MemoryContext) {
  return {
    sql: `(scope='user' OR (scope='project' AND project_id=?)
      OR (scope='workspace' AND workspace_id=? AND (project_id IS NULL OR project_id=?))
      OR (scope='session' AND session_id=? AND (workspace_id IS NULL OR workspace_id=?)
        AND (project_id IS NULL OR project_id=?)))`,
    args: [ctx.projectId ?? null, ctx.workspaceId ?? null, ctx.projectId ?? null,
      ctx.sessionId ?? null, ctx.workspaceId ?? null, ctx.projectId ?? null],
  };
}

// Shared by recall, conflict detection and export, including the exclusive end of validity.
export function effectiveAt(when: string, includeCandidates = false) {
  return {
    sql: `${includeCandidates ? "status IN ('active','candidate')" : "status='active'"} AND json_extract(data,'$.enabled')=1 AND invalidated_at IS NULL
      AND superseded_by IS NULL AND recorded_at<=? AND valid_from<=? AND (valid_to IS NULL OR valid_to>?)`,
    args: [when, when, when],
  };
}

export function recallFilter({ scope, mode, asOf, ids }: RecallMemoryRequest, ctx: MemoryContext, now: number) {
  const filter = visibility(ctx);
  if (scope) {
    filter.sql += ' AND scope=?';
    filter.args.push(scope);
  }
  if (mode === 'history') {
    filter.sql += asOf ? " AND status IN ('active','archived')" : " AND status='archived'";
    if (asOf) {
      const when = new Date(asOf).toISOString();
      filter.sql += ' AND valid_from<=? AND (valid_to IS NULL OR valid_to>?)';
      filter.args.push(when, when);
    }
  } else {
    const active = effectiveAt(new Date(now).toISOString());
    filter.sql += ' AND ' + active.sql;
    filter.args.push(...active.args);
  }
  if (ids?.length && mode !== 'search') {
    filter.sql += ' AND id IN (SELECT value FROM json_each(?))';
    filter.args.push(JSON.stringify(ids));
  }
  return filter;
}
