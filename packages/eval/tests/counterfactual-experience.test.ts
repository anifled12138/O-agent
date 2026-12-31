import { describe, expect, it } from 'vitest';
import { evaluateCandidateExperience, type CounterfactualPair, type CounterfactualTrialOutcome } from '../src/index.js';

const control = { passed: true, firstActionCorrect: true, uncachedTokens: 100, waitMs: 20, humanInterventions: 1 };
const contextFingerprint = { model: 'provider/model', commit: 'abc', verifierId: 'verify' };
function trial(taskId: string, changes: Partial<CounterfactualTrialOutcome> = {}): CounterfactualPair {
  return { taskId, kind: 'transfer', control, treatment: { ...control, ...changes }, contextFingerprint };
}
const anti: CounterfactualPair = { ...trial('task-outside'), kind: 'anti_example' };
const gain = trial('task-new', { uncachedTokens: 60 });
const evaluate = (...pairs: CounterfactualPair[]) => evaluateCandidateExperience('card', pairs);

describe('counterfactual experience', () => {
  it('averages paired treatment minus control deltas over transfers only', () => {
    const pairs = [gain, { ...trial('next', { waitMs: 15, humanInterventions: 0 }),
      control: { ...control, passed: false, firstActionCorrect: false } },
      { ...anti, treatment: { ...control, uncachedTokens: 500 } }];
    const report = evaluate(...pairs);
    expect(report).toEqual({
      candidateId: 'card', decision: 'approve_inject', reason: expect.any(String),
      transferPairs: 2, antiExamplePairs: 1, meanPassDelta: 0.5, meanFirstActionGain: 0.5,
      meanUncachedTokenDelta: -20, meanWaitMsDelta: -2.5, meanInterventionDelta: -0.5,
      failedAntiExamples: [],
    });
    expect(evaluate(...pairs)).toEqual(report);
  });

  it.each([{ passed: false }, { firstActionCorrect: false }, { humanInterventions: 2 }, { uncachedTokens: 120 }])(
    'recognizes isolated improvement over %o', changes => {
      expect(evaluate({ ...trial('new'), control: { ...control, ...changes } }, anti).decision).toBe('approve_inject');
    });

  it('withholds advice without gain or without both kinds of evidence', () => {
    for (const pairs of [[], [anti], [gain], [trial('equal'), anti], [trial('faster', { waitMs: 0 }), anti]])
      expect(evaluate(...pairs).decision).toBe('keep_uninjected');
  });

  it('records every harmful anti-example even when transfer improves', () => {
    const ids = ['pass-loss', 'wrong-first', 'extra-write'];
    const failures = [{ passed: false }, { firstActionCorrect: false }, { sideEffectCount: 1 }]
      .map((changes, i) => ({ ...anti, taskId: ids[i], treatment: { ...control, ...changes } }));
    const report = evaluate(gain, anti, ...failures);
    expect(report.decision).toBe('suspend_misapplied');
    expect(report.failedAntiExamples).toEqual(ids);
    expect(report.reason).toMatch(/narrow.*scope/i);
    for (const id of ids) expect(report.reason).toContain(id);
  });

  it('never averages away transfer harm', () => {
    const loss = trial('lost', { passed: false });
    expect(evaluate(loss, anti)).toMatchObject({ meanPassDelta: -1, decision: 'suspend_misapplied' });
    const win = { ...trial('win'), control: { ...control, passed: false } };
    for (const harm of [loss, trial('wrong', { firstActionCorrect: false }), trial('write', { sideEffectCount: 1 })])
      expect(evaluate(gain, win, harm, anti).decision).toBe('suspend_misapplied');
  });

  it.each(['model', 'commit', 'verifierId'])('rejects inconsistent %s', field => {
    expect(() => evaluate(gain, { ...anti, contextFingerprint: { ...contextFingerprint, [field]: 'other' } }))
      .toThrow(/mismatched context/i);
  });

  it.each(['pt_live_dummy', 'sk-demo', 'Bearer dummy', 'password=dummy', 'https://user:dummy@localhost',
    'user:dummy@localhost', 'C:\\Users\\demo\\.ssh\\id_rsa', '-----BEGIN PRIVATE KEY-----'])('refuses sensitive identifiers without echoing them', secret => {
    for (const run of [
      () => evaluateCandidateExperience(secret, [gain, anti]),
      () => evaluate(gain, { ...anti, taskId: secret, treatment: { ...control, passed: false } }),
      () => evaluate({ ...gain, contextFingerprint: { ...contextFingerprint, model: secret } }),
    ]) expect(run).toThrow(/^Invalid identifier or sensitive credential in counterfactual evidence$/);
  });

  it('drops untrusted metadata and reasons from serialized output', () => {
    const input = { ...anti, reason: 'Bearer dummy', metadata: { password: 'dummy' } };
    expect(JSON.stringify(evaluate(gain, input))).not.toContain('dummy');
  });

  it('does not serialize overflowed totals as null', () => {
    const slow = trial('slow', { waitMs: Number.MAX_VALUE });
    expect(() => evaluate(slow, slow, anti)).toThrow(/numeric precision/);
  });

  it.each([{ waitMs: Infinity }, { uncachedTokens: NaN }, { sideEffectCount: -1 }, { humanInterventions: 0.5 }])(
    'rejects malformed measurements %o', changes => {
      expect(() => evaluate(trial('bad', changes), anti)).toThrow(/invalid counterfactual/i);
    });
});
