import type { DatabaseSync } from 'node:sqlite';
import { computeDigest, computePrefixHash, type EventEnvelope, type EventKind, type ModelUsage } from '@harness/protocol';

export class EventsStore {
  constructor(private readonly db: DatabaseSync) {}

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
        continue; // Malformed usage cannot contribute to token totals.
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
}
