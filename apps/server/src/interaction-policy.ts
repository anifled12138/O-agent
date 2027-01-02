import { memoryQueryTerms, redactMemory } from '@harness/wiki';
import { computeDigest } from '@harness/protocol';

// A model can propose vocabulary and combinations of conditions, never executable code.
export type Rule = { scenes: string[]; decisions: string[]; avoid: string[]; match?: 'phrase' };
export type Policy = {
  active: Rule;
  trial?: Rule;
  trialEvidence?: string[];
  previous?: Rule;
  outcome?: 'promoted' | 'rejected' | 'rolled_back';
};

export function parseRule(input: unknown): Rule | undefined {
  if (!input || typeof input !== 'object') return;
  const { scenes, decisions, avoid, match } = input as Rule;
  if (match !== undefined && match !== 'phrase' && match !== 'terms') return;
  for (const list of [scenes, decisions, avoid]) {
    if (!Array.isArray(list) || !list.length || !list.every(x => typeof x === 'string' &&
        x === x.trim() && x === redactMemory(x) && !/[\r\n<>@]/.test(x) && memoryQueryTerms(x).length)) return;
  }
  return { ...(match === 'phrase' && { match }), scenes: [...new Set(scenes)], decisions: [...new Set(decisions)], avoid: [...new Set(avoid)] };
}

export function applies(rule: Rule, query: string) {
  const terms = new Set(memoryQueryTerms(query));
  const matches = (phrases: string[], exact = false) => phrases.some(p => {
    if (exact) return query.toLowerCase().includes(p.toLowerCase());
    const words = memoryQueryTerms(p);
    return words.length && words.every(w => terms.has(w));
  });
  return !!terms.size && !matches(rule.avoid) && matches(rule.scenes, rule.match === 'phrase') && matches(rule.decisions, rule.match === 'phrase');
}

export function policyTags(policy?: Policy) {
  return ['inferred-interaction', ...(policy ? [...policy.active.scenes, ...policy.active.decisions] : [])];
}

// Compare only against prior independent choices, never against labels supplied
// by the proposal. A challenger cannot lift exclusions of the current version.
export function propose(policy: Policy, candidate: Rule, evidence: string[]): Policy {
  const trial = { ...candidate, avoid: [...new Set([...policy.active.avoid, ...candidate.avoid])] };
  return computeDigest(policy.active) === computeDigest(trial) ? policy : { ...policy, trial, trialEvidence: evidence };
}

export function probe(policy: Policy, positive: string[], negative: string[]): Policy {
  const { active, previous, trial } = policy;
  const regression = (old: Rule, next: Rule) =>
    positive.some(q => applies(old, q) && !applies(next, q)) ||
    negative.some(q => !applies(old, q) && applies(next, q));
  if (previous && regression(previous, active)) return { active: previous, outcome: 'rolled_back' };
  if (!trial || !positive.length || !negative.length) return policy;
  if (regression(active, trial)) return { active, previous, outcome: 'rejected' };
  if (regression(trial, active)) return { active: trial, previous: active, outcome: 'promoted' };
  return policy;
}
