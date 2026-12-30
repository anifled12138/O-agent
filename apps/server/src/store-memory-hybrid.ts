import type { DatabaseSync } from 'node:sqlite';
import { literalTerms, memoryRelevance, redactMemory, tokenizeForFts } from '@harness/wiki';
import { decodeCard } from './store-memory-scope.js';
import type { StoredMemory } from './store-memory.js';

const MODEL = 'local-hash-v2';
// Persisted local-hash-v2 vector format. Changing dimensions requires migration.
const DIMS = 128;

export type EmbeddingProvider = (text: string) => Promise<Float32Array | readonly number[]>;

// Include a separator-independent feature so e.g. "cache_key" and "cachekey"
// can meet even without a shared FTS lexeme.
function features(tokens: string) {
  const terms = new Set(tokens.split(' ').filter(Boolean));
  for (const token of terms) {
    const joined = token.replace(/[-._]+/g, '');
    if (joined) terms.add(joined);
  }
  return [...terms];
}

// Signed feature hashing over the same full identifiers, subwords and Han grams as FTS.
function embedTokens(tokens: string) {
  const vector = new Float32Array(DIMS);
  for (const token of features(tokens)) {
    if (!token) continue;
    let hash = 2166136261;
    for (let i = 0; i < token.length; i++) hash = Math.imul(hash ^ token.charCodeAt(i), 16777619);
    hash ^= hash >>> 16;
    const weight = /^\p{Script=Han}$/u.test(token) ? 0.25 : 1;
    vector[hash & (DIMS - 1)] += hash < 0 ? -weight : weight;
  }
  return normalize(vector);
}

export function embedLocal(text: string) {
  return embedTokens(tokenizeForFts(redactMemory(text)));
}

function normalize(vector: Float32Array) {
  let sum = 0;
  for (const value of vector) sum += value * value;
  if (!Number.isFinite(sum) || !vector.length) throw new Error('无效的记忆向量');
  const length = Math.sqrt(sum) || 1;
  for (let i = 0; i < vector.length; i++) vector[i] /= length;
  return vector;
}

function cosine(a: Float32Array, b: Float32Array) {
  if (a.length !== b.length) throw new Error('记忆向量维度不匹配');
  let dot = 0;
  for (let i = 0; i < a.length; i++) dot += a[i] * b[i];
  return dot;
}

function saveVector(db: DatabaseSync, id: string, tokens: string, text: string) {
  const blob = new Uint8Array(embedTokens(tokens).buffer);
  // Exact postings avoid scanning the entire vector table for sparse local
  // features and rule out hash collisions between unrelated words.
  db.prepare('DELETE FROM memory_features WHERE memory_id=?').run(id);
  const terms = [...features(tokens), ...literalTerms(text).map(term => '=' + term)];
  const inserted = db.prepare('INSERT INTO memory_features(term,memory_id) SELECT value,? FROM json_each(?)')
    .run(id, JSON.stringify(terms));
  if (inserted.changes !== terms.length) throw new Error('Incomplete memory feature index');
  const now = new Date().toISOString();
  db.prepare(`INSERT INTO memory_embeddings(memory_id,model,dims,vector_blob,updated_at) VALUES(?,?,?,?,?)
    ON CONFLICT(memory_id) DO UPDATE SET model=excluded.model,dims=excluded.dims,
    vector_blob=excluded.vector_blob,updated_at=excluded.updated_at`).run(id, MODEL, DIMS, blob, now);
  if (!db.prepare(`SELECT 1 FROM memory_embeddings WHERE memory_id=? AND model=? AND dims=?
      AND vector_blob=? AND updated_at=?`).get(id, MODEL, DIMS, blob, now))
    throw new Error('记忆向量校验失败');
}

export function migrateEmbeddings(db: DatabaseSync, rebuilding: boolean) {
  db.exec(`CREATE TABLE IF NOT EXISTS memory_features (
    term TEXT NOT NULL, memory_id TEXT NOT NULL REFERENCES memories(id) ON DELETE CASCADE,
    PRIMARY KEY(term,memory_id)
  ) WITHOUT ROWID;
  CREATE INDEX IF NOT EXISTS features_by_memory ON memory_features(memory_id);
  CREATE TABLE IF NOT EXISTS memory_embeddings (
    memory_id TEXT PRIMARY KEY REFERENCES memories(id) ON DELETE CASCADE,
    model TEXT NOT NULL, dims INTEGER NOT NULL, vector_blob BLOB NOT NULL, updated_at TEXT NOT NULL
  )`);
  if (rebuilding) return;
  // Repair missing vectors and replace stale models on existing installations.
  const missing = db.prepare(`SELECT f.memory_id,f.tokens,m.data FROM memory_fts f JOIN memories m ON m.id=f.memory_id
    LEFT JOIN memory_embeddings e ON e.memory_id=f.memory_id
    WHERE e.memory_id IS NULL OR e.model<>? OR e.dims<>? OR length(e.vector_blob)<>?`).all(MODEL, DIMS, DIMS * 4);
  for (const row of missing) saveVector(db, String(row.memory_id), String(row.tokens), cardText(decodeCard(row)));
}

function cardText(m: StoredMemory) {
  return [m.title, m.content, m.summary, m.subject, m.predicate, ...m.tags].join(' ');
}

export function indexMemory(db: DatabaseSync, m: StoredMemory) {
  const tokens = tokenizeForFts(cardText(m));
  const { lastInsertRowid } = db.prepare('INSERT INTO memory_fts(memory_id,tokens) VALUES(?,?)').run(m.id, tokens);
  // memory_id is UNINDEXED. Scanning by it after every insert makes bulk import quadratic.
  if (!db.prepare('SELECT 1 FROM memory_fts WHERE rowid=? AND memory_id=? AND tokens=?')
    .get(lastInsertRowid, m.id, tokens)) throw new Error('记忆索引校验失败');
  saveVector(db, m.id, tokens, cardText(m));
}

export type Candidate = { card: StoredMemory; score: number };
export type Filter = { sql: string; args: (string | null)[] };

// When the entire query is one identifier, search both its spelling and its
// constituent words. A derived suffix shared by two different identifiers
// (newMarker vs staleMarker) is not itself a literal occurrence of either.
// Natural language and semantic provider matches do not require this condition.
function lookupTerms(query: string, words: string[]) {
  if (words.length <= 1 || !/^[a-z0-9_-]+$/i.test(query.trim())) return words;
  // A compound can also appear with different separators (pageCache vs page_cache).
  // The joined feature identifies it even if none of its subwords stand alone.
  return [...words.map(word => '=' + word), query.trim().toLowerCase().replace(/[-_]/g, '')];
}

export function candidates(db: DatabaseSync, query: string, words: string[], filter: Filter) {
  const lookup = lookupTerms(query, words);
  const literal = lookup !== words;
  const restriction = literal ? 'AND memory_id IN (SELECT memory_id FROM memory_features WHERE term IN (SELECT value FROM json_each(?)))' : '';

  // BM25 breaks ties within the same coverage and heading/tag relevance.
  const rows = db.prepare(`SELECT data,needs_reverification,tokens FROM memory_fts
    CROSS JOIN memories ON id=memory_id WHERE memory_fts MATCH ? ${restriction} AND ${filter.sql}
    ORDER BY rank`).iterate(words.map(w => '"' + w + '"').join(' OR '), ...(literal ? [JSON.stringify(lookup)] : []), ...filter.args);
  const lexical: Candidate[] = [];
  for (const row of rows) {
    const card = decodeCard(row);
    const score = memoryRelevance(words, String(row.tokens), card.title, card.tags);
    if (score) lexical.push({ card, score });
  }
  return lexical.sort((a, b) => b.score - a.score);
}

// Both generators operate on the same visibility/validity boundary, independently
// of FTS hits. The provider path must never send another project's cards.
export function visibleCards(db: DatabaseSync, filter: Filter) {
  return db.prepare(`SELECT data,needs_reverification FROM memories WHERE ${filter.sql}
    ORDER BY recorded_at DESC, id`).all(...filter.args).map(decodeCard);
}

export async function providerScores(query: string, cards: StoredMemory[], provider: EmbeddingProvider) {
  const embed = async (text: string) => normalize(Float32Array.from(await provider(redactMemory(text))));
  const q = await embed(query);
  const scores = new Map<string, number>();
  for (const card of cards) scores.set(card.id, cosine(q, await embed(cardText(card))));
  return scores;
}

export function localScores(db: DatabaseSync, query: string, words: string[], filter: Filter) {
  const q = embedLocal(query);
  const lookup = lookupTerms(query, words);
  const keys = lookup === words ? features(words.join(' ')) : lookup;
  const scores = new Map<string, number>();
  const rows = db.prepare(`SELECT id,vector_blob FROM
    (SELECT DISTINCT memory_id FROM memory_features WHERE term IN (SELECT value FROM json_each(?))) hits
    CROSS JOIN memories ON id=hits.memory_id CROSS JOIN memory_embeddings e ON e.memory_id=id
    WHERE model=? AND dims=? AND ${filter.sql}`).iterate(JSON.stringify(keys), MODEL, DIMS, ...filter.args);
  for (const { id, vector_blob: blob } of rows) {
    if (!(blob instanceof Uint8Array) || blob.byteLength !== DIMS * Float32Array.BYTES_PER_ELEMENT)
      throw new Error('记忆向量缺失');
    scores.set(String(id), cosine(q, new Float32Array(blob.buffer, blob.byteOffset, DIMS)));
  }
  return scores;
}

export function fuseRanks(lexical: Candidate[], scores: Map<string, number>, semantic?: StoredMemory[]) {
  const pool = new Map(lexical.map(({ card }) => [card.id, card]));
  for (const card of semantic ?? []) if ((scores.get(card.id) ?? 0) > 0) pool.set(card.id, card);
  const dense = [...pool.keys()].filter(id => scores.has(id)).sort((a, b) => scores.get(b)! - scores.get(a)!);
  // Cormack et al., SIGIR 2009. One-based reciprocal ranks with k=60.
  const ranks = new Map(lexical.map(({ card }, index) => [card.id, 1 / (61 + index)]));
  dense.forEach((id, index) => ranks.set(id, (ranks.get(id) ?? 0) + 1 / (61 + index)));
  return [...pool.values()].map(card => ({ card, score: ranks.get(card.id)! }));
}
