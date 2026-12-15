import { createHash, randomBytes } from 'node:crypto';

/**
 * Deterministic canonical JSON serialization with sorted object keys.
 * Ensures identical semantic values always hash to the exact same digest.
 */
export function canonicalJSON(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJSON(item)).join(',')}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj)
    .filter((k) => obj[k] !== undefined)
    .sort();
  const entries = keys.map((k) => `${JSON.stringify(k)}:${canonicalJSON(obj[k])}`);
  return `{${entries.join(',')}}`;
}

export function sha256Hex(input: string | Uint8Array): string {
  return createHash('sha256').update(input).digest('hex');
}

export function computeDigest(value: unknown): string {
  return `sha256:${sha256Hex(canonicalJSON(value))}`;
}

/**
 * Chained prefix hash for Prefix-Cache discipline and tamper-evident event trees.
 */
export function computePrefixHash(parentPrefixHash: string | null, eventPayload: unknown): string {
  const base = parentPrefixHash ?? 'genesis';
  return `pfx:${sha256Hex(`${base}|${canonicalJSON(eventPayload)}`).slice(0, 32)}`;
}

export function newId(prefix: string): string {
  const ts = Date.now().toString(36);
  const rand = randomBytes(5).toString('hex');
  return `${prefix}_${ts}_${rand}`;
}
