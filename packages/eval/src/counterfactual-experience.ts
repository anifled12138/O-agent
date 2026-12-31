export interface CounterfactualTrialOutcome {
  passed: boolean;
  firstActionCorrect: boolean;
  uncachedTokens: number;
  waitMs: number;
  humanInterventions: number;
  sideEffectCount?: number;
}

export interface CounterfactualPair {
  taskId: string;
  kind: 'transfer' | 'anti_example';
  control: CounterfactualTrialOutcome;
  treatment: CounterfactualTrialOutcome;
  contextFingerprint: { model: string; commit: string; verifierId: string };
}

export type CounterfactualDecision = 'approve_inject' | 'keep_uninjected' | 'suspend_misapplied';

// Only identifiers can reach the report. Never interpolate rejected input into errors.
// Match key boundaries explicitly so ordinary IDs like "task-1" remain valid.
function checkIdentifier(value: string) {
  if (typeof value !== 'string' || !value.trim() ||
      /[\p{Cc}\p{Cf}\u00b7]/u.test(value) ||
      /pt_live_|(?:^|[^a-z0-9])(?:sk-|gh[pousr]_|github_pat_)|bearer\s|private key/i.test(value) ||
      /:\/\/[^/]*@|:[^/\s@]+@|(?:^|[^\w])eyJ[\w-]+\.[\w-]+\.[\w-]+/i.test(value) ||
      /(?:password|passwd|token|secret|api[_ -]?key|authorization|cookie|credential|密码|密钥)["']?\s*[:=\s]/i.test(value) ||
      /(?:^|[\\/])(?:\.ssh|\.env|\.aws|\.netrc|\.git-credentials)\b|[a-z]:\\|^[/~\\]|\/(?:Users|home)\//i.test(value))
    throw new Error('Invalid identifier or sensitive credential in counterfactual evidence');
}

function checkOutcome(outcome: CounterfactualTrialOutcome) {
  if (typeof outcome.passed !== 'boolean' || typeof outcome.firstActionCorrect !== 'boolean' ||
      !Number.isFinite(outcome.waitMs) || outcome.waitMs < 0 ||
      [outcome.uncachedTokens, outcome.humanInterventions,
        outcome.sideEffectCount === undefined ? 0 : outcome.sideEffectCount]
        .some(n => !Number.isSafeInteger(n) || n < 0))
    throw new Error('Invalid counterfactual trial outcome');
}

/** Score recorded outcomes only. The runner must isolate both arms on the same
 * sanitized snapshot and environment. Omitted side-effect counts denote zero. */
export function evaluateCandidateExperience(candidateId: string, pairs: readonly CounterfactualPair[]) {
  checkIdentifier(candidateId);
  const reference = pairs[0]?.contextFingerprint;
  const failedAntiExamples: string[] = [];
  const failedTransfers: string[] = [];
  let transferPairs = 0;
  let pass = 0;
  let first = 0;
  let tokens = 0;
  let wait = 0;
  let interventions = 0;

  for (const { taskId, kind, contextFingerprint: context, control, treatment } of pairs) {
    checkIdentifier(taskId);
    for (const field of ['model', 'commit', 'verifierId'] as const) {
      checkIdentifier(context[field]);
      if (context[field] !== reference[field]) throw new Error('Mismatched context fingerprint: ' + field);
    }
    checkOutcome(control);
    checkOutcome(treatment);
    const passDelta = Number(treatment.passed) - Number(control.passed);
    const firstDelta = Number(treatment.firstActionCorrect) - Number(control.firstActionCorrect);
    const regressed = passDelta < 0 || firstDelta < 0 ||
      (treatment.sideEffectCount ?? 0) > (control.sideEffectCount ?? 0);
    if (kind === 'anti_example') {
      if (regressed) failedAntiExamples.push(taskId);
      continue;
    }
    if (kind !== 'transfer') throw new Error('Unknown counterfactual pair kind');
    if (regressed) failedTransfers.push(taskId);
    transferPairs++;
    pass += passDelta;
    first += firstDelta;
    tokens += treatment.uncachedTokens - control.uncachedTokens;
    wait += treatment.waitMs - control.waitMs;
    interventions += treatment.humanInterventions - control.humanInterventions;
    // JSON turns non-finite numbers into null, and unsafe integer totals can hide a loss.
    if (!Number.isFinite(wait) || !Number.isSafeInteger(tokens) || !Number.isSafeInteger(interventions))
      throw new Error('Counterfactual totals exceed numeric precision');
  }

  const antiExamplePairs = pairs.length - transferPairs;
  function report(decision: CounterfactualDecision, reason: string) {
    const mean = (sum: number) => transferPairs ? sum / transferPairs : 0;
    return {
      candidateId, decision, reason, transferPairs, antiExamplePairs,
      meanPassDelta: mean(pass), meanFirstActionGain: mean(first),
      meanUncachedTokenDelta: mean(tokens), meanWaitMsDelta: mean(wait),
      meanInterventionDelta: mean(interventions), failedAntiExamples,
    };
  }

  // Individual failures cannot be cancelled out by wins on unrelated tasks.
  if (failedAntiExamples.length || failedTransfers.length) {
    const culprits = [...failedAntiExamples, ...failedTransfers];
    return report('suspend_misapplied', 'Regression on ' + JSON.stringify(culprits) +
      '. Narrow the scope to exclude these cases and recheck before restoring.');
  }
  if (!transferPairs || !antiExamplePairs)
    return report('keep_uninjected', 'Both transfer and anti-example evidence are required.');
  if (pass > 0 || first > 0 || tokens < 0 || interventions < 0)
    return report('approve_inject', 'Transfer improved without a correctness or side-effect regression.');
  return report('keep_uninjected', 'No transfer gain in passing, first actions, uncached tokens or interventions.');
}
