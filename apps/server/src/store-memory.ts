import type { DatabaseSync } from 'node:sqlite';
import { applies, policyTags, probe, type Policy } from './interaction-policy.js';
import { newId, type EvolutionInboxItem, type MemoryRecord, type MemoryCard, type MemoryLink,
  type MemoryDetail, type RecallMemoryRequest, type RecallMemoryResult } from '@harness/protocol';
import { decayReason, memoryQueryTerms, parseRecallRequest, redactMemory,
  MemoryInputError } from '@harness/wiki';
import { decodeCard, effectiveAt, recallFilter, visibility } from './store-memory-scope.js';
import { consolidateCards, flagChangedFacts } from './store-memory-consolidation.js';
import { candidates, fuseRanks, indexMemory, migrateEmbeddings, providerScores, localScores, visibleCards,
  type Candidate,
  type EmbeddingProvider } from './store-memory-hybrid.js';
import type { ExperienceNote } from './store.js';

export type StoredMemory = MemoryRecord & MemoryCard & {
  version: number;
  inference?: { model: string; sources?: { sessionId: string; model: string; messageId: string; projectId: string }[]; messageIds: string[]; quoteDigests: string[]; policy?: Policy };
  needsReverification?: boolean;
  evidenceFiles?: string[];
  lastHitAt?: string;
  staleReason?: 'counterexamples' | 'idle';
};
export type MemoryContext = { projectId?: string; workspaceId?: string; sessionId?: string; workspaceHash?: string };
export interface MemoryPrivacySettings {
  autoLearnPaused: boolean;
  isolatedProjectIds: string[];
  updatedAt: string;
}
type PrivacyPatch = Partial<Omit<MemoryPrivacySettings, 'updatedAt'>>;

function validatePrivacy(patch: PrivacyPatch) {
  if (Object.keys(patch).some(key => key !== 'autoLearnPaused' && key !== 'isolatedProjectIds'))
    throw new MemoryInputError('未知的隐私设置');
  if ('autoLearnPaused' in patch && typeof patch.autoLearnPaused !== 'boolean')
    throw new MemoryInputError('autoLearnPaused 必须为布尔值');
  if ('isolatedProjectIds' in patch && (!Array.isArray(patch.isolatedProjectIds) ||
      patch.isolatedProjectIds.some(id => typeof id !== 'string' || !id.trim())))
    throw new MemoryInputError('isolatedProjectIds 必须为非空字符串组成的数组');
}

type Draft = { evidenceFiles?: string[] } & Pick<MemoryCard, 'scope' | 'title' | 'content'> & Partial<MemoryCard> &
  Pick<Partial<MemoryRecord>, 'workspaceHash' | 'enabled'>;
type Changes = Partial<Pick<Draft, 'title' | 'content' | 'enabled' | 'tags' | 'pinned' | 'kind' |
  'evidenceFiles' | 'subject' | 'predicate' | 'summary' | 'status' | 'validFrom' | 'validTo' | 'recordedAt' | 'invalidatedAt'>>;
type Proposal = Omit<EvolutionInboxItem, 'createdAt' | 'status'>;

export const pitfallId = (cardId: string) => 'pitfall_' + cardId;

function decode<T>(row: { [key: string]: unknown }): T {
  return JSON.parse(String(row.data)) as T;
}

// The physical column is authoritative. Never persist a stale copy in revision JSON.
function encodeCard(card: StoredMemory) {
  const { needsReverification, ...data } = card;
  return JSON.stringify(data);
}

function timestamp(value: string) {
  if (!Number.isFinite(Date.parse(value))) throw new MemoryInputError('记忆时间无效');
  return new Date(value).toISOString();
}

function normalize(m: MemoryRecord & { version: number; evidenceFiles?: string[] }): StoredMemory {
  const hash = m.workspaceHash ?? undefined;
  const title = redactMemory(m.title);
  const content = redactMemory(m.content);
  return {
    ...m, title, content, evidenceFiles: m.evidenceFiles?.map(redactMemory),
    tags: m.tags.map(redactMemory), pinned: m.pinned === true,
    kind: m.kind ?? 'fact', status: m.status ?? 'active',
    projectId: m.projectId ?? (m.scope === 'project' ? hash : undefined),
    workspaceId: m.workspaceId ?? (m.scope === 'workspace' ? hash : undefined),
    subject: redactMemory(m.subject ?? title), predicate: redactMemory(m.predicate ?? ''),
    summary: redactMemory(m.summary ?? content),
    recordedAt: timestamp(m.recordedAt ?? m.createdAt), validFrom: timestamp(m.validFrom ?? m.createdAt),
    validTo: m.validTo && timestamp(m.validTo), invalidatedAt: m.invalidatedAt && timestamp(m.invalidatedAt),
    retrievedCount: m.retrievedCount ?? 0, usedCount: m.usedCount ?? 0,
    verifiedSuccessCount: m.verifiedSuccessCount ?? 0, counterexamples: m.counterexamples ?? 0,
  };
}

function safeItem(item: EvolutionInboxItem): EvolutionInboxItem {
  const payload = JSON.parse(JSON.stringify(item.payload, (_, value) =>
    typeof value === 'string' ? redactMemory(value) : value));
  return { ...item, title: redactMemory(item.title), summary: redactMemory(item.summary), payload };
}

function snapshotText(value: string) {
  return redactMemory(value)
    .replace(/(["'])\[redacted\][^"'\r\n]*\1/g, '$1[redacted]$1');
}

export class MemoryStore {
  private readonly hasImmunity: boolean;
  private readonly learningJobs = new Map<string, {
    sessionId: string; projectId: string; controller: AbortController;
  }>();

  constructor(public readonly db: DatabaseSync) {
    this.hasImmunity = !!db.prepare("SELECT 1 FROM sqlite_master WHERE name='immunity_cards'").get();
    this.transaction(() => this.migrate());
  }

  private migrate() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS memory_settings (
        key TEXT PRIMARY KEY, value_json TEXT NOT NULL, updated_at TEXT NOT NULL
      );
      INSERT INTO memory_settings(key,value_json,updated_at)
        VALUES('privacy','{"autoLearnPaused":false,"isolatedProjectIds":[]}',strftime('%Y-%m-%dT%H:%M:%fZ','now'))
        ON CONFLICT(key) DO NOTHING;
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
      CREATE TABLE IF NOT EXISTS interaction_feedback (
        memory_id TEXT NOT NULL REFERENCES memories(id) ON DELETE CASCADE,
        run_id TEXT NOT NULL, version INTEGER NOT NULL,
        PRIMARY KEY(memory_id,run_id)
      );
      CREATE TABLE IF NOT EXISTS evolution_inbox (
        id TEXT PRIMARY KEY, data TEXT NOT NULL,
        workspace_hash TEXT AS (json_extract(data,'$.workspaceHash')),
        status TEXT AS (json_extract(data,'$.status'))
      );
      CREATE INDEX IF NOT EXISTS inbox_by_context ON evolution_inbox(workspace_hash,status);
    `);
    if (this.db.prepare("SELECT 1 FROM sqlite_master WHERE name='outcome_exposures'").get()) this.db.exec(`
      CREATE TRIGGER IF NOT EXISTS outcome_memory_deleted AFTER DELETE ON memories BEGIN
        UPDATE outcome_exposures SET withdrawn=1 WHERE target_id=OLD.id AND kind<>'method';
      END;
      CREATE TRIGGER IF NOT EXISTS outcome_memory_withdrawn AFTER UPDATE OF data ON memories
      WHEN json_extract(NEW.data,'$.enabled')=0 OR json_extract(NEW.data,'$.status')<>'active' BEGIN
        UPDATE outcome_exposures SET withdrawn=1 WHERE target_id=NEW.id AND kind<>'method';
      END;`);
    // Generated columns keep the original JSON snapshots authoritative. table_info omits virtual columns.
    const columns = new Set(this.db.prepare('PRAGMA table_xinfo(memories)').all().map(r => r.name));
    if (!columns.has('needs_reverification'))
      this.db.exec('ALTER TABLE memories ADD COLUMN needs_reverification INTEGER NOT NULL DEFAULT 0');
    const ensureColumn = (key: keyof MemoryCard, type = 'TEXT') => {
      const name = key.replace(/[A-Z]/g, c => '_' + c.toLowerCase());
      if (!columns.has(name)) this.db.exec(
        `ALTER TABLE memories ADD COLUMN ${name} ${type} AS (json_extract(data,'$.${key}'))`);
    };
    for (const key of ['kind', 'scope', 'projectId', 'workspaceId', 'subject', 'predicate', 'summary',
      'validFrom', 'validTo', 'recordedAt', 'invalidatedAt', 'supersededBy', 'status', 'sourceSessionId',
      'sourceRunId', 'sourceCommit'] as const) ensureColumn(key);
    for (const key of ['pinned', 'retrievedCount', 'usedCount', 'verifiedSuccessCount', 'counterexamples'] as const)
      ensureColumn(key, 'INTEGER');
    // Re-redact old V2 card text and history before deriving the first vectors.
    const rebuild = !columns.has('needs_reverification') || !columns.has('recorded_at') ||
      !this.db.prepare("SELECT 1 FROM sqlite_master WHERE name='memory_fts'").get();
    this.db.exec(`
      CREATE INDEX IF NOT EXISTS memory_scope ON memories(scope,project_id,workspace_id,session_id);
      CREATE INDEX IF NOT EXISTS memory_core ON memories(pinned,status);
      CREATE INDEX IF NOT EXISTS memory_conflicts ON memories(scope,subject,predicate) WHERE status='active';
      CREATE INDEX IF NOT EXISTS memory_source_session ON memories(source_session_id);
      CREATE INDEX IF NOT EXISTS memory_source_run ON memories(source_run_id);
      CREATE TABLE IF NOT EXISTS memory_legacy_notes (
        note_id TEXT PRIMARY KEY, memory_id TEXT REFERENCES memories(id) ON DELETE SET NULL
      );
      CREATE INDEX IF NOT EXISTS inbox_source_session ON evolution_inbox(json_extract(data,'$.sourceSessionId'));
      CREATE TABLE IF NOT EXISTS memory_links (
        from_id TEXT NOT NULL REFERENCES memories(id) ON DELETE CASCADE,
        to_id TEXT NOT NULL REFERENCES memories(id) ON DELETE CASCADE,
        relation TEXT NOT NULL CHECK(relation IN ('supersedes','related','derived_from','contradicts')),
        created_at TEXT NOT NULL, PRIMARY KEY(from_id,to_id,relation), CHECK(from_id<>to_id)
      );
      CREATE INDEX IF NOT EXISTS memory_links_to ON memory_links(to_id);
      CREATE VIRTUAL TABLE IF NOT EXISTS memory_fts USING fts5(
        memory_id UNINDEXED, tokens, tokenize='unicode61 tokenchars ''_-./:\\'''
      );
      CREATE TRIGGER IF NOT EXISTS memory_session_conflict_cleanup AFTER DELETE ON memories
      WHEN old.scope='session' BEGIN
        DELETE FROM evolution_inbox WHERE json_extract(data,'$.payload.type')='conflict'
          AND (json_extract(data,'$.payload.memoryId')=old.id OR json_extract(data,'$.payload.conflictsWith')=old.id);
      END;
      CREATE TRIGGER IF NOT EXISTS memory_fts_cleanup AFTER DELETE ON memories BEGIN
        DELETE FROM memory_fts WHERE memory_id=old.id;
      END;
    `);
    // The legacy immunity API writes directly to immunity_cards. Track only changed IDs,
    // in the same transaction, so edits and deletions also reach the unified index after a restart.
    if (this.hasImmunity) {
      const initial = !this.db.prepare("SELECT 1 FROM sqlite_master WHERE name='memory_immunity_changes'").get();
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS memory_immunity_changes(id TEXT PRIMARY KEY);
        CREATE TRIGGER IF NOT EXISTS memory_immunity_insert AFTER INSERT ON immunity_cards BEGIN
          INSERT OR IGNORE INTO memory_immunity_changes VALUES(new.id);
        END;
        CREATE TRIGGER IF NOT EXISTS memory_immunity_update AFTER UPDATE ON immunity_cards
        WHEN new.status<>old.status OR new.confidence<>old.confidence OR new.recommended_fix<>old.recommended_fix
          OR new.avoid_action<>old.avoid_action OR new.expires_at IS NOT old.expires_at BEGIN
          INSERT OR IGNORE INTO memory_immunity_changes VALUES(new.id);
        END;
        CREATE TRIGGER IF NOT EXISTS memory_immunity_purge AFTER DELETE ON immunity_cards BEGIN
          DELETE FROM memories WHERE id='pitfall_' || old.id AND kind='pitfall';
        END;
        CREATE TRIGGER IF NOT EXISTS memory_immunity_delete AFTER DELETE ON immunity_cards BEGIN
          INSERT OR IGNORE INTO memory_immunity_changes VALUES(old.id);
        END;
      `);
      if (initial) this.db.exec("INSERT INTO memory_immunity_changes SELECT id FROM immunity_cards WHERE status<>'deprecated'");
    }
    migrateEmbeddings(this.db, rebuild);
    if (!rebuild) return;
    this.db.exec('DELETE FROM memory_fts');
    for (const row of this.db.prepare('SELECT id,data FROM memories').all()) {
      const m = normalize(decode<StoredMemory>(row));
      this.db.prepare('UPDATE memories SET data=? WHERE id=?').run(JSON.stringify(m), m.id);
      indexMemory(this.db, m);
    }
    for (const row of this.db.prepare('SELECT rowid,data FROM memory_versions').all()) {
      this.db.prepare('UPDATE memory_versions SET data=? WHERE rowid=?')
        .run(JSON.stringify(normalize(decode<StoredMemory>(row))), row.rowid);
    }
    for (const row of this.db.prepare('SELECT id,data FROM evolution_inbox').all()) {
      this.db.prepare('UPDATE evolution_inbox SET data=? WHERE id=?')
        .run(JSON.stringify(safeItem(decode<EvolutionInboxItem>(row))), row.id);
    }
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

  getPrivacySettings(): MemoryPrivacySettings {
    const row = this.db.prepare("SELECT value_json,updated_at FROM memory_settings WHERE key='privacy'").get();
    if (!row) throw new Error('记忆隐私设置缺失');
    const settings = JSON.parse(String(row.value_json));
    validatePrivacy(settings);
    if (settings.autoLearnPaused === undefined || settings.isolatedProjectIds === undefined)
      throw new Error('记忆隐私设置不完整');
    return { ...settings, updatedAt: String(row.updated_at) };
  }

  updatePrivacySettings(patch: PrivacyPatch): MemoryPrivacySettings {
    validatePrivacy(patch);
    const settings = this.transaction(() => {
      const current = this.getPrivacySettings();
      const next = {
        autoLearnPaused: patch.autoLearnPaused ?? current.autoLearnPaused,
        isolatedProjectIds: patch.isolatedProjectIds?.map(id => id.trim()) ?? current.isolatedProjectIds,
      };
      const updatedAt = new Date().toISOString();
      const changed = this.db.prepare("UPDATE memory_settings SET value_json=?,updated_at=? WHERE key='privacy'")
        .run(JSON.stringify(next), updatedAt);
      const saved = this.getPrivacySettings();
      if (!changed.changes || JSON.stringify(saved) !== JSON.stringify({ ...next, updatedAt }))
        throw new Error('记忆隐私设置校验失败');
      return saved;
    });
    for (const job of this.learningJobs.values()) {
      if (settings.autoLearnPaused || settings.isolatedProjectIds.includes(job.projectId)) job.controller.abort();
    }
    return settings;
  }

  // Keep only in-flight jobs. A revoke must also fence writes from an already queued review or trace scan.
  trackDistillation(runId: string, sessionId: string, projectId: string): { signal: AbortSignal; release: () => void } {
    const controller = new AbortController();
    this.learningJobs.set(runId, { sessionId, projectId, controller });
    return { signal: controller.signal, release: () => this.learningJobs.delete(runId) };
  }

  private lookup(id: string) {
    const row = this.db.prepare('SELECT data,needs_reverification FROM memories WHERE id=?').get(id);
    return row && decodeCard(row);
  }

  get(id: string) {
    if (id.startsWith('pitfall_')) this.syncImmunityCards();
    return this.lookup(id);
  }

  private syncImmunityCards() {
    if (!this.hasImmunity || !this.db.prepare('SELECT 1 FROM memory_immunity_changes LIMIT 1').get()) return;
    this.transaction(() => {
      const changes = this.db.prepare(`SELECT q.id, c.workspace_hash, c.tool_name, c.avoid_action,
        c.recommended_fix, c.confidence, c.status, c.expires_at, c.created_at FROM memory_immunity_changes q
        LEFT JOIN immunity_cards c ON c.id=q.id`).all();
      for (const row of changes) {
        const cardId = String(row.id);
        const id = pitfallId(cardId);
        const prior = this.lookup(id);
        if (!row.status) {
          if (prior) this.purge([id]);
          continue;
        }
        const status = row.status === 'active' ? 'active' : row.status === 'candidate' ? 'candidate' : 'archived';
        const title = redactMemory(String(row.avoid_action));
        const content = redactMemory(String(row.recommended_fix));
        const fields = { title, content, status, enabled: status === 'active', confidence: Number(row.confidence),
          validTo: row.expires_at ? timestamp(String(row.expires_at)) : undefined } as const;
        if (prior && prior.title === title && prior.content === content && prior.status === status) {
          // Evidence and sliding expiry are like hit counts. Do not copy the full text into
          // history or rebuild the FTS index on every hint, or reset negative feedback.
          const updatedAt = new Date().toISOString();
          this.db.prepare('UPDATE memories SET data=? WHERE id=?').run(encodeCard({
            ...prior, updatedAt, confidence: fields.confidence, validTo: fields.validTo,
          }), id);
          const saved = this.lookup(id);
          if (saved?.confidence !== fields.confidence || saved.validTo !== fields.validTo || saved.updatedAt !== updatedAt)
            throw new Error('免疫卡有效期校验失败');
        } else if (prior) {
          this.revise({ ...prior, ...fields, subject: title, summary: content,
            version: prior.version + 1, updatedAt: new Date().toISOString() });
        } else {
          const item = this.item(cardId);
          this.create({ ...fields, id, kind: 'pitfall', scope: 'project', workspaceHash: String(row.workspace_hash),
            validFrom: String(row.created_at),
            tags: ['pitfall', String(row.tool_name)], sourceSessionId: item?.sourceSessionId,
            sourceRunId: item?.sourceRunId }, item);
        }
      }
      this.db.exec('DELETE FROM memory_immunity_changes');
      if (this.db.prepare('SELECT 1 FROM memory_immunity_changes').get()) throw new Error('免疫卡同步失败');
    });
  }

  list(workspaceHash?: string | MemoryContext, sessionId?: string, now = Date.now(), pinnedOnly = false) {
    const ctx = typeof workspaceHash === 'string'
      ? { projectId: workspaceHash, workspaceId: workspaceHash, sessionId } : workspaceHash;
    const filter = ctx ? visibility(ctx) : { sql: '1', args: [] };
    const rows = this.db.prepare(`SELECT data,needs_reverification FROM memories WHERE ${filter.sql}
      ${pinnedOnly ? "AND pinned=1 AND status='active'" : ''} ORDER BY rowid DESC`).all(...filter.args);
    return rows.map(row => this.effective(decodeCard(row), now));
  }

  private effectiveCards(filter: { sql: string; args: (string | null)[] }, now: number) {
    this.syncImmunityCards();
    const active = effectiveAt(new Date(now).toISOString());
    const rows = this.db.prepare(`SELECT data,needs_reverification FROM memories WHERE ${filter.sql} AND ${active.sql}
      ORDER BY recorded_at DESC, id`).all(...filter.args, ...active.args);
    return rows.map(decodeCard).filter(card =>
      !decayReason(card, card.lastHitAt, card.counterexamples, now));
  }

  findConflicts(scope: MemoryCard['scope'], projectId: string | undefined, workspaceId: string | undefined,
    subject: string, predicate: string, excludeId?: string): StoredMemory[] {
    if (!subject.trim() || !predicate.trim()) return [];
    // Project facts are shared across worktrees. Only the new card identifies a particular session.
    const sessionId = scope === 'session' && excludeId ? this.get(excludeId)?.sessionId : undefined;
    if (scope === 'session' && !sessionId) return [];
    const visible = visibility({ projectId, workspaceId, sessionId: sessionId ?? undefined });
    const matches = this.effectiveCards({
      sql: `scope=? AND subject=? AND predicate=? AND ${visible.sql}`,
      args: [scope, subject, predicate, ...visible.args],
    }, Date.now());
    if (excludeId && !matches.some(m => m.id === excludeId)) return [];
    return matches.filter(m => m.id !== excludeId);
  }

  exportMarkdown(ctx?: MemoryContext): string {
    return this.markdownSnapshot(ctx).markdown;
  }

  markdownSnapshot(ctx?: MemoryContext) {
    const now = Date.now();
    const cards = this.effectiveCards(ctx ? visibility(ctx) : { sql: '1', args: [] }, now);
    const scopes = { user: '用户偏好', project: '项目事实', workspace: '工作区', session: '会话' };
    const kinds = { preference: '偏好', fact: '事实', decision: '决策', pitfall: '避坑', sop: '操作流程' };
    const lines = ['# 记忆快照', ''];
    for (const [scope, label] of Object.entries(scopes)) {
      const scoped = cards.filter(m => m.scope === scope);
      if (!scoped.length) continue;
      lines.push('## ' + label, '');
      for (const [kind, name] of Object.entries(kinds)) {
        const group = scoped.filter(m => m.kind === kind);
        if (!group.length) continue;
        lines.push('### ' + name, '');
        for (const card of group) {
          // Render untrusted memory as literal text, never embedded HTML or remote images.
          const title = snapshotText(card.title).replace(/\s+/g, ' ').replace(/[\\`*_[\]<>]/g, '\\$&');
          const content = snapshotText(card.content).replace(/\r\n?/g, '\n').replace(/^/gm, '    ');
          lines.push('#### ' + title, '', content, '');
        }
      }
    }
    return { markdown: lines.join('\n'), count: cards.length, exportedAt: new Date(now).toISOString() };
  }

  // A null link remembers a deliberate deletion. Never recreate it on an ordinary list request.
  hasNewLegacyNotes() {
    return !!this.db.prepare(`SELECT 1 FROM notes WHERE id NOT IN (SELECT note_id FROM memory_legacy_notes)
      LIMIT 1`).get();
  }

  wikiRevision() {
    // Include link tombstones and time-dependent visibility, even with no intervening writes.
    const active = effectiveAt(new Date().toISOString());
    return JSON.stringify(this.db.prepare(`SELECT n.id,n.version,n.updated_at,n.enabled,l.note_id,l.memory_id,
      m.version AS revision FROM notes n LEFT JOIN memory_legacy_notes l ON l.note_id=n.id
      LEFT JOIN (SELECT id, json_extract(data,'$.version') AS version FROM memories
        WHERE kind='sop' AND scope='user' AND ${active.sql}) m ON m.id=l.memory_id
      ORDER BY n.id`).all(...active.args));
  }

  wikiNotes(notes: ExperienceNote[]) {
    const active = effectiveAt(new Date().toISOString());
    const links = this.db.prepare(`SELECT note_id, data FROM memory_legacy_notes
      LEFT JOIN memories ON id=memory_id AND kind='sop' AND scope='user' AND ${active.sql}`).all(...active.args);
    const migrated = new Map(links.map(row => [String(row.note_id), row.data ? decode<StoredMemory>(row) : undefined]));
    return notes.flatMap(note => {
      if (!note.enabled) return [];
      if (!migrated.has(note.id)) return [{ ...note, title: redactMemory(note.title),
        content: redactMemory(note.content), tags: note.tags.map(redactMemory) }];
      const card = migrated.get(note.id);
      if (!card) return [];
      return [{ ...note, id: card.id, title: card.title, content: card.content, tags: card.tags,
        updatedAt: card.updatedAt, version: card.version }];
    });
  }

  migrateLegacyNotes(notes: ExperienceNote[]): { migrated: number; skipped: number } {
    return this.transaction(() => {
      const exists = this.db.prepare('SELECT 1 FROM memory_legacy_notes WHERE note_id=?');
      const bySource = this.db.prepare('SELECT id FROM memories WHERE source_run_id=?');
      const link = this.db.prepare('INSERT INTO memory_legacy_notes(note_id,memory_id) VALUES(?,?)');
      let migrated = 0;
      for (const note of notes) {
        if (exists.get(note.id)) continue;
        const sourceRunId = 'legacy_note:' + note.id;
        const existing = bySource.get(sourceRunId);
        const card = existing ?? this.insert({
          sourceRunId, scope: 'user', kind: 'sop', pinned: false, enabled: note.enabled,
          status: note.enabled ? 'active' : 'archived', title: note.title, content: note.content, tags: note.tags,
        }, undefined, note);
        link.run(note.id, card.id);
        if (!this.db.prepare('SELECT 1 FROM memory_legacy_notes WHERE note_id=? AND memory_id=?').get(note.id, card.id))
          throw new Error('笔记迁移关联校验失败');
        if (!existing) migrated++;
      }
      return { migrated, skipped: notes.length - migrated };
    });
  }

  create(draft: Draft, approved?: EvolutionInboxItem) {
    return this.insert(draft, approved);
  }

  learnInteraction(topic: string, advice: string, sourceSessionId: string, sourceRunId: string,
    inference: NonNullable<StoredMemory['inference']>) {
    return this.insert({ scope: 'user', kind: 'preference', subject: 'user', predicate: 'inferred.' + topic,
      title: '推测 / ' + topic, content: advice, sourceSessionId, sourceRunId, pinned: false,
      tags: policyTags(inference.policy) }, undefined, undefined, inference);
  }

  // Read-only candidate generation. Retrieval alone does not prove usefulness.
  interactionCandidates(query: string) {
    const words = memoryQueryTerms(query);
    if (!words.length) return [];
    const now = Date.now();
    const active = effectiveAt(new Date(now).toISOString());
    return candidates(this.db, query, words, {
      sql: "scope='user' AND kind='preference' AND json_extract(data,'$.inference') IS NOT NULL AND " + active.sql,
      args: active.args,
    }).map(row => row.card).filter(card => {
      const policy = card.inference?.policy;
      return policy && this.isInteractionEvidenceVisible(card) && this.effective(card, now).enabled && applies(policy.active, query) &&
        !this.interactionNegatives(card.id).some(text => text.trim() === query.trim());
    });
  }

  isInteractionEvidenceVisible(card: StoredMemory) {
    const privacy = this.getPrivacySettings();
    return (card.inference?.sources ?? []).every(source =>
      !privacy.isolatedProjectIds.includes(source.projectId) &&
      !!this.db.prepare("SELECT 1 FROM messages WHERE id=? AND session_id=? AND role='user'").get(source.messageId, source.sessionId));
  }

  interactionTopic(topic: string) {
    return this.db.prepare(`SELECT data,needs_reverification FROM memories WHERE scope='user'
      AND kind='preference' AND subject='user' AND predicate=? AND status='active'`)
      .all('inferred.' + topic).map(decodeCard);
  }

  interactionNegatives(id: string) {
    return this.db.prepare(`SELECT r.user_prompt FROM interaction_feedback f JOIN runs r ON r.id=f.run_id
      WHERE f.memory_id=?`).all(id).map(row => String(row.user_prompt));
  }

  rejectInteraction(card: StoredMemory, runId: string, query: string) {
    const policy = card.inference?.policy;
    if (!policy || !applies(policy.active, query)) return;
    this.transaction(() => {
      const result = this.db.prepare('INSERT OR IGNORE INTO interaction_feedback VALUES(?,?,?)')
        .run(card.id, runId, card.version);
      if (!result.changes) return;
      const next = probe(policy, [], [query]);
      if (next !== policy) this.updateInteractionPolicy(card, next);
      else this.counterexample(card);
    });
  }

  updateInteractionPolicy(card: StoredMemory, policy: Policy) {
    if (!card.inference || card.source !== 'auto_distilled' || card.status !== 'active')
      throw new MemoryInputError('只能调整生效中的推测');
    return this.revise({ ...card, pinned: false, tags: policyTags(policy),
      inference: { ...card.inference, policy }, version: card.version + 1, updatedAt: new Date().toISOString() });
  }

  private insert(draft: Draft, approved?: EvolutionInboxItem, legacy?: ExperienceNote,
    inference?: StoredMemory['inference']) {
    const now = new Date().toISOString();
    const record = normalize({
      ...draft, ...(inference && { inference }), id: draft.id ?? newId('mem'),
      source: approved || inference ? 'auto_distilled' : 'manual',
      tags: draft.tags ?? [], enabled: draft.enabled ?? true,
      // A repeated signal is still a hypothesis. Do not assign manual certainty.
      confidence: draft.confidence ?? (inference ? 0.5 : approved ? Math.max(0.8, approved.confidence) : 1),
      version: 1, hits: 0, createdAt: legacy ? timestamp(legacy.createdAt) : now,
      updatedAt: legacy ? timestamp(legacy.updatedAt) : now,
    });
    if ((record.scope === 'project' && !record.projectId) || (record.scope === 'workspace' && !record.workspaceId) ||
        (record.scope === 'session' && !record.sessionId)) throw new MemoryInputError('缺少记忆作用域标识');
    return this.revise(record);
  }

  edit(record: StoredMemory, changes: Changes) {
    const revised = { ...record, ...changes };
    // A user edit takes ownership. It must no longer be retired by model feedback.
    if (record.inference && ((changes.pinned === true && !record.pinned) ||
        (changes.content !== undefined && changes.content !== record.content) ||
        (changes.title !== undefined && changes.title !== record.title))) {
      revised.source = 'manual';
      revised.pinned = changes.pinned ?? true;
      delete revised.inference;
      revised.tags = changes.tags ?? [];
      revised.title = revised.title.replace(/^推测 \/ /, '');
    }
    if (record.supersededBy && revised.status !== 'archived') throw new MemoryInputError('已替代的记忆不能重新激活');
    if (changes.title && record.subject === record.title && changes.subject === undefined) revised.subject = changes.title;
    if (changes.content && changes.summary === undefined) revised.summary = redactMemory(changes.content);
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

  maintain(now = Date.now(), ctx?: MemoryContext) {
    return this.transaction(() => {
      this.syncImmunityCards();
      const filter = ctx ? visibility(ctx) : { sql: '1', args: [] };
      for (const card of visibleCards(this.db, filter)) this.govern(card, now);
    });
  }

  consolidate(ctx: MemoryContext = {}) {
    return this.transaction(() => {
      this.maintain(Date.now(), ctx);
      return consolidateCards(this, ctx, card => this.revise(card, false));
    });
  }

  flagGitDrift(projectId: string, changedFiles: string[]) {
    return this.transaction(() => flagChangedFacts(this, projectId, changedFiles));
  }

  private revise(record: StoredMemory, reindex = true) {
    return this.transaction(() => {
      const clean = normalize(record);
      if (clean.validTo && (clean.validTo < clean.validFrom || (!clean.supersededBy && clean.validTo === clean.validFrom)))
        throw new MemoryInputError('无效的记忆有效期');
      if (clean.invalidatedAt && clean.invalidatedAt < clean.recordedAt)
        throw new MemoryInputError('失效时间不得早于记录时间');
      const data = encodeCard(clean);
      if (record.version === 1) this.db.prepare('INSERT INTO memories(id,data) VALUES(?,?)').run(record.id, data);
      else {
        const result = this.db.prepare("UPDATE memories SET data=? WHERE id=? AND json_extract(data,'$.version')=?")
          .run(data, record.id, record.version - 1);
        if (!result.changes) throw new Error('记忆版本冲突');
        if (reindex) this.db.prepare('DELETE FROM memory_fts WHERE memory_id=?').run(record.id);
      }
      if (reindex) indexMemory(this.db, clean);
      this.db.prepare('INSERT INTO memory_versions VALUES(?,?,?)').run(record.id, record.version, data);
      const saved = this.lookup(record.id);
      if (!saved || encodeCard(saved) !== data ||
          !this.db.prepare('SELECT 1 FROM memory_versions WHERE memory_id=? AND version=? AND data=?')
            .get(record.id, record.version, data)) throw new Error('记忆版本校验失败');
      return saved;
    });
  }

  supersede(oldId: string, newCard: Draft) {
    return this.transaction(() => {
      const old = this.get(oldId);
      if (!old || old.status !== 'active' || old.supersededBy) throw new MemoryInputError('原记忆不存在或已失效');
      const now = new Date().toISOString();
      const id = newCard.id ?? newId('mem');
      const validFrom = timestamp(newCard.validFrom ?? now);
      this.revise({ ...old, status: 'archived', validTo: validFrom, invalidatedAt: now, supersededBy: id,
        version: old.version + 1, updatedAt: now });
      const saved = this.create({ projectId: old.projectId, workspaceId: old.workspaceId,
        workspaceHash: old.workspaceHash, sessionId: old.sessionId, ...newCard, validFrom, id, status: 'active' });
      if (saved.scope !== old.scope || saved.projectId !== old.projectId ||
          saved.workspaceId !== old.workspaceId || saved.sessionId !== old.sessionId)
        throw new MemoryInputError('替代记忆必须在同一作用域');
      this.link({ fromId: id, toId: oldId, relation: 'supersedes', createdAt: now });
      return saved;
    });
  }

  link(link: MemoryLink) {
    const { fromId, toId, relation, createdAt } = link;
    this.transaction(() => {
      this.db.prepare('INSERT INTO memory_links(from_id,to_id,relation,created_at) VALUES(?,?,?,?)')
        .run(fromId, toId, relation, createdAt);
      if (!this.db.prepare('SELECT 1 FROM memory_links WHERE from_id=? AND to_id=? AND relation=? AND created_at=?')
        .get(fromId, toId, relation, createdAt)) throw new Error('记忆关联校验失败');
    });
  }

  personalPreferences(predicate: string) {
    return this.db.prepare(`SELECT data,needs_reverification FROM memories
      WHERE scope='user' AND kind='preference' AND subject='user' AND predicate=?
        AND EXISTS (SELECT 1 FROM json_each(data,'$.tags') WHERE value='direct-chat')`)
      .all(predicate).map(decodeCard);
  }

  forgetPersonalPreferences(predicate: string) {
    this.transaction(() => {
      const ids = this.personalPreferences(predicate).map(c => c.id);
      if (!ids.length) return;
      this.purge(ids);
      // One content-free deletion marker per topic, even after repeated forget/relearn cycles.
      const key = 'forgotten:' + predicate;
      const marker = JSON.stringify({ revision: newId('forget') });
      this.db.prepare(`INSERT OR REPLACE INTO memory_settings(key,value_json,updated_at)
        VALUES(?,?,?)`).run(key, marker, new Date().toISOString());
      if (this.personalPreferences(predicate).length ||
          this.db.prepare('SELECT value_json FROM memory_settings WHERE key=?').get(key)?.value_json !== marker)
        throw new Error('偏好遗忘回读失败');
    });
  }

  history(id: string) {
    return this.db.prepare('SELECT data FROM memory_versions WHERE memory_id=? ORDER BY version DESC')
      .all(id).map(decodeCard);
  }

  delete(id: string) {
    this.hardDelete(id);
  }

  hardDelete(id: string) {
    this.transaction(() => this.purge([id]));
  }

  revokeSessionDerived(sessionId: string): { deletedMemories: number; deletedInbox: number } {
    if (!sessionId.trim()) throw new MemoryInputError('缺少来源会话');
    const counts = this.transaction(() => {
      this.syncImmunityCards();
      const derived = "(source_session_id=? OR EXISTS (SELECT 1 FROM json_each(memories.data,'$.inference.sources') WHERE json_extract(value,'$.sessionId')=?)) AND json_extract(data,'$.source')='auto_distilled'";
      const ids = this.db.prepare(`SELECT id FROM memories WHERE ${derived}`).all(sessionId, sessionId).map(r => String(r.id));
      if (this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='runs'").get())
        this.db.prepare('DELETE FROM interaction_feedback WHERE run_id IN (SELECT id FROM runs WHERE session_id=?)')
          .run(sessionId);
      if (this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='reflection_methods'").get())
        this.db.prepare(`DELETE FROM reflection_methods WHERE source IN (SELECT id FROM runs WHERE session_id=?)
          OR revision IN (SELECT id FROM runs WHERE session_id=?)`).run(sessionId, sessionId);
      if (this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='learning_revocations'").get())
        this.db.prepare('INSERT OR IGNORE INTO learning_revocations SELECT id FROM runs WHERE session_id=?').run(sessionId);
      const result = this.purge(ids, sessionId);
      if (result.deletedMemories !== ids.length ||
          this.db.prepare(`SELECT 1 FROM memories WHERE ${derived}`).get(sessionId, sessionId))
        throw new Error('会话衍生记忆撤销失败');
      return result;
    });
    for (const job of this.learningJobs.values()) {
      if (job.sessionId === sessionId) job.controller.abort();
    }
    return counts;
  }

  // Freeze IDs before deleting parents so the same set can be checked after cascades and FTS cleanup.
  private purge(ids: string[], sessionId?: string) {
    const targets = 'IN (SELECT value FROM json_each(?))';
    const json = JSON.stringify(ids);
    if (ids.length && this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='app_settings'").get())
      this.db.prepare(`DELETE FROM app_settings WHERE key GLOB 'prompt-prefix:*'
        AND EXISTS (SELECT 1 FROM json_each(value_json,'$.knowledge') k
          WHERE json_extract(k.value,'$.id') IN (SELECT value FROM json_each(?)))`).run(json);
    const links = `from_id ${targets} OR to_id ${targets}`;
    const inbox = `json_extract(data,'$.payload.memoryId') ${targets}
      OR json_extract(data,'$.payload.conflictsWith') ${targets} OR json_extract(data,'$.sourceSessionId')=?`;
    this.db.prepare(`DELETE FROM memory_links WHERE ${links}`).run(json, json);
    this.db.prepare(`DELETE FROM memory_versions WHERE memory_id ${targets}`).run(json);
    this.db.prepare(`DELETE FROM memory_features WHERE memory_id ${targets}`).run(json);
    this.db.prepare(`DELETE FROM memory_embeddings WHERE memory_id ${targets}`).run(json);
    const proposals = this.db.prepare(`DELETE FROM evolution_inbox WHERE ${inbox}`).run(json, json, sessionId ?? null);
    const memories = this.db.prepare(`DELETE FROM memories WHERE id ${targets}`).run(json);
    // Revocation must also stop runtime hints, otherwise a later hit could recreate the card.
    if (this.hasImmunity) {
      for (const id of ids) {
        if (!id.startsWith('pitfall_')) continue;
        const cardId = id.slice('pitfall_'.length);
        this.db.prepare('DELETE FROM immunity_cards WHERE id=?').run(cardId);
        if (this.db.prepare('SELECT 1 FROM immunity_cards WHERE id=?').get(cardId))
          throw new Error('免疫卡撤销失败');
        this.db.prepare('DELETE FROM memory_immunity_changes WHERE id=?').run(cardId);
      }
    }
    for (const table of ['memories', 'memory_versions']) {
      const reference = `json_extract(data,'$.supersededBy') ${targets}`;
      this.db.prepare(`UPDATE ${table} SET data=json_remove(data,'$.supersededBy') WHERE ${reference}`).run(json);
      if (this.db.prepare(`SELECT 1 FROM ${table} WHERE ${reference}`).get(json))
        throw new Error('替代关系清理失败');
    }
    if (this.db.prepare(`SELECT 1 FROM memories WHERE id ${targets}`).get(json) ||
        this.db.prepare(`SELECT 1 FROM memory_versions WHERE memory_id ${targets}`).get(json) ||
        this.db.prepare(`SELECT 1 FROM memory_features WHERE memory_id ${targets}`).get(json) ||
        this.db.prepare(`SELECT 1 FROM memory_embeddings WHERE memory_id ${targets}`).get(json) ||
        this.db.prepare(`SELECT 1 FROM memory_fts WHERE memory_id ${targets}`).get(json) ||
        this.db.prepare(`SELECT 1 FROM memory_links WHERE ${links}`).get(json, json) ||
        this.db.prepare(`SELECT 1 FROM evolution_inbox WHERE ${inbox}`).get(json, json, sessionId ?? null))
      throw new Error('删除记忆失败');
    return { deletedMemories: Number(memories.changes), deletedInbox: Number(proposals.changes) };
  }

  recall(request: RecallMemoryRequest | Record<string, unknown>, ctx: MemoryContext = {}): RecallMemoryResult {
    return this.recallParsed(parseRecallRequest({ ...request }), ctx);
  }

  async recallWithProvider(request: RecallMemoryRequest & { hybrid?: boolean }, ctx: MemoryContext,
    provider: EmbeddingProvider): Promise<RecallMemoryResult> {
    const parsed = parseRecallRequest({ ...request });
    const words = memoryQueryTerms(parsed.query);
    if (parsed.mode !== 'search' || !parsed.hybrid || !words.length) return this.recallParsed(parsed, ctx);
    this.syncImmunityCards();
    const now = Date.now();
    const filter = recallFilter(parsed, ctx, now);
    const cards = visibleCards(this.db, filter).filter(card => this.effective(card, now).enabled);
    if (!cards.length) return { mode: 'search', zeroRecall: true, items: [], totalMatched: 0 };
    const [scores, lexical] = await Promise.all([
      providerScores(parsed.query, cards, provider),
      Promise.resolve().then(() => candidates(this.db, parsed.query, words, filter)),
    ]);
    return this.recallParsed(parsed, ctx, { lexical, scores, cards });
  }

  private recallParsed(request: ReturnType<typeof parseRecallRequest>, ctx: MemoryContext,
    provider?: { lexical: Candidate[]; scores: Map<string, number>; cards: StoredMemory[] }): RecallMemoryResult {
    const { mode = 'search', query, ids, limit = 5, hybrid } = request;
    const words = mode === 'read' ? [] : memoryQueryTerms(query);
    if (!words.length && (mode === 'search' || (mode === 'history' && query.trim())))
      return { mode, zeroRecall: true, items: [], totalMatched: 0 };
    this.syncImmunityCards();
    return this.transaction(() => {
      const visible = visibility(ctx);
      const now = Date.now();
      const filter = recallFilter(request, ctx, now);
      const active = (card: StoredMemory) => mode === 'history' || this.effective(card, now).enabled;
      let eligible: Candidate[];
      if (provider) {
        // Revalidate IDs, revisions, scope and expiry after awaiting the external provider.
        // Reuse the original BM25 ranking without issuing a second FTS query.
        const versions = new Map(provider.cards.map(card => [card.id, card.version]));
        const live = visibleCards(this.db, filter).filter(card => active(card) && versions.get(card.id) === card.version);
        const byId = new Map(live.map(card => [card.id, card]));
        const lexical = provider.lexical.flatMap(({ card, score }) => {
          const current = byId.get(card.id);
          return current ? [{ card: current, score }] : [];
        });
        eligible = fuseRanks(lexical, provider.scores, live);
      } else if (words.length) {
        const lexical = candidates(this.db, query, words, filter).filter(({ card }) => active(card));
        eligible = lexical;
        if (mode === 'search' && hybrid) {
          const scores = localScores(this.db, query, words, filter);
          const known = new Set(lexical.map(item => item.card.id));
          const more = [...scores.keys()].filter(id => !known.has(id));
          const dense = more.length ? visibleCards(this.db, {
            sql: `id IN (SELECT value FROM json_each(?)) AND ${filter.sql}`,
            args: [JSON.stringify(more), ...filter.args],
          }).filter(active) : [];
          eligible = fuseRanks(lexical, scores, dense);
        }
      } else {
        eligible = visibleCards(this.db, filter).filter(active).map(card => ({ card, score: 1 }));
      }
      const ranked = new Map(eligible.map(item => [item.card.id, item]));
      if (mode === 'search' && ranked.size) {
        // Freeze the seed set before expansion; never recurse or follow a supersession into history.
        const seeds = JSON.stringify([...ranked.keys()]);
        const linked = this.db.prepare(`WITH seeds AS (SELECT value FROM json_each(?)),
          neighbors AS (SELECT to_id AS partner FROM memory_links WHERE from_id IN seeds
            UNION SELECT from_id FROM memory_links WHERE to_id IN seeds)
          SELECT data,needs_reverification FROM memories WHERE id IN neighbors AND ${filter.sql} ORDER BY id`)
          .all(seeds, ...filter.args);
        for (const row of linked) {
          const card = decodeCard(row);
          if (!ranked.has(card.id) && active(card)) ranked.set(card.id, { card, score: 0.001 });
        }
      }
      const selected = [...ranked.values()].sort((a, b) => mode === 'read' && ids
        ? ids.indexOf(a.card.id) - ids.indexOf(b.card.id) : b.score - a.score).slice(0, limit);
      const counts = { zeroRecall: !ranked.size, totalMatched: ranked.size };
      if (mode === 'search') {
        this.count(selected.map(item => item.card), 'retrievedCount');
        const items = selected.map(({ card, score }) => {
          const { id, kind, title, subject } = card;
          return { id, kind, title, subject, score };
        });
        return { mode, items, ...counts };
      }
      const used = mode === 'read' ? this.count(selected.map(item => item.card), 'usedCount') : undefined;
      const items: MemoryDetail[] = selected.map(({ card }) => {
        const current = used?.get(card.id) ?? card;
        const links = this.db.prepare(`SELECT from_id AS fromId,to_id AS toId,relation,created_at AS createdAt
          FROM memory_links JOIN memories ON id=CASE WHEN from_id=? THEN to_id ELSE from_id END
          WHERE (from_id=? OR to_id=?) AND ${visible.sql} ORDER BY created_at`)
          .all(card.id, card.id, card.id, ...visible.args) as unknown as MemoryLink[];
        return { ...current, links };
      });
      return { mode, items, ...counts };
    });
  }

  recordVerifiedSuccess(ids: string[]) {
    this.transaction(() => {
      this.syncImmunityCards();
      // A card can be revoked between retrieval and verification.
      const cards = visibleCards(this.db, { sql: 'id IN (SELECT value FROM json_each(?))', args: [JSON.stringify(ids)] });
      this.count(cards, 'verifiedSuccessCount');
    });
  }

  private count(records: StoredMemory[], field: 'retrievedCount' | 'usedCount' | 'verifiedSuccessCount') {
    const ids = JSON.stringify(records.map(card => card.id));
    const hit = field === 'usedCount' ? ", '$.hits', json_extract(data,'$.hits')+1, '$.lastHitAt', ?" : '';
    const args = hit ? [new Date().toISOString(), ids] : [ids];
    const sql = 'id IN (SELECT value FROM json_each(?))';
    this.db.prepare(`UPDATE memories SET data=json_set(data,'$.${field}',json_extract(data,'$.${field}')+1${hit})
      WHERE ${sql}`).run(...args);
    const saved = new Map(visibleCards(this.db, { sql, args: [ids] }).map(card => [card.id, card]));
    for (const record of records) {
      const current = saved.get(record.id);
      if (current?.[field] !== record[field] + 1 || (hit && current.hits !== record.hits + 1))
        throw new Error('记忆计数校验失败');
    }
    return saved;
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
      this.db.prepare('UPDATE memories SET data=? WHERE id=?').run(encodeCard(next), record.id);
      return this.govern(this.get(record.id)!, Date.now());
    });
  }

  private effective(record: StoredMemory, now: number) {
    if (record.inference && !this.isInteractionEvidenceVisible(record)) return { ...record, enabled: false };
    const staleReason = decayReason(record, record.lastHitAt, record.counterexamples, now);
    return record.enabled && staleReason ? { ...record, enabled: false, staleReason } : record;
  }

  private govern(record: StoredMemory, now: number) {
    const staleReason = decayReason(record, record.lastHitAt, record.counterexamples, now);
    if (!record.enabled || !staleReason) return record;
    return this.revise({ ...record, enabled: false, staleReason, version: record.version + 1,
      updatedAt: new Date(now).toISOString() });
  }

  propose(proposal: Proposal) {
    if (proposal.sourceRunId) this.learningJobs.get(proposal.sourceRunId)?.controller.signal.throwIfAborted();
    const item = safeItem({ ...proposal, status: 'pending', createdAt: new Date().toISOString() });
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
    const data = JSON.stringify(safeItem({ ...item, status, resolvedAt: new Date().toISOString() }));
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
      ORDER BY i.started_at DESC,i.rowid DESC`).all(workspaceDir, workspaceDir);
    return rows.reverse().map(r => ({ runId: String(r.run_id), toolName: String(r.tool_name),
      argsJson: String(r.args_json), modelTokensShare: Number(r.share) || undefined }));
  }

  excludedTurns(runId: string) {
    return new Set(this.db.prepare('SELECT id FROM turns WHERE run_id=? AND superseded_by IS NOT NULL')
      .all(runId).map(r => String(r.id)));
  }
}
