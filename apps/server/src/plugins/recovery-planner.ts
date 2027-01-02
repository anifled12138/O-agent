import { planRecovery, type RecoverySamples, type RecoveryAction } from '@harness/dag';
import type { KernelPlugin } from '@harness/kernel';
import type { RuntimeHookRegistry } from '@harness/runtime';
import type { HarnessStore } from '../store.js';
import { hasHistoricalEffects, inspectRecovery } from '../recovery-evidence.js';

const hints = {
  retry: '仅在检查服务已恢复后重试一次，仍失败则改换方案。',
  repair: '先定位失败原因，修正输入或实现后验证，避免原样重复。',
  trim: '已缩短本轮失败日志。根据首尾错误定位问题，必要时按行读取细节。',
  review: '请停止重复调用，说明阻塞原因和需用户核实的事项。不要覆盖外部修改或重复外部操作。',
};

export function recoveryPlugin(store: HarnessStore, hooks: RuntimeHookRegistry): KernelPlugin {
  return { id: 'core:recovery-planner', name: '自适应恢复', setup(_kernel, scope) {
    const pending = new Map<string, { key: string; action: RecoveryAction; tokens: number; tools: Set<string> }>();
    hooks.register({
      id: 'core:recovery-planner',
      afterToolBatch(ctx) {
        const { runId, sessionId, recovery, usage, stepId } = ctx;
        const previous = pending.get(runId);
        const outcomes = recovery?.outcomes ?? [];
        const retries = outcomes.filter(o => previous?.tools.has(o.name));
        // An unrelated read does not demonstrate recovery.
        if (previous && (retries.some(o => !o.ok) || [...previous.tools].every(name => retries.some(o => o.name === name)))) {
          pending.delete(runId);
          const samples = store.getSetting<RecoverySamples>(previous.key, {});
          const stats = samples[previous.action] ??= { attempts: 0, failed: 0, tokens: 0 };
          stats.attempts++;
          stats.failed += Number(retries.some(o => !o.ok) || ctx.allToolsFailed || !!ctx.cycle);
          stats.tokens += Math.max(0, usage.totalTokens - previous.tokens);
          store.setSetting(previous.key, samples);
        }
        if (!recovery || ctx.stopReason || (!ctx.allToolsFailed && !ctx.cycle)) return;
        const session = store.getSession(sessionId);
        let impact: ReturnType<typeof inspectRecovery> | undefined;
        let blocked = true;
        try {
          if (session && stepId) impact = inspectRecovery(store, session, { kind: 'step', id: stepId });
          blocked = impact ? impact.blockedInvocationIds.length > 0 : !session || hasHistoricalEffects(store, session);
        } catch (error) {
          if (!(error instanceof Error && error.message.includes('Missing or uncertain workspace head'))) throw error;
          ctx.advise('当前缺少可靠的工作区基线。请只读核实磁盘与已安装版本，避免覆盖外部修改或重复副作用。');
          return;
        }
        const kind = recovery.failures[0]?.kind ?? 'execution_error';
        const key = 'recovery:observations:' + kind;
        const max = recovery.budget.maxTotalTokens;
        const plan = planRecovery({
          kind, cycle: !!ctx.cycle, repeated: ctx.identicalBatches > 1,
          effects: blocked ? ['irreversible'] : recovery.failures.map(f => f.effect),
          logChars: Math.max(0, ...recovery.failures.map(f => f.chars)),
          tokensPerRound: usage.totalTokens / Math.max(1, usage.modelRequests),
          remainingTokens: max === undefined ? undefined : max - usage.totalTokens,
          impactedSteps: impact?.invalidatedIds.length ?? 1, samples: store.getSetting(key, {}),
        });
        if (plan.action === 'trim') recovery.shortenFailedOutputs();
        if (plan.action !== 'review') pending.set(runId, { key, action: plan.action, tokens: usage.totalTokens,
          tools: new Set(outcomes.map(o => o.name)) });
        store.setSetting('recovery:last:' + sessionId, { ...plan, kind, runId, stepId, stepIndex: ctx.stepIndex });
        ctx.advise(hints[plan.action] + (impact ? ' 受影响步骤数：' + plan.impactedSteps : ''));
      },
      onRunEnd({ runId }) { pending.delete(runId); },
    }, scope);
  }};
}
