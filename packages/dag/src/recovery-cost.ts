import type { RuntimeFailureClass, EffectClass } from '@harness/protocol';

export type RecoveryAction = 'retry' | 'repair' | 'trim' | 'review';
export type RecoverySamples = Partial<Record<RecoveryAction, { attempts: number; failed: number; tokens: number }>>;

/** Predict one model round plus fallback work. No automatic file rollback or external replay. */
export function planRecovery(input: {
  kind: RuntimeFailureClass; effects: EffectClass[]; repeated: boolean; cycle: boolean;
  logChars: number; tokensPerRound: number; remainingTokens?: number; impactedSteps: number;
  samples: RecoverySamples;
}) {
  const unit = Math.max(1, Math.ceil(input.tokensPerRound));
  const fallback = unit * Math.max(1, input.impactedSteps);
  const safe = input.effects.every(e => e === 'read_only' || e === 'idempotent');
  const transient = ['timeout','transient_network','external_unavailable'].includes(input.kind);
  const eligible: RecoveryAction[] = ['repair'];
  if (safe && transient && !input.repeated && !input.cycle) eligible.push('retry');
  if (input.logChars > 1200) eligible.push('trim');
  const costs = eligible.map(action => {
    const s = input.samples[action] ?? { attempts: 0, failed: 0, tokens: 0 };
    const saved = action === 'trim' ? Math.floor((input.logChars - 900) / 4) : 0;
    const prior = Math.max(1, unit - saved);
    const next = (prior + s.tokens) / (1 + s.attempts);
    const risk = (s.failed + 1) / (s.attempts + 2);
    return { action, expectedTokens: Math.ceil(next + risk * (action === 'retry' ? unit : fallback)) };
  }).sort((a, b) => a.expectedTokens - b.expectedTokens || Number(b.action === 'retry') - Number(a.action === 'retry'));
  const review = input.effects.includes('irreversible') || input.kind === 'permission_denied'
    || input.kind === 'conflict' || (input.remainingTokens !== undefined && costs[0].expectedTokens > input.remainingTokens);
  return { action: review ? 'review' as const : costs[0].action, costs, impactedSteps: input.impactedSteps };
}
