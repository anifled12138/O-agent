import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { canonicalJSON, computeDigest, computePrefixHash, newId } from '../src/crypto.js';

const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');
const payload = { b: [2, 3], a: 1 };
const canonical = '{"a":1,"b":[2,3]}';

describe('canonicalJSON', () => {
  it('preserves exact bytes and digests across insertion orders', () => {
    for (const value of [payload, { a: 1, b: [2, 3] }]) {
      expect(canonicalJSON(value)).toBe(canonical);
      expect(computeDigest(value)).toBe(`sha256:${sha256(canonical)}`);
    }
    expect(canonicalJSON({ 2: true, 10: [null, -0, 'abc'] }))
      .toBe('{"10":[null,0,"abc"],"2":true}');
  });

  it('writes null for unsupported array elements and holes', () => {
    for (const value of [undefined, () => 1, Symbol()]) {
      const array = [value, 1, undefined];
      expect(canonicalJSON(array)).toBe('[null,1,null]');
      expect(canonicalJSON(array)).toBe(JSON.stringify(array));
    }
    expect(canonicalJSON(new Array(2))).toBe('[null,null]');
  });

  it('omits unsupported properties including values returned by hooks', () => {
    const omitted = { toJSON: () => undefined };
    const value = { a: undefined, b: () => 1, c: Symbol(), d: omitted, e: [omitted] };
    expect(canonicalJSON(value)).toBe('{"e":[null]}');
  });

  it('hashes dates by their ISO strings', () => {
    const first = new Date('2026-01-01T00:00:00.000Z');
    const second = new Date('2026-01-01T00:00:00.001Z');
    for (const date of [first, second]) {
      expect(canonicalJSON(date)).toBe(JSON.stringify(date.toISOString()));
    }
    expect(computeDigest(first)).not.toBe(computeDigest(second));
  });

  it('passes the key to hooks and sorts the returned data recursively', () => {
    const custom = { toJSON: (key: string) => ({ z: key, a: payload }) };
    expect(canonicalJSON(custom)).toBe(`{"a":${canonical},"z":""}`);
    expect(canonicalJSON({ item: custom, list: [custom] }))
      .toBe(`{"item":{"a":${canonical},"z":"item"},"list":[{"a":${canonical},"z":"0"}]}`);
    const self = { x: 1, toJSON() { return this; } };
    expect(canonicalJSON(self)).toBe('{"x":1}');
  });

  it('allows shared references outside the active ancestor path', () => {
    const shared = { b: 1, a: 2 };
    expect(canonicalJSON([shared, shared])).toBe('[{"a":2,"b":1},{"a":2,"b":1}]');
  });

  it('reports circular objects and arrays with an explicit TypeError', () => {
    const object: Record<string, unknown> = {};
    object.self = object;
    const array: unknown[] = [];
    array.push(array);
    for (const value of [object, array]) {
      expect(() => canonicalJSON(value)).toThrow(TypeError);
      expect(() => canonicalJSON(value)).toThrow('Circular reference in canonicalJSON');
    }
  });

  it('returns JSON null for unsupported roots and nonfinite numbers but rejects BigInt', () => {
    for (const value of [undefined, () => 1, Symbol(), NaN, Infinity, -Infinity]) {
      expect(canonicalJSON(value)).toBe('null');
    }
    expect(() => canonicalJSON(1n)).toThrow(TypeError);
  });
});

it('preserves the genesis and chained prefix hash format', () => {
  // The prefix protocol retains the first 32 hex digits of SHA-256.
  const genesis = `pfx:${sha256(`genesis|${canonical}`).slice(0, 32)}`;
  expect(computePrefixHash(null, payload)).toBe(genesis);
  expect(computePrefixHash(genesis, payload)).toBe(`pfx:${sha256(`${genesis}|${canonical}`).slice(0, 32)}`);
});

it('generates distinct IDs with a base36 timestamp and five random bytes', () => {
  const id = newId('event');
  expect(id).toMatch(/^event_[0-9a-z]+_[0-9a-f]{10}$/);
  expect(newId('event')).not.toBe(id);
});
