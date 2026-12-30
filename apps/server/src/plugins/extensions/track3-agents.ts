import { newId, type ModelUsage } from '@harness/protocol';
import { prepareBatch, resolveRole, routeModel, executeTask, createAgentTask, runFanOutSubagents,
  type FanOutService, type Execution, type AgentTask, type Role, type SubagentOrchestratorService } from '@harness/agents';
import { policyAuthorizer, type ApprovalBroker } from '../../approval.js';
import type { CustomSubagentDispatcher, PromptContributor } from '../../agent-runner.js';
import type { ServerRouteContext } from '../../routes/context.js';
import type { AsyncTaskCoordinator, SubagentExecutor } from '../async-tasks.js';
import { bindPresetForApproval } from '../trace-crystallizer.js';
import { registerCodexWorkerPlugin } from '../worker-codex-cli.js';
import type { TrackPluginExtensionContext } from './types.js';

type Host = Pick<ServerRouteContext, 'resolveModelClient' | 'buildRemoteToolExecutor'> & { approvalBroker: ApprovalBroker };
type Dispatch = Parameters<CustomSubagentDispatcher>[0];

export function registerTrack3AgentPlugins(ctx: TrackPluginExtensionContext): void {
  registerCodexWorkerPlugin(ctx);
  const { pluginCenter, store, runtimeHooks } = ctx;
  pluginCenter.registerSpec({
    id: 'core:subagent', name: '多角色子代理', category: 'runtime', defaultEnabled: true,
    description: '按角色使用已挂载工具，只读或在独立 Git 工作树中执行。工具按会话权限审批，工作树基于 HEAD，结果需主代理审阅。',
    tools: ['spawn_subagent', 'message_subagent'],
    factory: () => ({
      id: 'core:subagent', name: '多角色子代理',
      setup(kernel, scope) {
        // The frozen main runner supplies a legacy single-task schema. Augment only
        // its per-request copy, without changing any shared kernel capability.
        runtimeHooks?.register({
          id: 'agents.spawn-schema',
          beforeModelRequest({ tools }) {
            const index = tools.findIndex(t => t.name === 'spawn_subagent');
            if (index < 0) return;
            const fields: Record<string, import('@harness/protocol').JsonSchema> = {
              role: { type: 'string', description: '角色 ID，默认 researcher' },
              task: { type: 'string', description: '任务及验收要求' },
              mode: { type: 'string', enum: ['read_only', 'writable_worktree'] },
              maxSteps: { type: 'integer' }, maxTokens: { type: 'integer' }, timeoutMs: { type: 'integer' },
            };
            tools[index] = {
              ...tools[index],
              description: '提供 task 或 1 至 8 项 tasks 并行执行。按角色使用已挂载工具，遵循会话权限。只读角色仅用只读工具，可写角色从 HEAD 派生独立工作树，不自动合并。预算只能下调。异步结果由收件箱通知。',
              inputSchema: { type: 'object', properties: {
                ...fields, async: { type: 'boolean' },
                tasks: { type: 'array', items: { type: 'object', properties: { ...fields }, required: ['task'] } },
              } },
            };
          },
        }, scope);
        const stop = new AbortController();
        const pending = new Map<string, { role: Role; parent: Dispatch }>();
        const active = new Map<string, { task: AgentTask; controller: AbortController; asyncId?: string }>();
        const running = new Set<Promise<unknown>>();
        scope.beforeDispose(async () => {
          stop.abort();
          await Promise.allSettled(running);
        });
        const host = () => kernel.services.require<Host>('agents.host');
        const sessionAuthorizer = (session: Dispatch['session'], mode: Role['mode'], name: string,
          id: string, emit?: Dispatch['emit']): Execution['authorize'] =>
          async (tool, call, dir, signal) => {
            const latest = store.getSession(session.id);
            if (!latest || latest.workspaceDir !== session.workspaceDir || latest.executionNodeId !== session.executionNodeId)
              return false;
            if (mode === 'read_only' && tool.effectClass !== 'read_only') return false;
            if (tool.name === 'run_preset' && !await bindPresetForApproval(dir, call.arguments)) return false;
            // External reads need the interactive policy path even for a read-only role.
            const external = tool.tags.includes('mcp') || tool.tier === 'L3_RELEASE';
            return policyAuthorizer({
              profile: latest.permissionProfile, source: mode === 'read_only' && !external ? 'subagent' : 'agent',
              workspaceDir: dir, rules: [],
              ask: async (_, args) => {
                const { approval, promise } = host().approvalBroker.request({
                  sessionId: session.id, toolCallId: call.id, toolName: tool.name, args,
                  reason: '子代理 ' + name + ' / ' + id + ' / ' + dir,
                }, signal);
                emit?.({ type: 'approval_required', approval });
                const decision = await promise;
                const permissionProfile = decision === 'allow_auto' ? store.allowWorkspaceAuto(session.id) : undefined;
                emit?.({ type: 'approval_resolved', approvalId: approval.id, decision, permissionProfile });
                return decision !== 'deny';
              },
            })(tool, call.arguments);
          };

        // Trusted host helper only. Parent limits and authorization must come
        // from the calling runtime, never from spawn_subagent model arguments.
        kernel.provideService<FanOutService>(scope, 'agents.fanout', async options => {
          const session = store.getSession(options.sessionId);
          if (!session || session.workspaceDir !== options.workspaceDir || session.executionNodeId !== options.nodeId
            || host().buildRemoteToolExecutor(session)) throw new Error('Fan-out requires a matching local session');
          const result = runFanOutSubagents({
            ...options, kernel, hooks: runtimeHooks,
            signal: options.signal ? AbortSignal.any([stop.signal, options.signal]) : stop.signal,
            authorize: async (tool, call, dir, signal, task) => {
              if (!await options.authorize(tool, call, dir, signal, task)) return false;
              return sessionAuthorizer(session, task.mode, task.roleName, task.id)(tool, call, dir, signal);
            },
          });
          running.add(result);
          try { return await result; } finally { running.delete(result); }
        });

        const run = async (parent: Dispatch, role: Role, prompt: string, id: string,
          history?: Parameters<SubagentExecutor>[0]['history'], asyncId?: string) => {
          const { session } = parent;
          if (role.mode === 'writable_worktree' && parent.remoteToolExecutor)
            throw new Error('远程会话不可派发可写任务');
          const task = createAgentTask(id, session.id, role, prompt);
          const provider = store.getProvider(role.providerId ?? session.providerId ?? parent.modelClient.config.id);
          if (role.providerId && !provider) throw new Error('指定供应商不存在');
          const selected = routeModel(role, provider?.models.filter(m => m.enabled && !m.missingUpstream && m.limits?.tools !== false)
            .map(m => m.id) ?? []);
          const model = role.providerId || selected || role.defaultEffort
            ? host().resolveModelClient(role.providerId ?? session.providerId,
              selected ?? (role.providerId ? undefined : session.model), role.defaultEffort ?? undefined)
            : parent.modelClient;
          const controller = new AbortController();
          active.set(id, { task, controller, asyncId });
          const result = executeTask({
            task, role, kernel, model, history, hooks: runtimeHooks, nodeId: session.executionNodeId,
            workspaceDir: session.workspaceDir, remote: parent.remoteToolExecutor,
            signal: AbortSignal.any([stop.signal, parent.signal, controller.signal]),
            save: t => store.agents.saveTask(t),
            authorize: sessionAuthorizer(session, role.mode, role.name, id, parent.emit),
          });
          running.add(result);
          try { return await result; } finally {
            active.delete(id);
            running.delete(result);
          }
        };

        const asyncRun: SubagentExecutor = async ({ sessionId, taskId, role: name, prompt, signal, history }) => {
          const item = pending.get(taskId);
          const session = store.getSession(sessionId);
          if (!session || (item && item.parent.session.id !== sessionId)) throw new Error('会话无效');
          const prior = item ? undefined : store.agents.listTasks(sessionId).find(t => t.id === taskId);
          if (!item && (!prior || prior.status === 'running')) throw new Error('子任务不存在或仍在运行');
          const role = item?.role ?? resolveRole(store.agents.listRoles(), { roleId: prior?.roleId ?? name });
          const parent: Dispatch = item?.parent ?? {
            session, args: {}, kernel, signal, modelClient: host().resolveModelClient(session.providerId, session.model),
            remoteToolExecutor: host().buildRemoteToolExecutor(session),
          };
          // A follow-up has its own result and review directory. Never overwrite an earlier diff.
          const executionId = prior ? newId('sub') : taskId;
          const { task, history: messages } = await run({ ...parent, signal }, role, prompt, executionId, history, taskId);
          if (task.status !== 'completed') throw new Error(task.error);
          return { toolCalls: task.toolCalls, history: messages, reply: JSON.stringify({
            taskId, executionId, worktreePath: task.worktreePath, branchName: task.branchName,
            changedFiles: task.changedFiles, tests: task.tests.map(t => [t.command, t.exitCode]),
            summary: task.summary, diff: task.diff,
          }) };
        };
        kernel.provideService(scope, 'agents.background', asyncRun);

        const dispatch: CustomSubagentDispatcher = async parent => {
          const coordinator = kernel.getService<AsyncTaskCoordinator>('async.coordinator');
          const { session, args } = parent;
          const jobs = prepareBatch(store.agents.listRoles(), args).map(({role, prompt}) => {
            if (role.mode === 'writable_worktree' && parent.remoteToolExecutor)
              throw new Error('远程会话不可派发可写任务');
            if (role.providerId && !store.getProvider(role.providerId)) throw new Error('指定供应商不存在');
            return { id: newId('sub'), role, prompt };
          });
          const effectClass = jobs.some(j => j.role.mode === 'writable_worktree') ? 'compensatable' : 'read_only';
          if (args.async === true) {
            if (!coordinator) throw new Error('异步任务插件未启用');
            const tasks = await Promise.all(jobs.map(async ({ id, role, prompt }) => {
              pending.set(id, { role, parent });
              try {
                const record = await coordinator.launchSubagent({ sessionId: session.id, branchId: parent.branchId,
                  workspaceDir: session.workspaceDir, existingTaskId: id, role: role.id, prompt });
                return { async: true, taskId: record.id, status: record.status };
              } finally { pending.delete(id); }
            }));
            return { output: args.tasks ? { tasks } : tasks[0], summary: '已派发 ' + tasks.length + ' 个子任务', effectClass };
          }
          const results = await Promise.all(jobs.map(j => run(parent, j.role, j.prompt, j.id)));
          const tasks = results.map(r => r.task);
          const usage: ModelUsage = { promptTokens: 0, completionTokens: 0, cachedPromptTokens: 0, totalTokens: 0 };
          for (const t of tasks) {
            usage.promptTokens += t.usage.promptTokens;
            usage.completionTokens += t.usage.completionTokens;
            usage.cachedPromptTokens += t.usage.cachedPromptTokens;
            usage.totalTokens += t.usage.totalTokens;
          }
          return { output: args.tasks ? { tasks } : tasks[0], usage, effectClass,
            summary: tasks.map(t => t.roleName + ' ' + (t.error ?? t.summary)).join('\n').slice(0, 2000) };
        };
        const service: SubagentOrchestratorService = {
          listRoles: () => store.agents.listRoles(),
          listTasks: id => store.agents.listTasks(id),
          cancelTask(sessionId, taskId) {
            const entry = active.get(taskId);
            if (!entry || entry.task.sessionId !== sessionId || entry.controller.signal.aborted) return false;
            const { task, controller, asyncId } = entry;
            if (task.status !== 'running' && task.status !== 'queued') return false;
            controller.abort();
            if (asyncId) {
              kernel.services.require<AsyncTaskCoordinator>('async.coordinator').killTask(sessionId, asyncId);
              const record = store.async.getTask(asyncId);
              if (record?.sessionId !== sessionId || record.status !== 'killed' || !record.endedAt)
                throw new Error('异步子任务取消校验失败');
            }
            task.status = 'cancelled';
            task.endedAt = task.finishedAt = new Date().toISOString();
            // The DAO verifies the full persisted row. Cleanup can still add rollback diagnostics.
            store.agents.saveTask(task);
            return true;
          },
          async launch(input) {
            const session = store.getSession(input.sessionId);
            if (!session || session.workspaceDir !== input.workspaceDir) throw new Error('会话工作区不匹配');
            if (input.providerId && !store.getProvider(input.providerId)) throw new Error('指定供应商不存在');
            const role = resolveRole(store.agents.listRoles(), { ...input, role: input.roleName });
            if (input.providerId || input.modelId) {
              role.providerId = input.providerId ?? session.providerId;
              role.modelId = input.modelId;
            }
            const parent = {
              session, kernel, signal: stop.signal, args: {},
              modelClient: host().resolveModelClient(session.providerId, session.model),
              remoteToolExecutor: host().buildRemoteToolExecutor(session),
            };
            if (!input.prompt.trim() || input.prompt.length > 32000) throw new Error('任务描述无效');
            return (await run(parent, role, input.prompt, newId('sub'))).task;
          },
        };
        kernel.provideService(scope, 'agents.runner', Object.assign(dispatch, service));
        kernel.provideService<PromptContributor>(scope, 'prompt.contributor.agents', ({ isRemote }) =>
          'spawn_subagent 使用 role 指定角色 ID，task 描述任务。可多次 async=true 并行派发，收件箱自动通知。' +
          '子代理可按角色和会话权限使用已挂载的 LSP、MCP、浏览器和插件工具，只读角色仅用只读工具。可为调研员绑定低成本或本地模型，节省主上下文。' +
          'writable_worktree 从 HEAD 创建隔离目录，需要审阅 Diff、测试和未提交文件，不自动合并。可用角色 ' +
          store.agents.listRoles().filter(r => r.mode === 'read_only' || !isRemote)
            .map(r => r.id + '(' + r.mode + ')').join(', '));
      },
    }),
  });
}
