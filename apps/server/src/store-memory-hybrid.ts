import type { DatabaseSync } from 'node:sqlite';
import { memoryRelevance, redactMemory, tokenizeForFts } from '@harness/wiki';
import { decodeCard } from './store-memory-scope.js';
import type { StoredMemory } from './store-memory.js';

const MODEL = 'local-hash-v1';
const DIMS = 128;
const POOL = 128;
export type EmbeddingProvider = (text: string) => Promise<Float32Array | readonly number[]>;

// Signed feature hashing over the same full identifiers, subwords and Han grams as FTS.
function embedTokens(tokens: string) {
  const vector = new Float32Array(DIMS);
  for (const token of tokens.split(' ')) {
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

function saveVector(db: DatabaseSync, id: string, tokens: string) {
  const blob = new Uint8Array(embedTokens(tokens).buffer);
  const now = new Date().toISOString();
  db.prepare(`INSERT INTO memory_embeddings(memory_id,model,dims,vector_blob,updated_at) VALUES(?,?,?,?,?)
    ON CONFLICT(memory_id) DO UPDATE SET model=excluded.model,dims=excluded.dims,
    vector_blob=excluded.vector_blob,updated_at=excluded.updated_at`).run(id, MODEL, DIMS, blob, now);
  if (!db.prepare(`SELECT 1 FROM memory_embeddings WHERE memory_id=? AND model=? AND dims=?
      AND vector_blob=? AND updated_at=?`).get(id, MODEL, DIMS, blob, now))
    throw new Error('记忆向量校验失败');
}

export function migrateEmbeddings(db: DatabaseSync, rebuilding: boolean) {
  db.exec(`CREATE TABLE IF NOT EXISTS memory_embeddings (
    memory_id TEXT PRIMARY KEY REFERENCES memories(id) ON DELETE CASCADE,
    model TEXT NOT NULL, dims INTEGER NOT NULL, vector_blob BLOB NOT NULL, updated_at TEXT NOT NULL
  )`);
  if (rebuilding) return;
  // Repair missing vectors and replace stale models on existing installations.
  const missing = db.prepare(`SELECT f.memory_id,f.tokens FROM memory_fts f
    LEFT JOIN memory_embeddings e ON e.memory_id=f.memory_id
    WHERE e.memory_id IS NULL OR e.model<>? OR e.dims<>? OR length(e.vector_blob)<>?`).all(MODEL, DIMS, DIMS * 4);
  for (const row of missing) saveVector(db, String(row.memory_id), String(row.tokens));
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
  saveVector(db, m.id, tokens);
}

type Candidate = { card: StoredMemory; score: number };
export type Filter = { sql: string; args: (string | null)[] };

export function candidates(db: DatabaseSync, words: string[], filter: Filter, hybrid = true) {
  // FTS5's rank column defaults to BM25. Force the virtual table to drive the
  // join so SQLite can stream in rank order, applying visibility BEFORE LIMIT.
  const rows = db.prepare(`SELECT data,needs_reverification,tokens FROM memory_fts
    CROSS JOIN memories ON id=memory_id WHERE memory_fts MATCH ? AND ${filter.sql}
    ORDER BY ${hybrid ? 'rank' : 'recorded_at DESC, id'} LIMIT ?`).all(words.map(w => '"' + w + '"').join(' OR '), ...filter.args, hybrid ? POOL : -1);
  const pool: Candidate[] = [];
  for (const row of rows) {
    const card = decodeCard(row);
    const score = memoryRelevance(words, String(row.tokens), card.title, card.tags);
    if (score) pool.push({ card, score });
  }
  return pool;
}

// Explicit opt-in. Provider vectors are transient, never mixed into the local index.
// Recheck the live pool after await so deletion, editing or expiry cannot be undone.
export async function providerScores(query: string, pool: Candidate[], provider: EmbeddingProvider) {
  const embed = async (text: string) => normalize(Float32Array.from(await provider(redactMemory(text))));
  const q = await embed(query);
  const scores = new Map<string, number>();
  for (const { card } of pool) {
    const text = cardText(card);
    scores.set(text, cosine(q, await embed(text)));
  }
  return scores;
}

export function fuseRanks(db: DatabaseSync, query: string, pool: Candidate[], scores?: Map<string, number>) {
  const q = embedLocal(query);
  const lookup = db.prepare('SELECT vector_blob FROM memory_embeddings WHERE memory_id=? AND model=? AND dims=?');
  const dense = pool.map(({ card }, i) => {
    if (scores) {
      const score = scores.get(cardText(card));
      if (score === undefined) throw new Error('记忆候选已变化，请重试');
      return { i, score };
    }
    const blob = lookup.get(card.id, MODEL, DIMS)?.vector_blob;
    if (!(blob instanceof Uint8Array) || blob.byteLength !== DIMS * 4) throw new Error('记忆向量缺失');
    return { i, score: cosine(q, new Float32Array(blob.buffer, blob.byteOffset, DIMS)) };
  });
  dense.sort((a, b) => b.score - a.score);
  dense.forEach(({ i }, rank) => {
    // One-based reciprocal ranks with k=60. Tie order stays BM25.
    pool[i].score = 1 / (61 + i) + 1 / (61 + rank);
  });
}
