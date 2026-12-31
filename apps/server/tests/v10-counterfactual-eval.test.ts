import { expect, it } from 'vitest';
import { evaluateCandidateExperience, type CounterfactualPair } from '@harness/eval';
import { applyCounterfactualVerdict, selectMemory } from '@harness/wiki';
import type { MemoryLifecycleStatus, MemoryRecord } from '@harness/protocol';

const control = { passed: true, firstActionCorrect: true, uncachedTokens: 50, waitMs: 10, humanInterventions: 0 };
const transfer: CounterfactualPair = {
  taskId: 'new-task', kind: 'transfer', contextFingerprint: { model: 'm', commit: 'abc', verifierId: 'v' },
  control, treatment: { ...control, uncachedTokens: 30 },
};
const outside: CounterfactualPair = { ...transfer, taskId: 'similar-outside', kind: 'anti_example', treatment: control };

function injected(status: MemoryLifecycleStatus) {
  const record: MemoryRecord = {
    id: 'card', status, enabled: status === 'active', pinned: true, kind: 'decision', scope: 'workspace',
    source: 'auto_distilled', title: 'Correction', content: 'Check workspace settings', tags: [],
    confidence: 1, hits: 0, createdAt: '2026-01-01', updatedAt: '2026-01-01',
  };
  return selectMemory([record], '', Infinity, text => text.length).block;
}

it('admits verified advice, archives misuse and leaves restoration to the user', () => {
  const good = evaluateCandidateExperience('card', [transfer, outside]);
  const active = applyCounterfactualVerdict('candidate', good.decision);
  expect(injected(active)).toContain('Check workspace settings');
  const bad = evaluateCandidateExperience('card', [transfer, {
    ...outside, treatment: { ...control, passed: false },
  }]);
  expect(bad.failedAntiExamples).toEqual(['similar-outside']);
  const archived = applyCounterfactualVerdict(active, bad.decision);
  expect(archived).toBe('archived');
  expect(injected(archived)).toBeUndefined();
  expect(applyCounterfactualVerdict(archived, good.decision)).toBe('archived');
  expect(injected('active')).toContain('Check workspace settings');
});

it('keeps equivalent advice out of context', () => {
  const report = evaluateCandidateExperience('card', [{ ...transfer, treatment: control }, outside]);
  expect(report.decision).toBe('keep_uninjected');
  const status = applyCounterfactualVerdict('candidate', report.decision);
  expect(status).toBe('candidate');
  expect(injected(status)).toBeUndefined();
});

it('rejects mismatches and credentials before a verdict reaches the wiki', () => {
  for (const pair of [{ ...outside, contextFingerprint: { ...outside.contextFingerprint, commit: 'other' } },
    { ...outside, taskId: 'pt_live_dummy' }]) {
    expect(() => applyCounterfactualVerdict('candidate',
      evaluateCandidateExperience('card', [transfer, pair]).decision)).toThrow();
  }
});
