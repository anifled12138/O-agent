import { traceForReflection, verifiedMethod, type ConversationScope } from '@harness/runtime';
import { isPermissionAdjacentInstruction, learningAllowed } from '@harness/wiki';
import { statSync } from 'node:fs';
import { dirname } from 'node:path';
import type { AgentTurnParams } from './agent-runner.js';
import { canLearn } from './plugins/personal-memory.js';
import { resolveProjectIdentity } from './plugins/project-identity.js';
import { projects } from './project-references.js';

export function attachReflection(params: AgentTurnParams, effectiveBranchId: string | undefined,
  router: NonNullable<ConversationScope['router']>) {
  const { remoteToolExecutor, kernel, store, session } = params;
  const allowed = () => !remoteToolExecutor && (!effectiveBranchId || effectiveBranchId === 'main') && kernel.getPluginState('core:memory') === 'mounted' &&
    canLearn(store.memory, session) && store.getSession(session.id)?.workspaceDir === session.workspaceDir;
  if (!allowed()) return;
  const active = kernel.listActiveCapabilities();
  const known = new Set(active.map(c => c.name));
  const versions = Object.fromEntries(active.map(c => [c.name, c.version]));
  const privacyVersion = store.memory.getPrivacySettings().updatedAt;
  const eligibleProject = (project: string) => learningAllowed(store.memory.getPrivacySettings(), project);
  const scopes = new Set<string>();
  // Explicit existing local paths and indexed project references select retrieval scope.
  // A default session directory is only a fallback, never an ownership boundary.
  for (const ref of projects(store, session.executionNodeId)) {
    if (params.userContent.includes(ref.directory) || params.userContent.includes(ref.name))
      scopes.add(resolveProjectIdentity(ref.directory).projectId);
  }
  for (const match of params.userContent.matchAll(/[A-Za-z]:[\\/][^\s"'`<>]+|\/[^\s"'`<>]+/g)) {
    const target = match[0].replace(/[，。；,;]+$/, '');
    const stat = statSync(target, { throwIfNoEntry: false });
    if (stat) scopes.add(resolveProjectIdentity(stat.isDirectory() ? target : dirname(target)).projectId);
  }
  if (!scopes.size) {
    const latest = store.runtime.getLatestRun(session.id);
    for (const project of latest ? store.runtime.executionProjects(latest.id) : []) scopes.add(project);
  }
  if (!scopes.size) scopes.add(resolveProjectIdentity(session.workspaceDir).projectId);
  if (![...scopes].every(eligibleProject)) return;
  const sourceAllowed = (runId: string) => {
    const run = store.runtime.getRun(runId);
    const source = run && store.getSession(run.sessionId);
    return !!source && canLearn(store.memory, source) && store.runtime.executionProjects(runId).every(eligibleProject);
  };
  const visible = new Set(router.skills.map(s => s.name));
  const history = [...scopes].flatMap(project => store.runtime.reflectionMethods(project, privacyVersion)).filter(row =>
    sourceAllowed(row.source) && sourceAllowed(row.revision) &&
    (!row.method.skill || visible.has(row.method.skill)) && row.method.tools.every(t => known.has(t)) &&
    Object.entries(row.method.capabilityVersions ?? {}).every(([tool, version]) => versions[tool] === version));
  router.methods = history.map(row => ({ ...row.method, revision: row.revision }));
  router.eligible = () => allowed() && [...scopes].every(eligibleProject) &&
    store.memory.getPrivacySettings().updatedAt === privacyVersion;
  router.observe = (runId, tokens, review, skill) => {
    if (!router.eligible?.() || store.memory.excludedTurns(runId).size) return;
    const previous = review && history[review.index];
    if (previous && (!sourceAllowed(previous.source) || !sourceAllowed(previous.revision) ||
        !store.runtime.reflectionMethods(previous.projectId, privacyVersion).some(row => row.methodId === previous.methodId && row.revision === previous.revision))) return;
    const actual = store.runtime.executionProjects(runId);
    if (!actual.every(eligibleProject)) return;
    if (review?.action === 'drop') return previous && store.runtime.recordMethod(previous.projectId, runId, undefined, previous);
    const learned = verifiedMethod(store.runtime.reflectionCalls(runId), known, tokens, skill);
    if (!learned) return;
    learned.capabilityVersions = Object.fromEntries(learned.tools.map(tool => [tool, versions[tool]]));
    if (previous && !previous.method.tools.every(tool => learned.tools.includes(tool))) return;
    const decisions = actual.map(project => store.runtime.recordMethod(project, runId, learned,
      previous?.projectId === project ? previous : undefined));
    return decisions.find(Boolean);
  };
  for (const project of scopes) {
    const prior = store.runtime.previousExecution(project, session.id, privacyVersion);
    if (!prior || !sourceAllowed(prior.id)) continue;
    const calls = store.runtime.reflectionCalls(prior.id);
    const skillTools = new Set(active.filter(c => c.tags?.includes('skill')).map(c => c.name));
    const trace = traceForReflection(prior.status, calls, known, router.skills, skillTools);
    if (trace.tools.length && (prior.status !== 'completed' || trace.tools.some(t => t.errors || t.denied || t.repeatedInputs))) {
      (router.prior ??= []).push(trace);
      router.permit = proposal => !!router.eligible?.() && !isPermissionAdjacentInstruction(JSON.stringify(proposal));
    }
  }
}
