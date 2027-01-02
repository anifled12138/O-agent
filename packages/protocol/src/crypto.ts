import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex } from '@noble/hashes/utils.js';

/**
 * Deterministic canonical JSON serialization with sorted object keys.
 * Values omitted from objects become null in arrays and at the root.
 */
export function canonicalJSON(value: unknown): string {
  const ancestors = new WeakSet<object>();

  function serialize(item: unknown, key: string): string | undefined {
    // Like JSON.stringify, apply the hook once per property, before cycle detection.
    if (item !== null && typeof item === 'object') {
      const { toJSON } = item as { toJSON?: unknown };
      if (typeof toJSON === 'function') item = Reflect.apply(toJSON, item, [key]);
    }
    if (item === null || typeof item !== 'object') return JSON.stringify(item);

    if (ancestors.has(item)) throw new TypeError('Circular reference in canonicalJSON');
    ancestors.add(item);
    try {
      const entries: string[] = [];
      if (Array.isArray(item)) {
        // Visit sparse slots too, so holes are encoded as null.
        const length = item.length;
        for (let i = 0; i < length; i++) {
          entries.push(serialize(item[i], String(i)) ?? 'null');
        }
        return `[${entries.join(',')}]`;
      }
      const obj = item as Record<string, unknown>;
      for (const name of Object.keys(obj).sort()) {
        const encoded = serialize(obj[name], name);
        if (encoded !== undefined) entries.push(`${JSON.stringify(name)}:${encoded}`);
      }
      return `{${entries.join(',')}}`;
    } finally {
      ancestors.delete(item);
    }
  }

  return serialize(value, '') ?? 'null';
}

export function sha256Hex(input: string | Uint8Array): string {
  return bytesToHex(sha256(input));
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
  // Preserve the existing ID wire format: five random bytes encoded as ten hex digits.
  const rand = bytesToHex(globalThis.crypto.getRandomValues(new Uint8Array(5)));
  return `${prefix}_${ts}_${rand}`;
}
