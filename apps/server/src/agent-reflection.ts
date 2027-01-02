import { traceForReflection, verifiedMethod, type ConversationScope } from '@harness/runtime';
import { isPermissionAdjacentInstruction } from '@harness/wiki';
import type { AgentTurnParams } from './agent-runner.js';
import { canLearn } from './plugins/personal-memory.js';

export function attachReflection(params: AgentTurnParams, effectiveBranchId: string | undefined,
  router: NonNullable<ConversationScope['router']>) {
  const { remoteToolExecutor, kernel, store, session } = params;
  const allowed = () => !remoteToolExecutor && (!effectiveBranchId || effectiveBranchId === 'main') && kernel.getPluginState('core:memory') === 'mounted' &&
    canLearn(store.memory, session) && store.getSession(session.id)?.workspaceDir === session.workspaceDir;
  if (!allowed()) return;
  const builtins = kernel.listActiveCapabilities().filter(c => c.tier === 'BUILTIN');
  const known = new Set(builtins.map(c => c.name));
  const privacyVersion = store.memory.getPrivacySettings().updatedAt;
  const visible = new Set(router.skills.map(s => s.name));
  const history = store.runtime.reflectionMethods(session.workspaceDir).filter(row =>
    (!row.method.skill || visible.has(row.method.skill)) && row.method.tools.every(t => known.has(t)));
  router.methods = history.map(row => row.method);
  router.eligible = () => allowed() && store.memory.getPrivacySettings().updatedAt === privacyVersion;
  router.observe = (runId, tokens, review, skill) => {
    const previous = review && history[review.index];
    if (review?.action === 'drop') return store.runtime.recordMethod(session.workspaceDir, runId, undefined, previous);
    const learned = verifiedMethod(store.runtime.reflectionCalls(runId), known, tokens, skill);
    if (!learned) return;
    if (previous && !previous.method.tools.every(tool => learned.tools.includes(tool))) return;
    if (store.memory.excludedTurns(runId).size) return;
    return store.runtime.recordMethod(session.workspaceDir, runId, learned, previous);
  };
  const prior = store.runtime.previousExecution(session.workspaceDir, session.id, privacyVersion);
  if (prior) {
    const excludedTurns = store.memory.excludedTurns(prior.id);
    const calls = store.runtime.reflectionCalls(prior.id).filter(c => !c.turnId || !excludedTurns.has(c.turnId));
    const skillTools = new Set(builtins.filter(c => c.tags?.includes('skill')).map(c => c.name));
    const trace = traceForReflection(prior.status, calls, known, router.skills, skillTools);
    if (trace.tools.length && (prior.status !== 'completed' || trace.tools.some(t => t.errors || t.denied || t.repeatedInputs))) {
      router.prior = [trace];
      router.permit = proposal => !!router.eligible?.() &&
        !isPermissionAdjacentInstruction(JSON.stringify(proposal));
    }
  }
}
