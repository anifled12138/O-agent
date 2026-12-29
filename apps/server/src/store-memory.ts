import type { DatabaseSync } from 'node:sqlite';
import { newId, type EvolutionInboxItem, type MemoryRecord } from '@harness/protocol';
import { decayReason } from '@harness/wiki';

export interface StoredMemory extends MemoryRecord {
  version: number;
  lastHitAt?: string;
  counterexamples: number;
  staleReason?: 'counterexamples' | 'idle';
}
type Draft = Pick<MemoryRecord, 'scope' | 'workspaceHash' | 'sessionId' | 'title' | 'content' | 'tags' | 'enabled'>;
type Proposal = Omit<EvolutionInboxItem, 'createdAt' | 'status'>;

function decode<T>(row: { [key: string]: unknown }): T {
  return JSON.parse(String(row.data)) as T;
}

export class MemoryStore {
  constructor(public readonly db: DatabaseSync) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS memories (
        id TEXT PRIMARY KEY, data TEXT NOT NULL,
        workspace_hash TEXT AS (json_extract(data,'$.workspaceHash')),
        session_id TEXT AS (json_extract(data,'$.sessionId')) REFERENCES sessions(id) ON DELETE CASCADE
      );
      CREATE INDEX IF NOT EXISTS memories_by_context ON memories(workspace_hash,session_id);
      CREATE TABLE IF NOT EXISTS memory_versions (
        memory_id TEXT REFERENCES memories(id) ON DELETE CASCADE,
        version INTEGER NOT NULL, data TEXT NOT NULL, PRIMARY KEY(memory_id,version)
      );
      CREATE TABLE IF NOT EXISTS evolution_inbox (
        id TEXT PRIMARY KEY, data TEXT NOT NULL,
        workspace_hash TEXT AS (json_extract(data,'$.workspaceHash')),
        status TEXT AS (json_extract(data,'$.status'))
      );
      CREATE INDEX IF NOT EXISTS inbox_by_context ON evolution_inbox(workspace_hash,status);
    `);
  }

  // Synchronous savepoints compose with the existing store and never span an await.
  transaction<T>(fn: () => T): T {
    this.db.exec('SAVEPOINT memory_write');
    try {
      const result = fn();
      this.db.exec('RELEASE memory_write');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK TO memory_write; RELEASE memory_write');
      throw error;
    }
  }

  get(id: string) {
    const row = this.db.prepare('SELECT data FROM memories WHERE id=?').get(id);
    return row && decode<StoredMemory>(row);
  }

  list(workspaceHash?: string, sessionId?: string, now = Date.now()) {
    const rows = workspaceHash
      ? this.db.prepare(`SELECT data FROM memories WHERE workspace_hash IS NULL
          OR (workspace_hash=? AND (session_id IS NULL OR session_id=?)) ORDER BY rowid DESC`)
        .all(workspaceHash, sessionId ?? null)
      : this.db.prepare('SELECT data FROM memories ORDER BY rowid DESC').all();
    return rows.map(row => this.govern(decode<StoredMemory>(row), now));
  }

  create(draft: Draft, approved?: EvolutionInboxItem) {
    const now = new Date().toISOString();
    return this.revise({
      ...draft, id: newId('mem'), source: approved ? 'auto_distilled' : 'manual',
      confidence: approved ? Math.max(0.8, approved.confidence) : 1,
      version: 1, hits: 0, counterexamples: 0, createdAt: now, updatedAt: now,
    });
  }

  edit(record: StoredMemory, changes: Partial<Pick<Draft, 'title' | 'content' | 'enabled' | 'tags'>>) {
    const revised = { ...record, ...changes };
    if ((changes.enabled === true && !record.enabled) ||
        (changes.content !== undefined && changes.content !== record.content)) {
      revised.counterexamples = 0;
      revised.staleReason = undefined;
      revised.confidence = 1;
      revised.hits = 0;
      revised.lastHitAt = undefined;
    }
    return this.revise({ ...revised, version: record.version + 1, updatedAt: new Date().toISOString() });
  }

  private revise(record: StoredMemory) {
    return this.transaction(() => {
      const data = JSON.stringify(record);
      this.db.prepare('INSERT INTO memories(id,data) VALUES(?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data')
        .run(record.id, data);
      this.db.prepare('INSERT INTO memory_versions VALUES(?,?,?)').run(record.id, record.version, data);
      const saved = this.get(record.id);
      if (!saved || saved.version !== record.version) throw new Error('记忆版本校验失败');
      return saved;
    });
  }

  history(id: string) {
    return this.db.prepare('SELECT data FROM memory_versions WHERE memory_id=? ORDER BY version DESC')
      .all(id).map(decode<StoredMemory>);
  }

  delete(id: string) {
    return this.transaction(() => {
      this.db.prepare('DELETE FROM memories WHERE id=?').run(id);
      if (this.get(id) || this.history(id).length) throw new Error('删除记忆失败');
    });
  }

  hit(ids: string[]) {
    const update = this.db.prepare(`UPDATE memories SET data=json_set(data,'$.hits',json_extract(data,'$.hits')+1,
      '$.lastHitAt',?) WHERE id=? AND json_extract(data,'$.enabled')=1`);
    this.transaction(() => {
      for (const id of ids) {
        if (!update.run(new Date().toISOString(), id).changes) throw new Error('记忆已失效');
      }
    });
  }

  counterexample(record: StoredMemory) {
    const next = { ...record, counterexamples: record.counterexamples + 1,
      confidence: Math.max(0, record.confidence - 0.25) };
    return this.transaction(() => {
      this.db.prepare('UPDATE memories SET data=? WHERE id=?').run(JSON.stringify(next), record.id);
      return this.govern(this.get(record.id)!, Date.now());
    });
  }

  private govern(record: StoredMemory, now: number) {
    const staleReason = decayReason(record, record.lastHitAt, record.counterexamples, now);
    if (!record.enabled || !staleReason) return record;
    return this.revise({ ...record, enabled: false, staleReason, version: record.version + 1,
      updatedAt: new Date(now).toISOString() });
  }

  propose(proposal: Proposal) {
    const item: EvolutionInboxItem = { ...proposal, status: 'pending', createdAt: new Date().toISOString() };
    this.db.prepare('INSERT INTO evolution_inbox(id,data) VALUES(?,?) ON CONFLICT(id) DO NOTHING')
      .run(item.id, JSON.stringify(item));
    const saved = this.item(item.id);
    if (!saved) throw new Error('候选未保存');
    return saved;
  }

  item(id: string) {
    const row = this.db.prepare('SELECT data FROM evolution_inbox WHERE id=?').get(id);
    return row && decode<EvolutionInboxItem>(row);
  }

  inbox(workspaceHash?: string, status?: string, now = Date.now()) {
    // The protocol keeps decisions explicit. Flag neglected proposals without deciding for the user.
    this.db.prepare(`UPDATE evolution_inbox SET data=json_set(data,'$.payload.staleReason','idle')
      WHERE status='pending' AND (? IS NULL OR workspace_hash=?)
        AND json_extract(data,'$.payload.staleReason') IS NULL
        AND json_extract(data,'$.createdAt')<=?`)
      .run(workspaceHash ?? null, workspaceHash ?? null, new Date(now - 30 * 86_400_000).toISOString());
    return this.db.prepare(`SELECT data FROM evolution_inbox WHERE (? IS NULL OR workspace_hash=?)
      AND (? IS NULL OR status=?) ORDER BY rowid DESC`)
      .all(workspaceHash ?? null, workspaceHash ?? null, status ?? null, status ?? null).map(decode<EvolutionInboxItem>);
  }

  resolve(item: EvolutionInboxItem, status: 'accepted' | 'dismissed') {
    const data = JSON.stringify({ ...item, status, resolvedAt: new Date().toISOString() });
    const changed = this.db.prepare("UPDATE evolution_inbox SET data=? WHERE id=? AND status='pending'").run(data, item.id);
    const saved = this.item(item.id);
    if (!changed.changes || saved?.status !== status) throw new Error('该候选已处理');
    return saved;
  }

  // The legacy candidate listing is capped at 100 rows. A scan must still respect older decisions.
  candidateId(workspaceHash: string, fingerprint: string) {
    const row = this.db.prepare('SELECT id FROM crystallization_candidates WHERE workspace_hash=? AND fingerprint=?')
      .get(workspaceHash, fingerprint);
    return row && String(row.id);
  }

  // Runtime uses explicit 'main' as well as historical NULL. Never mix workspace histories.
  successfulTraces(workspaceDir: string) {
    const rows = this.db.prepare(`SELECT i.run_id, i.tool_name, i.args_json,
        json_extract(i.evidence_json,'$.modelTokensShare') AS share
      FROM tool_invocations i JOIN runs r ON r.id=i.run_id AND r.session_id=i.session_id
      JOIN sessions s ON s.id=i.session_id LEFT JOIN turns t ON t.id=i.turn_id
      LEFT JOIN branches b ON b.id=i.branch_id AND b.session_id=i.session_id
      WHERE r.workspace_dir=? AND s.workspace_dir=? AND r.status='completed' AND i.status='done'
        AND (i.branch_id IS NULL OR i.branch_id='main' OR b.status='committed')
        AND t.superseded_by IS NULL
        AND (i.evidence_json IS NULL OR json_extract(i.evidence_json,'$.outcome')='confirmed_success')
      ORDER BY i.started_at DESC,i.rowid DESC LIMIT 500`).all(workspaceDir, workspaceDir);
    return rows.reverse().map(r => ({ runId: String(r.run_id), toolName: String(r.tool_name),
      argsJson: String(r.args_json), modelTokensShare: Number(r.share) || undefined }));
  }

  excludedTurns(runId: string) {
    return new Set(this.db.prepare('SELECT id FROM turns WHERE run_id=? AND superseded_by IS NOT NULL')
      .all(runId).map(r => String(r.id)));
  }
}
