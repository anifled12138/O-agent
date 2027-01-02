import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import type { ModelLimits } from './policy.js';
import bundledSnapshotRaw from './catalog/models-dev-snapshot.json' with { type: 'json' };

export const MODELS_DEV_API_URL = 'https://models.dev/api.json';
// Daily refresh cadence for optional background catalog synchronization.
export const DEFAULT_CATALOG_TTL_MS = 24 * 60 * 60 * 1000;
// Bounded network timeout so unreachable registries never stall background refresh.
const CATALOG_FETCH_TIMEOUT_MS = 15_000;

export interface CompactCatalogEntry {
  /** Native context window in tokens */
  c?: number;
  /** Native max output tokens */
  o?: number;
  /** Supports image/vision input */
  v?: 1;
  /** Supports reasoning/thinking */
  r?: 1;
  /** Supports tool calling */
  t?: 1;
}

export interface CompactCatalogSnapshot {
  source: string;
  updatedAt: string;
  models: Record<string, CompactCatalogEntry>;
}

export interface CatalogMetadata {
  source: string;
  updatedAt: string;
  modelCount: number;
  origin: 'bundled' | 'cache' | 'remote';
}

const PREFERRED_PROVIDERS = [
  'openai',
  'anthropic',
  'google',
  'deepseek',
  'xai',
  'mistral',
  'zhipuai',
  'zhipuai-coding-plan',
  'minimax',
  'minimax-cn',
  'moonshotai',
  'moonshotai-cn',
  'alibaba',
  'alibaba-cn',
  'volcengine',
  'bytedance',
  'siliconflow',
  'siliconflow-cn',
  'openrouter',
];

function isPositiveInt(n: unknown): n is number {
  return typeof n === 'number' && Number.isSafeInteger(n) && n > 0;
}

function extractCompactEntry(raw: unknown): CompactCatalogEntry | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const m = raw as {
    limit?: { context?: unknown; output?: unknown };
    modalities?: { input?: unknown };
    reasoning?: unknown;
    tool_call?: unknown;
  };
  const entry: CompactCatalogEntry = {};
  if (isPositiveInt(m.limit?.context)) entry.c = m.limit.context;
  if (isPositiveInt(m.limit?.output)) entry.o = m.limit.output;
  if (Array.isArray(m.modalities?.input) && m.modalities.input.includes('image')) entry.v = 1;
  if (m.reasoning === true) entry.r = 1;
  if (m.tool_call === true) entry.t = 1;
  return Object.keys(entry).length > 0 ? entry : undefined;
}

export function parseModelsDevApi(
  raw: unknown,
  source = MODELS_DEV_API_URL,
  updatedAt = new Date().toISOString(),
): CompactCatalogSnapshot {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('Invalid models.dev payload');
  }
  const data = raw as Record<string, { models?: Record<string, { id?: unknown }> } | undefined>;
  const models: Record<string, CompactCatalogEntry> = {};
  const bareFallbacks = new Map<string, CompactCatalogEntry>();
  const preferredSet = new Set(PREFERRED_PROVIDERS);

  const ingest = (pVal: { models?: Record<string, { id?: unknown }> } | undefined) => {
    const map = pVal?.models;
    if (!map || typeof map !== 'object') return;
    for (const [mKey, entryRaw] of Object.entries(map)) {
      const idRaw = typeof entryRaw?.id === 'string' && entryRaw.id.trim() ? entryRaw.id : mKey;
      const id = idRaw.trim().toLowerCase();
      if (!id) continue;
      const entry = extractCompactEntry(entryRaw);
      if (!entry) continue;
      if (!models[id]) models[id] = entry;
      const slash = id.lastIndexOf('/');
      if (slash !== -1) {
        const bare = id.slice(slash + 1).trim();
        if (bare && !bareFallbacks.has(bare)) bareFallbacks.set(bare, entry);
      }
    }
  };

  for (const pKey of PREFERRED_PROVIDERS) {
    if (data[pKey]) ingest(data[pKey]);
  }
  for (const [pKey, pVal] of Object.entries(data)) {
    if (!preferredSet.has(pKey)) ingest(pVal);
  }
  for (const [bare, entry] of bareFallbacks.entries()) {
    if (!models[bare]) models[bare] = entry;
  }

  if (Object.keys(models).length === 0) {
    throw new Error('models.dev payload contained zero valid models');
  }

  return { source, updatedAt, models };
}

function isValidCompactSnapshot(raw: unknown): raw is CompactCatalogSnapshot {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false;
  const obj = raw as Record<string, unknown>;
  if (typeof obj.updatedAt !== 'string' || typeof obj.source !== 'string') return false;
  if (!obj.models || typeof obj.models !== 'object' || Array.isArray(obj.models)) return false;
  return Object.keys(obj.models as Record<string, unknown>).length > 0;
}

const bundledSnapshot: CompactCatalogSnapshot = bundledSnapshotRaw as unknown as CompactCatalogSnapshot;

let activeSnapshot: CompactCatalogSnapshot = bundledSnapshot;
let activeOrigin: 'bundled' | 'cache' | 'remote' = 'bundled';
let refreshTimer: ReturnType<typeof setInterval> | undefined;
let inflightRefresh: Promise<CatalogMetadata> | undefined;

function stripSuffixes(id: string): string[] {
  const variants: string[] = [];
  const push = (s: string) => {
    if (s && !variants.includes(s)) variants.push(s);
  };
  push(id);
  // Strip OpenRouter / relay routing tags like :free, :beta, :extended, :thinking
  const noTag = id.replace(/:[a-z0-9._-]+$/i, '');
  push(noTag);
  // Strip date/latest release suffixes (-2025-04-16, -20251001, -latest)
  for (const base of [id, noTag]) {
    push(base.replace(/-(?:\d{4}-\d{2}-\d{2}|\d{8}|latest)$/i, ''));
  }
  return variants;
}

/**
 * Generates normalized lookup candidates in priority order:
 * exact ID -> suffix-stripped -> progressively stripped slash-namespace prefixes
 * (e.g. `Pro/deepseek-ai/DeepSeek-V3` -> `deepseek-ai/deepseek-v3` -> `deepseek-v3`,
 * `MiniMax/MiniMax-M1` -> `minimax-m1`, `ZHIPU/glm-4.7` -> `glm-4.7`).
 * Never performs arbitrary hyphen-prefix or substring matching.
 */
export function normalizeCatalogCandidates(id: string): string[] {
  const trimmed = id.trim().toLowerCase();
  if (!trimmed) return [];
  const out: string[] = [];
  const add = (candidate: string) => {
    if (candidate && !out.includes(candidate)) out.push(candidate);
  };

  for (const v of stripSuffixes(trimmed)) add(v);

  let rest = trimmed;
  while (rest.includes('/')) {
    rest = rest.slice(rest.indexOf('/') + 1).trim();
    if (!rest) break;
    for (const v of stripSuffixes(rest)) add(v);
  }

  return out;
}

export function lookupExternalCatalog(id: string): ModelLimits {
  const models = activeSnapshot.models;
  for (const candidate of normalizeCatalogCandidates(id)) {
    const entry = models[candidate];
    if (!entry) continue;
    const limits: ModelLimits = {};
    if (isPositiveInt(entry.c)) limits.native = entry.c;
    if (isPositiveInt(entry.o)) limits.output = entry.o;
    if (entry.v === 1) limits.vision = true;
    if (entry.r === 1) limits.reasoning = true;
    if (entry.t === 1) limits.tools = true;
    return limits;
  }
  return {};
}

export function getCatalogMetadata(): CatalogMetadata {
  return {
    source: activeSnapshot.source,
    updatedAt: activeSnapshot.updatedAt,
    modelCount: Object.keys(activeSnapshot.models).length,
    origin: activeOrigin,
  };
}

function snapshotTimestamp(snapshot: CompactCatalogSnapshot): number {
  const ts = Date.parse(snapshot.updatedAt);
  return Number.isFinite(ts) ? ts : 0;
}

export async function refreshModelCatalog(options?: {
  cacheFilePath?: string;
  fetchUrl?: string;
  signal?: AbortSignal;
}): Promise<CatalogMetadata> {
  if (inflightRefresh) return inflightRefresh;
  const fetchUrl = options?.fetchUrl ?? MODELS_DEV_API_URL;
  inflightRefresh = (async () => {
    const timeoutSignal = AbortSignal.timeout(CATALOG_FETCH_TIMEOUT_MS);
    const signal = options?.signal ? AbortSignal.any([options.signal, timeoutSignal]) : timeoutSignal;
    const res = await fetch(fetchUrl, { signal, headers: { Accept: 'application/json' } });
    if (!res.ok) {
      await res.body?.cancel();
      throw new Error(`models.dev HTTP ${res.status}`);
    }
    const raw = await res.json();
    const snapshot = parseModelsDevApi(raw, fetchUrl);
    if (options?.cacheFilePath) {
      await mkdir(dirname(options.cacheFilePath), { recursive: true });
      const tmpPath = `${options.cacheFilePath}.${process.pid}.${Date.now()}.tmp`;
      await writeFile(tmpPath, JSON.stringify(snapshot), 'utf8');
      await rename(tmpPath, options.cacheFilePath);
    }
    activeSnapshot = snapshot;
    activeOrigin = 'remote';
    return getCatalogMetadata();
  })();
  try {
    return await inflightRefresh;
  } finally {
    inflightRefresh = undefined;
  }
}

export async function initModelCatalogCache(options: {
  cacheFilePath: string;
  ttlMs?: number;
  fetchUrl?: string;
  skipNetwork?: boolean;
}): Promise<CatalogMetadata> {
  const ttlMs = options.ttlMs ?? DEFAULT_CATALOG_TTL_MS;
  let cacheAgeMs = Infinity;

  try {
    const raw = await readFile(options.cacheFilePath, 'utf8');
    const parsed = JSON.parse(raw);
    if (isValidCompactSnapshot(parsed)) {
      const cachedTs = snapshotTimestamp(parsed);
      const bundledTs = snapshotTimestamp(bundledSnapshot);
      if (cachedTs >= bundledTs) {
        activeSnapshot = parsed;
        activeOrigin = 'cache';
      }
      if (cachedTs > 0) {
        cacheAgeMs = Math.max(0, Date.now() - cachedTs);
      }
    }
  } catch {
    // Missing or unreadable cache file is expected on first boot; fall back to bundled snapshot.
  }

  const isTestEnv = Boolean(process.env.VITEST || process.env.NODE_ENV === 'test');
  if (!options.skipNetwork && !isTestEnv) {
    const triggerBackgroundRefresh = () => {
      void refreshModelCatalog({
        cacheFilePath: options.cacheFilePath,
        fetchUrl: options.fetchUrl,
      }).catch(() => {
        // Silent fallback: keep bundled or previously cached snapshot when offline.
      });
    };
    if (cacheAgeMs >= ttlMs) {
      triggerBackgroundRefresh();
    }
    stopModelCatalogRefresh();
    refreshTimer = setInterval(triggerBackgroundRefresh, ttlMs);
    refreshTimer.unref?.();
  }

  return getCatalogMetadata();
}

export function stopModelCatalogRefresh(): void {
  if (refreshTimer) {
    clearInterval(refreshTimer);
    refreshTimer = undefined;
  }
}

export function resetModelCatalogForTest(): void {
  stopModelCatalogRefresh();
  activeSnapshot = bundledSnapshot;
  activeOrigin = 'bundled';
}
