import { sha256Hex } from '@harness/protocol';
import { decayReason, MemoryInputError } from '@harness/wiki';
import type { MemoryContext, MemoryStore, StoredMemory } from './store-memory.js';
import { decodeCard, effectiveAt, visibility } from './store-memory-scope.js';

// Normalize editorial variants conservatively. A changed number, operator,
// identifier or negation must never disappear because two vectors are close.
function canonical(text: string) {
  return text.trim().replace(/[。.!！]+$/u, '').replace(/^(?:please\s+|请)/i, '')
    .replace(/\s+/g, ' ').replace(/^(use|run|install|build|prefer)\b/i, verb => verb.toLowerCase());
}

function factKey(card: StoredMemory) {
  return JSON.stringify([card.scope, card.projectId,
    card.scope === 'workspace' || card.scope === 'session' ? card.workspaceId : null,
    card.scope === 'session' ? card.sessionId : null,
    canonical(card.subject).toLowerCase(), canonical(card.predicate).toLowerCase()]);
}

function mergeCounts(keep: StoredMemory, copy: StoredMemory) {
  keep.hits += copy.hits;
  keep.usedCount += copy.usedCount;
  keep.retrievedCount += copy.retrievedCount;
  keep.verifiedSuccessCount += copy.verifiedSuccessCount;
  keep.counterexamples += copy.counterexamples;
  if (copy.lastHitAt && (!keep.lastHitAt || copy.lastHitAt > keep.lastHitAt)) keep.lastHitAt = copy.lastHitAt;
}

function queueConflict(store: MemoryStore, active: StoredMemory, other: StoredMemory) {
  const id = 'conflict_' + sha256Hex(JSON.stringify([active.id, active.version, other.id, other.version]));
  if (store.item(id)) return false;
  const saved = store.propose({
    id, kind: 'memory', workspaceHash: other.scope === 'project' ? other.projectId! :
      other.workspaceHash ?? other.workspaceId ?? 'user',
    title: '记忆冲突 ' + active.subject + ' / ' + active.predicate,
    summary: active.summary.slice(0, 100) + ' ↔ ' + other.summary.slice(0, 100),
    confidence: other.confidence,
    payload: { type: 'conflict', memoryId: other.id, conflictsWith: active.id,
      scope: other.scope, projectId: other.projectId, sessionId: other.sessionId,
      content: other.content, activeVersion: active.version, version: other.version },
  });
  if (saved.status !== 'pending' || saved.payload.memoryId !== other.id || saved.payload.conflictsWith !== active.id)
    throw new Error('记忆冲突审核校验失败');
  return true;
}

export function consolidateCards(store: MemoryStore, ctx: MemoryContext, revise: (m: StoredMemory) => StoredMemory) {
  const instant = Date.now();
  const now = new Date(instant).toISOString();
  const visible = visibility(ctx);
  const window = effectiveAt(now, true);
  // Stable precedence: active before candidate, pinned first for conflict review,
  // manual before learned, oldest first. External mirrors have their own lifecycle.
  const rows = store.db.prepare(`SELECT data,needs_reverification FROM memories
    WHERE ${visible.sql} AND ${window.sql} AND id NOT GLOB 'pitfall_*'
      AND (source_run_id IS NULL OR source_run_id NOT GLOB 'legacy_note:*')
    ORDER BY status, pinned DESC, json_extract(data,'$.source') DESC, rowid`)
    .all(...visible.args, ...window.args);
  const survivors = new Map<string, StoredMemory>();
  const changed = new Set<StoredMemory>();
  const remaining: StoredMemory[] = [];
  let merged = 0;
  for (const row of rows) {
    const card = decodeCard(row);
    if (decayReason(card, card.lastHitAt, card.counterexamples, instant)) continue;
    const body = canonical(card.content);
    if (card.pinned || !body || body.includes('[redacted]')) {
      remaining.push(card);
      continue;
    }
    const key = JSON.stringify([factKey(card), card.kind, body, card.validTo]);
    const keep = survivors.get(key);
    if (!keep) {
      survivors.set(key, card);
      remaining.push(card);
      continue;
    }
    mergeCounts(keep, card);
    changed.add(keep);
    revise({ ...card, status: 'archived', supersededBy: keep.id, invalidatedAt: now, validTo: now,
      version: card.version + 1, updatedAt: now });
    // Link to the original provenance instead of copying revocable source text.
    store.link({ fromId: keep.id, toId: card.id, relation: 'derived_from', createdAt: now });
    if (card.needsReverification && !keep.needsReverification) {
      markDrift(store, keep.id);
      keep.needsReverification = true;
    }
    merged++;
  }
  const active = new Map<string, StoredMemory>();
  let conflicts = 0;
  for (const card of remaining) {
    if (changed.has(card)) {
      card.version++;
      card.updatedAt = now;
      revise(card);
    }
    if (!card.subject.trim() || !card.predicate.trim()) continue;
    const key = factKey(card);
    const anchor = active.get(key);
    if (!anchor && card.status === 'active') active.set(key, card);
    if (anchor && canonical(anchor.content) !== canonical(card.content) && queueConflict(store, anchor, card))
      conflicts++;
  }
  return { merged, conflicts };
}

function repoPath(file: string) {
  return file.trim().replace(/\\/g, '/').replace(/^(?:\.\/)+/, '').replace(/\/+/g, '/');
}

function markDrift(store: MemoryStore, id: string) {
  store.db.prepare('UPDATE memories SET needs_reverification=1 WHERE id=?').run(id);
  if (!store.get(id)?.needsReverification) throw new Error('记忆复核标记校验失败');
}

function references(card: StoredMemory, changed: Set<string>) {
  const matches = (path: string) => changed.has(repoPath(path).replace(/(?::\d+){1,2}$|#L\d+(?:-L?\d+)?$/i, ''));
  if (card.evidenceFiles?.some(matches) || card.tags.some(matches)) return true;
  const text = [card.title, card.subject, card.predicate, card.summary, card.content, ...card.tags].join('\n');
  // Match complete references, including Markdown links, code spans and line anchors.
  for (const match of text.matchAll(/[`"']([^`"'\n]+)[`"']|[\p{L}\p{N}_@.+/\\-]+/gu)) {
    if (matches((match[1] ?? match[0]).replace(/\.$/, ''))) return true;
  }
  return false;
}

export function flagChangedFacts(store: MemoryStore, projectId: string, changedFiles: string[]) {
  if (!projectId.trim()) throw new MemoryInputError('缺少项目');
  const changed = new Set(changedFiles.map(repoPath));
  for (const file of changed) {
    if (!file || /^(?:\/|[a-z]:)|(?:^|\/)\.\.(?:\/|$)|[\0\r\n]/i.test(file))
      throw new MemoryInputError('需要仓库相对路径');
  }
  if (!changed.size) return [];
  const now = Date.now();
  const active = effectiveAt(new Date(now).toISOString());
  const rows = store.db.prepare(`SELECT data,needs_reverification FROM memories
    WHERE scope='project' AND project_id=? AND kind='fact' AND ${active.sql} ORDER BY id`)
    .all(projectId, ...active.args);
  // Merged evidence stays on the original card so a purge removes it cleanly.
  const sources = store.db.prepare(`SELECT data FROM memory_links JOIN memories ON id=to_id
    WHERE from_id=? AND relation='derived_from' AND superseded_by=from_id`);
  const flagged: string[] = [];
  for (const row of rows) {
    const card = decodeCard(row);
    if (decayReason(card, card.lastHitAt, card.counterexamples, now)) continue;
    if (!references(card, changed) && !sources.all(card.id).some(row => references(decodeCard(row), changed))) continue;
    if (!card.needsReverification) markDrift(store, card.id);
    flagged.push(card.id);
  }
  return flagged;
}
