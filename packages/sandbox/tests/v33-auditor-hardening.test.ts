import { describe, expect, it } from 'vitest';
import { auditCapabilitySource } from '../src/index.js';

function expectBlocked(source: string, tier: 'L1_FRAGMENT' | 'L3_RELEASE', rule: string) {
  const audit = auditCapabilitySource(`// heading\n${source}`, tier);
  expect(audit.passed).toBe(false);
  expect(audit.issues).toContainEqual(expect.objectContaining({ severity: 'error', rule, line: 2 }));
}

describe.each(['L1_FRAGMENT', 'L3_RELEASE'] as const)('%s module rules', tier => {
  it.each([
    ["require('node:dns')", 'no-direct-net'],
    ["import('dns/promises')", 'no-direct-net'],
    ["require('worker_threads')", 'no-child-process'],
    ["import('node:cluster')", 'no-child-process'],
    ["require('node:worker_' + 'threads/subpath')", 'no-child-process'],
  ])('reports %s under %s', (source, rule) => {
    expectBlocked(source, tier, rule);
  });

  it('distinguishes longer module names from worker_threads', () => {
    const audit = auditCapabilitySource("require('node:worker_threads' + 'Extra')", tier);
    expect(audit.issues.map(issue => issue.rule)).toEqual(['no-require']);
  });
});

it.each([
  'crypto.randomInt(10)',
  'crypto.randomFill(buf, cb)',
  'crypto.randomFillSync(buf)',
  "crypto.generateKey('aes', options, cb)",
  "crypto.generateKeySync('aes', options)",
  "crypto.generateKeyPair('rsa', options, cb)",
  "crypto.generateKeyPairSync('rsa', {})",
  "crypto['random' + 'Int'](10)",
])('restricts randomness only at L1 for %s', source => {
  expectBlocked(source, 'L1_FRAGMENT', 'l1-no-nondeterminism');
  expect(auditCapabilitySource(source, 'L3_RELEASE').issues).toEqual([]);
});

it.each([
  "new EventSource('https://example.com')",
  "globalThis['Event' + 'Source']",
])('restricts network access only at L1 for %s', source => {
  expectBlocked(source, 'L1_FRAGMENT', 'l1-no-fetch');
  expect(auditCapabilitySource(source, 'L3_RELEASE').issues).toEqual([]);
});

it.each(["crypto.createHash('sha256')", 'x => Math.abs(x)'])('allows deterministic L1 code: %s', source => {
  expect(auditCapabilitySource(source, 'L1_FRAGMENT')).toMatchObject({ passed: true, issues: [] });
});
