import { resolveSubagentModelRouting, routeSubagent, type AgentTask, type Role,
  type RoutingModel, type SubagentRouting } from '@harness/agents';
import { allowsEffort, keyOptional } from '@harness/provider';
import type { HarnessStore } from './store.js';
import type { CustomSubagentDispatcher } from './plugins/meta-tools.js';

function catalog(store: HarnessStore, mockParent: boolean) {
  return store.listProviders().flatMap(provider => provider.models.map(model => ({
    providerId: provider.id, model: model.id, displayName: model.displayName,
    isDefault: model.id === provider.model, enabled: model.enabled,
    usable: (mockParent || provider.kind !== 'mock') && !model.missingUpstream && model.limits?.tools !== false &&
      (provider.hasApiKey || keyOptional(provider.kind, provider.baseUrl)),
    supportsReasoning: model.supportsReasoning, limits: model.limits,
  })));
}

export async function dispatchRoutedSubagents(store: HarnessStore, dispatch: CustomSubagentDispatcher,
  input: Parameters<CustomSubagentDispatcher>[0]) {
  const { id: providerId, model } = input.modelClient.config;
  const candidates = catalog(store, input.modelClient.config.kind === 'mock');
  const decisions: SubagentRouting[] = [];
  const route = (role: Role) => {
    const profiles: RoutingModel[] = candidates.map(c => ({
      ...c, usable: c.usable && (!role.defaultEffort ||
        Boolean(c.supportsReasoning && allowsEffort(c.limits, role.defaultEffort))),
    }));
    const decision = resolveSubagentModelRouting({ providerId, model }, role, profiles);
    decisions.push(decision);
    return decision;
  };
  const result = await dispatch({ ...input, args: { ...input.args, [routeSubagent]: route } });
  // prepareBatch and Promise.all preserve input order even for concurrent launches.
  type Result = AgentTask | { async: true; taskId: string; status: string };
  const project = (task: Result, index: number) => {
    if ('async' in task) return { ...task, routing: decisions[index] };
    const { id, roleId, roleName, mode, status, error, summary, routing, modelUsed, artifactPaths,
      worktreePath, branchName, changedFiles } = task;
    return { id, roleId, roleName, mode, status, error, summary, routing, modelUsed, artifactPaths,
      worktreePath, branchName, changedFiles, tests: task.tests.map(({ command, exitCode }) => ({ command, exitCode })) };
  };
  const output = result.output as Result | { tasks: Result[] };
  return { ...result, output: 'tasks' in output ? { tasks: output.tasks.map(project) } : project(output, 0) };
}
