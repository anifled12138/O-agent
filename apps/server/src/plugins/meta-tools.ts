import type { PluginOperationInput } from '@harness/protocol';
import { findProjects } from '../project-references.js';
import { selectedSkills, skillFiles, stageSkill } from '../skill-resources.js';
import { loadWorkspaceProjectContext, readSkill } from '../workspace-context.js';
import type { PluginLifecycleCoordinator } from '../plugin-registry/index.js';

import { makeCoreContract, type CapabilityExecutionContext, type CapabilityExecutionResult,
  type KernelPlugin, type Microkernel, type Scope } from '@harness/kernel';
import { newId, type CapabilityContract, type ChatMessage, type JsonSchema, type ModelUsage } from '@harness/protocol';
import { captureWorkspaceSnapshot } from '@harness/dag';
import type { ModelClient } from '@harness/provider';
import { dispatchRoutedSubagents } from '../subagent-routing.js';
import type { RunAgentParams } from '@harness/runtime';
import type { runRealAgentTurn, StreamEvent } from '../agent-runner.js';
import { BOOTSTRAP_META_TOOL_NAMES, buildBootstrapMetaContracts, executeBootstrapMetaTool } from '../bootstrap-tools.js';
import { BUNDLE_MANAGER_SERVICE, authorFiles, authorManifest, checkModule, diagnostic, invalid, slots, validated,
  type BundleDraft, type PluginBundleManager } from '../plugin-bundle.js';
import type { ChatSession, PlanStep, StoredCheckpoint, StoredMessage } from '../store.js';
import type { AsyncTaskCoordinator } from './async-tasks.js';

import type { ServerRouteContext } from '../routes/context.js';
import type { RegisteredPluginSpec } from '../plugin-center.js';
import { Script } from 'node:vm';
import { checkPath, scanUi } from './ui-plugin-files.js';
import { registerTrack8UiPlugins } from './extensions/track8-ui-plugins.js';
import { installUiBundle } from './ui-plugin-install.js';
import { renderUiOutput } from './portable-ui-artifact.js';
import type { PortablePluginSource } from '../plugin-registry/portable-source.js';

// Run the original UI installer through its audit and locking stages. The read-only
// view stops at the import boundary and has no access to any persistent mutator.
async function previewUi(manager: PluginBundleManager, kernel: Microkernel, args: Record<string, unknown>, signal?: AbortSignal) {
  const boundary = new Error('UI validation reached import');
  const view = new Proxy(manager, {
    get(target, key) {
      if (key === 'pluginsRootDir') return target.pluginsRootDir;
      if (key === 'getBundle') return target.getBundle.bind(target);
      if (key === 'importBundle') return async () => { throw boundary; };
      // The installer compensates a rejected first import. There is no write to undo here.
      if (key === 'deleteBundle') return async () => undefined;
      throw Error('Unsupported preflight operation ' + String(key));
    },
  });
  try { await installUiBundle(view, kernel, args, true, signal); }
  catch (error) { if (error === boundary) return; throw error; }
  throw Error('Missing UI preflight boundary');
}

async function prepareUi(manager: PluginBundleManager, kernel: Microkernel, args: Record<string, unknown>, signal?: AbortSignal) {
  const files = authorFiles(args.files);
  if (args.manifest !== undefined && Object.hasOwn(files, 'plugin.json'))
    invalid('manifest', 'Supply manifest or files[plugin.json], not both');
  const manifest = { ...authorManifest(args.manifest ?? files['plugin.json']), apiVersion: 2 as const };
  delete files['plugin.json'];
  if (!manifest.uiPanels?.length) invalid('manifest.uiPanels', 'At least one panel is required', slots);
  for (const [i, panel] of manifest.uiPanels.entries())
    if (panel.entry && !Object.hasOwn(files, panel.entry))
      invalid('manifest.uiPanels[' + i + '].entry', 'Missing file ' + panel.entry);
  const input = { manifest, files };
  const pkg = { ...input, format: 'o-agent-plugin-bundle/v2' as const, exportedAt: new Date().toISOString() };
  for (const tool of manifest.tools ?? []) {
    if (!Object.hasOwn(files, tool.entry)) invalid(tool.entry, 'Missing tool entry');
    // Match the sandbox worker expression grammar without running the script.
    try { new Script('"use strict";\n(' + files[tool.entry] + '\n)', { filename: tool.entry }); }
    catch (e) { invalid(tool.entry, String(e)); }
  }
  // Attribute otherwise anonymous installer errors to the exact input file.
  try { await previewUi(manager, kernel, input, signal); }
  catch (error) {
    signal?.throwIfAborted();
    for (const [name, source] of Object.entries(files)) {
      try {
        checkPath(name);
        if (name.startsWith('ui/')) scanUi(name, source);
      } catch (cause) { invalid(name, String(cause)); }
    }
    throw error;
  }
  for (const [name, source] of Object.entries(files)) {
    signal?.throwIfAborted();
    if (name === manifest.client?.entry || (name.startsWith('ui/') && /\.m?js$/i.test(name)))
      await checkModule(name, source);
  }
  const preview = manager.previewUpgrade(pkg);
  if (!preview.compatible) invalid('manifest.engineVersion', String(preview.incompatibleReason));
  return { input, result: validated(files, preview.requiresApproval ? ['Upgrade requires approval'] : []) };
}

// Decorate the existing Track 8 spec before PluginCenter.init, preserving its
// lifecycle, permissions, update handler and installer across disable/re-enable.
export function registerUiAuthoring(ctx: ServerRouteContext) {
  const registerSpec = (spec: RegisteredPluginSpec) => ctx.pluginCenter.registerSpec({
    ...spec,
    factory() {
      const plugin = spec.factory();
      return { ...plugin, setup(kernel, scope) {
        const register: Microkernel['registerScopedCapability'] = (owner, contract, handler) => {
          if (contract.name !== 'create_ui_plugin_bundle') return kernel.registerScopedCapability(owner, contract, handler);
          const schema = contract.inputSchema;
          const fileSchema = schema.properties!.files;
          const description = contract.description + ' 支持 Windows 相对路径。dryRun=true 仅校验并返回 normalizedFiles 和 warnings。slot: ' + slots.join(', ');
          kernel.registerScopedCapability(owner, { ...contract, description, inputSchema: {
            ...schema, required: ['files'], properties: { ...schema.properties,
              files: { ...fileSchema, description: fileSchema.description + ' Windows separators and leading ./ are normalized.' },
              manifest: { type: 'object', description: 'Required unless files contains plugin.json' },
              dryRun: { type: 'boolean' } },
          } }, async (args, call) => {
            try {
              const { input, result } = await prepareUi(ctx.pluginBundleManager, kernel, args, call.signal);
              if (args.dryRun) return { output: result, summary: 'UI 插件预检通过，未写入' };
              return handler(input, call);
            } catch (error) {
              call.signal?.throwIfAborted();
              const output = diagnostic(error);
              if (args.dryRun) return { output, summary: output.error.message };
              throw new Error(JSON.stringify(output), { cause: error });
            }
          });
        };
        return plugin.setup(new Proxy(kernel, { get(target, key) {
          if (key === 'registerScopedCapability') return register;
          const value = Reflect.get(target, key);
          return typeof value === 'function' ? value.bind(target) : value;
        } }), scope);
      } };
    },
  });
  registerTrack8UiPlugins({ ...ctx, runtimeKind: ctx.config.runtimeKind,
    pluginCenter: Object.assign(Object.create(ctx.pluginCenter), { registerSpec }) });
}

type TurnParams = Parameters<typeof runRealAgentTurn>[0];

export interface RunExecutionContext extends TurnParams {
  interactionSignal?: import('./interaction-learning.js').InteractionSignal;
  priorMessages: StoredMessage[];
  subagentExtraUsage: ModelUsage;
  compactLive?: Parameters<NonNullable<RunAgentParams['onContextReady']>>[0];
  excluded: ReadonlySet<string>;
}

/** Kernel-local bindings, never resolved by "latest run" or by tool arguments. */
export class RunExecutionContextRegistry {
  private readonly runs = new Map<string, RunExecutionContext>();

  bind(runId: string, run: RunExecutionContext) {
    if (this.runs.has(runId)) throw new Error('重复的运行 ID');
    // Older runners pass all contracts to the first model request. Filter only
    // this run's request copy, leaving the lease and subsequent calls intact.
    const detach = run.hooks?.register({
      id: 'bootstrap.deferred.' + runId,
      beforeModelRequest(ctx) {
        if (ctx.runId !== runId || ctx.stepIndex !== 1) return;
        for (let i = ctx.tools.length - 1; i >= 0; i--) {
          const tool = ctx.tools[i];
          if (tool.exposure === 'deferred' && tool.id.startsWith('bootstrap.')) ctx.tools.splice(i, 1);
        }
      },
    });
    this.runs.set(runId, run);
    return () => { detach?.(); this.runs.delete(runId); };
  }

  find(runId: string, sessionId: string) {
    const run = this.runs.get(runId);
    return run?.session.id === sessionId ? run : undefined;
  }

  require(ctx: CapabilityExecutionContext): RunExecutionContext {
    const run = ctx.runId && this.runs.get(ctx.runId);
    if (!run || run.session.id !== ctx.sessionId || run.session.workspaceDir !== ctx.workspaceDir ||
        (ctx.source && ctx.source !== 'agent')) throw new Error('未绑定当前会话的运行上下文');
    run.signal.throwIfAborted();
    return run;
  }
}

export function runContexts(kernel: Microkernel) {
  const existing = kernel.getService<RunExecutionContextRegistry>('run.contexts');
  if (existing) return existing;
  const registry = new RunExecutionContextRegistry();
  kernel.provideService(kernel.rootScope, 'run.contexts', registry);
  return registry;
}

type RunHandler = (run: RunExecutionContext, args: Record<string, unknown>,
  ctx: CapabilityExecutionContext, toolName: string) => Promise<CapabilityExecutionResult>;

export function registerRunTool(kernel: Microkernel, scope: Scope, contract: CapabilityContract, handle: RunHandler) {
  const registry = runContexts(kernel);
  kernel.registerScopedCapability(scope, { ...contract, tags: [...contract.tags, 'run-bound'] }, (args, ctx) => {
    const run = registry.require(ctx);
    if (run.excluded.has(contract.name)) throw new Error('当前运行未启用 ' + contract.name);
    return handle(run, args, ctx, contract.name);
  });
}

export function excludedRunTools(params: TurnParams) {
  const excluded = new Set(['fs_write', 'cap_search', 'cap_forge_l1']);
  if (!params.interactionBroker || params.interactionEnabled === false) excluded.add('ask_user');
  if (!params.directChat || params.remoteToolExecutor || params.parentRunId || params.initialGuidance ||
      params.inboxIds?.length) excluded.add('find_project');
  if (params.uiArtifactsEnabled === false) excluded.add('render_ui');
  if (params.subagentEnabled === false) {
    excluded.add('spawn_subagent');
    excluded.add('message_subagent');
  }
  if (!params.kernel.services.has('async.coordinator') && !params.asyncCoordinator) excluded.add('message_subagent');
  if (params.bootstrapEnabled === false || params.remoteToolExecutor) {
    excluded.add('load_skill');
    excluded.add('stage_skill');
  }
  if (params.bootstrapEnabled === false) {
    for (const name of BOOTSTRAP_META_TOOL_NAMES) excluded.add(name);
    excluded.add('manage_plugin');
  }
  return excluded;
}

const WORKSPACE_READ_ONLY_TOOLS = new Set([
  'list_files',
  'read_file',
  'grep_search',
  'glob_files',
  'read_background_output',
]);
export const PARALLEL_SAFE_TOOLS = new Set([
  ...WORKSPACE_READ_ONLY_TOOLS,
  'web_search',
  'web_fetch',
]);

// Compatibility entry point used by the bootstrap background executor.
export async function runIsolatedSubagentTurn(params: Omit<Parameters<CustomSubagentDispatcher>[0], 'args'> & {
  role: string; task: string; priorHistory?: ChatMessage[];
}) {
  const dispatch = params.kernel.services.require<CustomSubagentDispatcher>('agents.runner');
  const result = await dispatch({ ...params, args: { role: params.role, task: params.task } });
  const task = result.output as import('@harness/agents').AgentTask;
  if (task.status !== 'completed') throw new Error(task.error ?? task.status);
  return { summary: result.summary, toolCalls: task.toolCalls, history: [
    ...params.priorHistory ?? [], { role: 'user' as const, content: params.task },
    { role: 'assistant' as const, content: result.summary },
  ] };
}
export type CustomSubagentDispatcher = (ctx: {
  emit?: (event: StreamEvent) => void;
  session: ChatSession;
  args: Record<string, unknown>;
  branchId?: string;
  modelClient: ModelClient;
  kernel: Microkernel;
  remoteToolExecutor?: (
    toolName: string,
    args: Record<string, unknown>,
  ) => Promise<{ output: unknown; summary?: string }>;
  signal: AbortSignal;
}) => Promise<{
  output: unknown;
  summary: string;
  effectClass?: 'read_only' | 'compensatable' | 'irreversible';
  usage?: Partial<ModelUsage>;
}>;

function buildSpawnSubagentContract(): CapabilityContract {
  const fields: Record<string, import('@harness/protocol').JsonSchema> = {
    role: { type: 'string', description: '角色 ID，默认 researcher' },
    task: { type: 'string', description: '任务及验收要求' },
    mode: { type: 'string', enum: ['read_only', 'writable_worktree'] },
    maxSteps: { type: 'integer' }, maxTokens: { type: 'integer' }, timeoutMs: { type: 'integer' },
  };
  return makeCoreContract({
    pluginId: 'core:subagents',
    id: 'core.spawn_subagent',
    name: 'spawn_subagent',
    effectClass: 'read_only',
    description: '提供 task 或 tasks 执行子任务，按角色和会话权限使用工具。角色绑定优先，只读调研自动选择可用快速模型，实现和验证默认沿用主模型。可写角色从 HEAD 派生独立工作树，不自动合并。返回路由、简要结论和产物路径，异步结果由收件箱通知。',
    tags: ['core', 'runtime', 'subagent'],
    inputSchema: { type: 'object', properties: {
      ...fields, async: { type: 'boolean' },
      tasks: { type: 'array', items: { type: 'object', properties: fields, required: ['task'] } },
    } },
  });
}

function buildMessageSubagentContract(): CapabilityContract {
  return makeCoreContract({
    pluginId: 'core:subagents',
    id: 'core.message_subagent',
    name: 'message_subagent',
    effectClass: 'read_only',
    description:
      '向之前派发的异步子代理发送后续追问，复用其已有独立调研上下文在后台继续工作，完成后再次唤醒主 Agent。',
    tags: ['core', 'runtime', 'subagent'],
    inputSchema: {
      type: 'object',
      properties: {
        taskId: { type: 'string', description: '之前 spawn_subagent(async=true) 返回的 taskId' },
        role: { type: 'string', description: '可选：子代理角色名' },
        message: { type: 'string', description: '发给该子代理的追问或补充任务' },
      },
      required: ['taskId', 'message'],
    },
  });
}

const planStatuses: PlanStep['status'][] = ['pending', 'in_progress', 'done', 'failed'];

function buildUpdatePlanContract(): CapabilityContract {
  return makeCoreContract({
    pluginId: 'core:plan',
    id: 'session.update_plan',
    name: 'update_plan',
    effectClass: 'read_only',
    description:
      '每步均含 id、title、status 时替换整个计划，否则按 id 增量更新并保留未列步骤。新步骤须有标题，默认 pending。已有步骤可只传 id 和变化字段。本机首次转为 done 时保存检查点。',
    tags: ['plan', 'dag'],
    inputSchema: {
      type: 'object',
      properties: {
        steps: {
          type: 'array',
          description: '至少提供一个计划步骤。',
          items: {
            type: 'object',
            properties: {
              id: { type: 'string', description: '步骤唯一短标识，如 step_1' },
              title: { type: 'string', description: '简洁步骤标题' },
              goal: { type: 'string', description: '可选：该步骤具体目标' },
              // Validate in the handler so the kernel's generic enum error doesn't hide the choices.
              status: { type: 'string', description: '可选状态：' + planStatuses.join(', ') },
              dependsOn: { type: 'array', items: { type: 'string' }, description: '前置依赖的步骤 id 数组' },
              summary: { type: 'string', description: '完成时的简短结果摘要' },
              failureReason: { type: 'string', description: '失败时的原因说明' },
            },
            required: ['id'],
          },
        },
      },
      required: ['steps'],
    },
    timeoutMs: 2000,
  });
}

function buildRenderUiContract(): CapabilityContract {
  return makeCoreContract({
    pluginId: 'core:ui-artifacts',
    id: 'core.render_ui',
    name: 'render_ui',
    effectClass: 'read_only',
    description:
      '在对话中渲染一个受控沙箱交互式 HTML/CSS/SVG/JS 视图卡片（适合实验数据图表、交互式对比表格、架构可视化或小型交互工具）。HTML 必须自包含、无需外链 CDN、自动适配明暗主题变量（--fg/--bg/--muted/--border/--accent）。' +
      '在用户点击、选择或提交事件中同步调用内置 window.oaAction(label, payload) 将操作和可选 JSON 数据回传为对话消息。仅发送标签可用 <button data-oa-action="确认">确认</button>。回传不代表权限审批。',
    tags: ['core', 'ui', 'artifact'],
    inputSchema: {
      type: 'object',
      properties: {
        title: { type: 'string', description: '视图卡片标题' },
        html: { type: 'string', description: '完整自包含的 HTML/CSS/JS 片段（禁止依赖外部 CDN）' },
        height: { type: 'integer', description: '可选：建议渲染高度（px，默认 340，范围 160~720）' },
      },
      required: ['title', 'html'],
    },
    timeoutMs: 3000,
  });
}

function buildAskUserContract(): CapabilityContract {
  return makeCoreContract({
    pluginId: 'core:interaction',
    id: 'core.ask_user',
    name: 'ask_user',
    effectClass: 'read_only',
    description:
      '仅在任务存在无法通过检查工作区自主判断的重大需求歧义、缺少必要凭据或需用户做关键方案取舍时调用；常规实现细节、可自行核实的信息或常规命令推进不要打断用户。',
    tags: ['core', 'interaction'],
    inputSchema: {
      type: 'object',
      properties: {
        question: { type: 'string', description: '清晰简短的问题' },
        options: {
          type: 'array',
          items: { type: 'string' },
          description: '可选，候选选项。省略时由用户自由输入',
        },
        allowCustom: { type: 'boolean', description: '是否允许用户输入自定义回答，默认 true' },
      },
      required: ['question'],
    },
    timeoutMs: 300000,
  });
}


const updatePlan: RunHandler = async ({ session, store, emit, remoteToolExecutor, signal }, args) => {
  type StepInput = Pick<PlanStep, 'id'> & Partial<Pick<PlanStep,
    'title' | 'goal' | 'status' | 'dependsOn' | 'summary' | 'failureReason'>>;
  if (!Array.isArray(args.steps) || !args.steps.length)
    throw new Error('steps 必须是非空数组');
  const rawSteps = args.steps as StepInput[];
  const previous = session.planSteps;
  const prevById = new Map(previous.map(s => [s.id, s]));
  const partial = rawSteps.some(s => s.title === undefined || s.status === undefined);
  if (partial && prevById.size !== previous.length) throw new Error('原计划 ID 重复，请提交完整计划');
  const ids = new Set<string>();
  for (const step of rawSteps) {
    if (!step.id.trim() || ids.has(step.id)) throw new Error('计划步骤 ID 为空或重复');
    ids.add(step.id);
    if (step.status !== undefined && !planStatuses.includes(step.status))
      throw new Error(`步骤 ${step.id} 的 status 无效，请使用以下值之一：${planStatuses.join(', ')}`);
    if (!(step.title ?? prevById.get(step.id)?.title)?.trim())
      throw new Error(`步骤 ${step.id} 缺少标题，新增步骤必须提供 title`);
  }
  const stepNow = new Date().toISOString();

  let newlyDoneCheckpointId: string | undefined;
  let checkpoint: StoredCheckpoint | undefined;
  const hasNewlyDone = rawSteps.some(s => s.status === 'done' && prevById.get(s.id)?.status !== 'done');
  if (hasNewlyDone && !remoteToolExecutor) {
    const stepSnap = await captureWorkspaceSnapshot(session.workspaceDir);
    if (stepSnap.captureStatus !== 'complete') throw new Error('未能完整捕获计划检查点');
    newlyDoneCheckpointId = newId('ckpt');
    checkpoint = {
      id: newlyDoneCheckpointId,
      sessionId: session.id,
      workspaceTreeHash: stepSnap.workspaceTreeHash,
      snapshot: stepSnap.workspaceSnapshot,
      createdAt: stepNow,
    };
  }

  const changed: PlanStep[] = rawSteps.map(s => {
    const sid = s.id;
    const prev = prevById.get(sid);
    const status = s.status ?? prev?.status ?? 'pending';
    const dependsOn = Array.isArray(s.dependsOn)
      ? s.dependsOn.map(String).filter((d) => d && d !== sid)
      : prev?.dependsOn;
    const ckptId =
      status === 'done'
        ? prev?.status === 'done' && prev.checkpointId
          ? prev.checkpointId
          : newlyDoneCheckpointId ?? prev?.checkpointId
        : prev?.checkpointId;
    return {
      id: sid,
      title: s.title ?? prev!.title,
      goal: s.goal ? String(s.goal) : prev?.goal,
      status,
      dependsOn,
      revision: prev?.revision ?? 1,
      summary: s.summary ?? prev?.summary,
      checkpointId: ckptId,
      failureReason: s.failureReason ?? (status === prev?.status ? prev.failureReason : undefined),
      updatedAt: stepNow,
    };
  });

  // Updating an existing Map key preserves its position. Newly introduced IDs append.
  if (partial) for (const step of changed) prevById.set(step.id, step);
  const nextSteps = partial ? [...prevById.values()] : changed;
  signal.throwIfAborted();
  const saved = store.withSessionWrite(() => {
    // A checkpoint capture can yield while another turn replaces the plan.
    const current = store.getSession(session.id);
    if (!current || JSON.stringify(current.planSteps) !== JSON.stringify(previous))
      throw new Error('计划已发生变化，请读取最新计划后再更新');
    if (checkpoint) store.saveCheckpoint(checkpoint);
    const next = { ...current, planSteps: nextSteps, updatedAt: stepNow };
    // Keep the store's lease checks when a DAG owns persisted node state.
    if (store.dag.listDagNodes(session.id).length) store.saveRunSession(next);
    else store.saveSession(next);
    const verified = store.getSession(session.id);
    if (!verified || JSON.stringify(verified.planSteps) !== JSON.stringify(nextSteps) ||
        (checkpoint && store.getCheckpoint(checkpoint.id)?.workspaceTreeHash !== checkpoint.workspaceTreeHash)) {
      throw new Error('计划或检查点回读不一致');
    }
    return verified;
  });
  session.planSteps = saved.planSteps;
  session.updatedAt = saved.updatedAt;
  emit({ type: 'plan_update', steps: saved.planSteps });
  return {
    output: {
      ok: true,
      stepCount: nextSteps.length,
      checkpointId: newlyDoneCheckpointId,
    },
    summary: newlyDoneCheckpointId
      ? `更新任务步骤（${nextSteps.length} 步，已自动保存工作区检查点）`
      : `更新任务计划（${nextSteps.length} 步）`,
  };
};

const renderUi: RunHandler = async (_run, args) => {
  const output = renderUiOutput(args);
  const { title, html } = output.uiArtifact;
  return {
    output,
    llmOverrideOutput: {
      ok: true,
      rendered: true,
      title,
      htmlBytes: Buffer.byteLength(html, 'utf8'),
    },
    summary: `渲染交互式视图：${title}`,
  };
};

const spawnSubagent: RunHandler = async (run, args) => {
  const { session, kernel, modelClient, remoteToolExecutor, signal, subagentExtraUsage } = run;
  const effectiveBranchId = run.branchId ?? session.activeBranchId ?? undefined;
  const customRunner = kernel.services.require<CustomSubagentDispatcher>('agents.runner');
  const customRes = await dispatchRoutedSubagents(run.store, customRunner, {
    emit: run.emit,
    session,
    args,
    branchId: effectiveBranchId,
    modelClient,
    kernel,
    remoteToolExecutor,
    signal,
  });
  if (customRes.usage) {
    subagentExtraUsage.promptTokens += customRes.usage.promptTokens ?? 0;
    subagentExtraUsage.completionTokens += customRes.usage.completionTokens ?? 0;
    subagentExtraUsage.cachedPromptTokens += customRes.usage.cachedPromptTokens ?? 0;
    subagentExtraUsage.totalTokens += customRes.usage.totalTokens ?? 0;
  }
  return {
    output: customRes.output as Record<string, unknown>,
    summary: customRes.summary,
  };
};

const messageSubagent: RunHandler = async (run, args) => {
  const { session, kernel } = run;
  const effectiveBranchId = run.branchId ?? session.activeBranchId ?? undefined;
  const asyncCoordinator = kernel.getService<AsyncTaskCoordinator>('async.coordinator') ?? run.asyncCoordinator;
  if (!asyncCoordinator) throw new Error('异步任务插件未启用');
  const taskId = String(args.taskId ?? '').trim();
  const message = String(args.message ?? '').trim();
  const role = String(args.role ?? '续跑子代理').trim() || '续跑子代理';
  if (!taskId || !message) throw new Error('message_subagent 需要提供 taskId 和 message');
  const previous = run.store.async.getTask(taskId);
  if (previous?.kind !== 'subagent' || previous.sessionId !== session.id) throw new Error('子任务不存在');
  const launched = await asyncCoordinator.launchSubagent({
    sessionId: session.id,
    branchId: effectiveBranchId ?? null,
    workspaceDir: session.workspaceDir,
    role,
    prompt: message,
    existingTaskId: taskId,
  });
  return {
    output: {
      async: true,
      taskId: launched.id,
      status: launched.status,
      note: '已向该子代理投递追问并在后台继续运行，完成后自动唤醒。',
    },
    summary: `已向子代理 ${taskId} 发送后续追问`,
  };
};

const askUser: RunHandler = async ({ session, store, emit, signal, interactionBroker }, args, ctx) => {
  if (!interactionBroker) throw new Error('当前运行不支持用户交互');
  const qText = String(args.question ?? '').trim() || '请确认你的偏好';
  const rawOpts = Array.isArray(args.options)
    ? args.options.map((x) => String(x).trim()).filter(Boolean)
    : [];
  const { question, promise } = interactionBroker.ask(
    {
      sessionId: session.id,
      toolCallId: ctx.toolCallId,
      question: qText,
      options: rawOpts,
      allowCustom: args.allowCustom !== false,
    },
    signal,
  );
  session.status = 'waiting_user';
  store.saveRunSession(session);
  emit({ type: 'question_required', question });
  try {
    const answer = await promise;
    emit({ type: 'question_resolved', questionId: question.id, answer });
    return {
      output: { question: qText, answer },
      summary: `用户已回复：${answer.slice(0, 48)}`,
    };
  } finally {
    session.status = 'running';
    store.saveRunSession(session);
  }
};

const bootstrapTool: RunHandler = async (run, args, _ctx, toolName) => {
  const { session, bootstrap, toolManager, branchManager, scheduler, globalDataDir, emit } = run;
  if (toolManager) {
    const res = await executeBootstrapMetaTool({
      toolName,
      args,
      session,
      toolManager,
      branchManager,
      scheduler,
      globalDataDir,
      onCapabilityChanged: (contract) => {
        emit({ type: 'capability_created', capability: contract });
      },
    });
    return { output: res.output, summary: res.summary };
  }
  if (toolName === 'create_tool') {
    const sampleInput =
      (args.sampleInput as Record<string, unknown>) &&
      typeof args.sampleInput === 'object'
        ? (args.sampleInput as Record<string, unknown>)
        : {};
    const forged = await bootstrap.forgeL1Fragment({
      name: String(args.name ?? ''),
      description: String(args.description ?? ''),
      sourceCode: String(args.sourceCode ?? ''),
      inputSchema: { type: 'object' },
      outputSchema: { type: 'object' },
      sampleInputs: [{ input: sampleInput }],
      taskId: session.id,
    });
    emit({ type: 'capability_created', capability: forged.contract });
    return {
      output: {
        ok: true,
        name: forged.contract.name,
        sampleOutput: forged.evidence[0]?.expectedOutputPreview,
        message: `工具 "${forged.contract.name}" 已通过安全审计与沙箱测试并热挂载，下一轮可直接调用。`,
      },
      summary: `自举并挂载新工具：${forged.contract.name}`,
    };
  }
  throw new Error(`工具工坊管理器未启用，无法执行 ${toolName}`);
};

function metaPlugin(id: string, name: string, tools: [CapabilityContract, RunHandler][]): KernelPlugin {
  return {
    id, name,
    setup(kernel, scope) {
      for (const [contract, handler] of tools) registerRunTool(kernel, scope, contract, handler);
    },
  };
}

export const planPlugin = () => metaPlugin('core:plan', '任务计划', [[buildUpdatePlanContract(), updatePlan]]);
export const interactionPlugin = () => metaPlugin('core:interaction', '结构化用户反问', [[buildAskUserContract(), askUser]]);
export const uiArtifactsPlugin = () => metaPlugin('core:ui-artifacts', '交互式视图', [[buildRenderUiContract(), renderUi]]);
export function uiArtifactsPortableSource(): PortablePluginSource {
  const { name, description, inputSchema, effectClass, permissions } = buildRenderUiContract();
  const entry = 'tools/render-ui.js';
  return { files: { [entry]: renderUiOutput.toString() }, tools: [{
    name, description, inputSchema, effectClass, permissions, entry, tier: 'L3_RELEASE',
    sampleInput: { title: 'Preview', html: '<p>Preview</p>' },
  }] };
}
export const subagentsPlugin = () => metaPlugin('core:subagents', '子代理工具', [
  [buildSpawnSubagentContract(), spawnSubagent], [buildMessageSubagentContract(), messageSubagent],
]);
const gracePeriodHoursSchema: JsonSchema = {
  type: 'number',
  description: 'Nonnegative hours; 0 = manual-only, positive schedules deletion',
};
const retentionRuleSchema: JsonSchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    autoMarkTargets: { type: 'array', items: { type: 'string', enum: ['broken', 'unsatisfactory', 'excess_archived'] } },
    gracePeriodHours: gracePeriodHoursSchema,
    keepArchivedCount: { type: 'integer', description: 'Nonnegative integer count of recent normal archives to keep' },
    promptWhenArchivedExceeds: { type: 'integer', description: 'Nonnegative integer threshold; 0 disables reminder' },
    autoPurgeExpired: { type: 'boolean' },
    note: { type: 'string' },
  },
};
function managePluginContract() {
  return makeCoreContract({
    pluginId: 'core:bootstrap', id: 'bootstrap.manage_plugin', name: 'manage_plugin',
    exposure: 'deferred', effectClass: 'compensatable', tags: ['bootstrap', 'meta', 'run-bound'],
    description: 'Manage system plugins, bundles and client extensions. Read generation before mutations. '
      + 'Fork copies editable files without host privileges. Override selects a verified bundle. '
      + 'Deprecate disables, uninstall retains history. No approval or trust grants. '
      + 'Version actions deprecate_version, restore_version and delete_version affect only non-active archives. '
      + 'prune_versions deletes broken/unsatisfactory versions by default; includeNormalArchived explicitly opts into excess normal archives. '
      + 'markOnly schedules deletion using gracePeriodHours (0 means manual-only); expiredOnly deletes due pending versions. '
      + 'get_retention_policy reads authoritative settings. When the user states a retention rule, persist it with set_retention_policy '
      + '(rule plus optional pluginId for an override, note summarizing their rule); source is recorded as chat_rule. '
      + 'clearOverride removes the plugin override; reset restores global defaults and removes overrides. '
      + '列出、检查、创建、更新、回滚或启停版本化插件。单脚本提供 name 和 sourceCode，多文件提供完整 manifest 和 files，更新也可只提供 files 补丁。'
      + '每个工具都要通过 AST 审计和 sampleInput 沙箱试跑，L3 试跑只使用临时目录，无网络和密钥。改写 L2 脚本默认按 L1 执行。升级新增权限需审批，pending_approval 表示尚未生效。',
    inputSchema: {
      type: 'object', required: ['action'], additionalProperties: false,
      properties: {
        action: { type: 'string', enum: ['list', 'inspect', 'create', 'update', 'rollback', 'toggle',
          'health', 'history', 'diff', 'enable', 'disable', 'reload', 'fork', 'override', 'restore_system', 'deprecate', 'uninstall',
          'deprecate_version', 'restore_version', 'delete_version', 'prune_versions', 'get_retention_policy', 'set_retention_policy'] },
        disposition: { type: 'string', enum: ['normal', 'unsatisfactory', 'broken'] }, reason: { type: 'string' },
        gracePeriodHours: gracePeriodHoursSchema,
        expiredOnly: { type: 'boolean' }, keepArchivedCount: { type: 'integer' },
        includeNormalArchived: { type: 'boolean' }, markOnly: { type: 'boolean' },
        rule: retentionRuleSchema, note: { type: 'string' }, reset: { type: 'boolean' }, clearOverride: { type: 'boolean' },
        expectedGeneration: { type: 'integer' }, targetVersion: { type: 'string' },
        fromVersion: { type: 'string' }, toVersion: { type: 'string' },
        overrideBundleId: { type: 'string' }, forkName: { type: 'string' },
        sourceFiles: { type: 'object', description: 'UTF-8 source files keyed by relative path' },
        pluginId: { type: 'string', description: '目标插件 ID，单脚本默认 ext.tool.<name>' },
        id: { type: 'string', description: 'pluginId 的别名' },
        version: { type: 'string', description: 'SemVer，创建默认 1.0.0，更新默认递增补丁号，回滚必填历史版本' },
        enabled: { type: 'boolean', description: 'toggle 必填' },
        name: { type: 'string' }, description: { type: 'string' },
        sourceCode: { type: 'string', description: 'L1 纯函数 input => ({...}) 或 L3 async (input, broker) => ({...})' },
        tier: { type: 'string', enum: ['L1_FRAGMENT', 'L3_RELEASE'] },
        sampleInput: { type: 'object' },
        permissions: { type: 'object', description: '最小权限，timeoutMs（毫秒）和 maxMemoryMb（MiB）须为正整数' },
        manifest: { type: 'object', description: '含 id、name、description 和 tools（name、description、entry、sampleInput 等）' },
        files: { type: 'object', description: '相对路径到 UTF-8 内容，单文件 ≤512 KiB，包 ≤2 MiB' },
        bundle: { type: 'object', description: '含 manifest 和 files 的便携插件包' },
      },
    },
  });
}

async function managePlugin(manager: PluginBundleManager, registry: PluginLifecycleCoordinator,
  args: BundleDraft & Partial<Omit<PluginOperationInput, 'action'>> & {
    action?: string; enabled?: boolean; fromVersion?: string; toVersion?: string;
    disposition?: 'normal' | 'unsatisfactory' | 'broken'; reason?: string; gracePeriodHours?: number;
    expiredOnly?: boolean; keepArchivedCount?: number; includeNormalArchived?: boolean; markOnly?: boolean;
    rule?: Partial<import('@harness/protocol').PluginVersionRetentionRule>; note?: string; reset?: boolean; clearOverride?: boolean;
  },
  signal?: AbortSignal) {
  const id = args.pluginId ?? args.id ?? '';
  if (['list', 'inspect', 'health', 'history', 'diff'].includes(args.action ?? '')) await registry.refresh();
  switch (args.action) {
    case 'get_retention_policy': return { policy: manager.getRetentionPolicy() };
    case 'set_retention_policy': {
      if (args.reset && (args.rule || args.clearOverride || id)) throw Error('reset cannot be combined with a rule or plugin');
      if (args.clearOverride && (!id || args.rule || args.reset)) throw Error('clearOverride requires only pluginId');
      if (!args.reset && !args.clearOverride && !args.rule) throw Error('set_retention_policy requires rule');
      const rule = { ...args.rule, source: 'chat_rule' as const, ...(args.note === undefined ? {} : { note: args.note }) };
      const patch = args.reset ? { reset: true } : id ? { overrides: { [id]: args.clearOverride ? null : rule } } : { global: rule };
      return { ok: true, policy: await manager.updateRetentionPolicy(patch) };
    }
    case 'deprecate_version': return { ok: true, summary: await manager.deprecateVersion(id, args.targetVersion ?? args.version ?? '',
      { disposition: args.disposition, reason: args.reason, gracePeriodHours: args.gracePeriodHours }) };
    case 'restore_version': return { ok: true, summary: await manager.restoreVersion(id, args.targetVersion ?? args.version ?? '') };
    case 'delete_version': return { ok: true, ...await manager.deleteVersion(id, args.targetVersion ?? args.version ?? '') };
    case 'prune_versions': return { ok: true, ...await manager.pruneVersions({ pluginId: id || undefined,
      expiredOnly: args.expiredOnly, keepArchivedCount: args.keepArchivedCount, includeNormalArchived: args.includeNormalArchived,
      markOnly: args.markOnly, gracePeriodHours: args.gracePeriodHours }), items: manager.listLifecycle() };
    case 'health': return { health: registry.require(id).health };
    case 'history': return { revisions: registry.history(id) };
    case 'diff': return registry.diff(id, args.fromVersion ?? '', args.toVersion ?? '');
    case 'list':
      return { items: registry.list(), bundles: manager.listBundles().map(({ id, name, version, tools, enabled, lifecycleState }) =>
        ({ id, name, version, tools, enabled, lifecycleState })) };
    case 'inspect': {
      const bundle = manager.getBundle(id);
      return { plugin: registry.require(id), ...(bundle ? { bundle, summary: registry.summary(id) } : {}) };
    }
    case 'create':
    case 'update': {
      const manifest = args.bundle?.manifest ?? args.manifest;
      if (args.action === 'create' && (args.tier === 'L3_RELEASE' ||
          manifest?.tools?.some(t => t.tier === 'L3_RELEASE') || manifest?.uiPanels?.some(p => p.permissions.length)))
        throw Error('Initial privileged grants require user installation');
      const result = await manager.publishDraft(args.action, args, signal);
      if (result.status !== 'active') return { ok: false, ...result };
      return { ok: true, pluginId: result.bundle.id, version: result.bundle.version, ...result };
    }
    default: {
      if (args.action === 'toggle' && typeof args.enabled !== 'boolean') throw Error('toggle requires enabled');
      const action = args.action === 'toggle' ? args.enabled ? 'enable' : 'disable' : args.action;
      const result = await registry.executeOperation(id, { action: action as PluginOperationInput['action'],
        expectedGeneration: args.expectedGeneration, targetVersion: args.targetVersion ?? args.version,
        overrideBundleId: args.overrideBundleId, forkName: args.forkName, sourceFiles: args.sourceFiles });
      const bundle = manager.getBundle(result.plugin.id);
      return { ok: true, ...result, ...(bundle ? { bundle, summary: registry.summary(bundle.id) } : {}) };
    }
  }
}

export const bootstrapPlugin = (): KernelPlugin => ({
  id: 'core:bootstrap', name: '能力自举引擎',
  setup(kernel, scope) {
    registerRunTool(kernel, scope, makeCoreContract({
      pluginId: 'core:bootstrap', id: 'core.find_project', name: 'find_project', exposure: 'deferred',
      effectClass: 'read_only', tags: ['project', 'workspace'],
      description: '根据项目名或路径片段查找本机已有项目和交付目录。仅返回位置，不授予读写权限。多项匹配时先核对项目，避免在错误目录写入。',
      inputSchema: { type: 'object', required: ['query'], properties: { query: { type: 'string' } } },
    }), async ({ store }, args) => {
      const matches = await findProjects(store, kernel.runtimeId, String(args.query ?? ''), kernel);
      return { output: { matches }, summary: '找到 ' + matches.length + ' 个项目目录' };
    });
    async function resolveSkill(run: RunExecutionContext, name: string) {
      const bundles = kernel.getService<PluginBundleManager>(BUNDLE_MANAGER_SERVICE)?.listBundles();
      const { skills } = await loadWorkspaceProjectContext(run.session.workspaceDir, run.globalDataDir, { bundles });
      const skill = skills.find(s => s.name === name);
      if (!skill || (skill.manualOnly && !selectedSkills(run.userContent, skills).includes(skill))) throw Error('未发现指定技能或需要用户显式选择');
      return { skill, bundles };
    }
    registerRunTool(kernel, scope, makeCoreContract({
      pluginId: 'core:bootstrap', id: 'core.load_skill', name: 'load_skill', exposure: 'deferred',
      effectClass: 'read_only', tags: ['skill'],
      description: '读取技能与资源目录，path 可指定相对路径读取参考文件、脚本或模板。不会自动执行。',
      inputSchema: { type: 'object', required: ['name'], properties: { name: { type: 'string' }, path: { type: 'string' } } },
    }), async (run, args) => {
      const { skill, bundles } = await resolveSkill(run, String(args.name));
      const content = await readSkill([skill], skill.name, run.session.workspaceDir, run.globalDataDir, bundles, String(args.path ?? ''));
      return { output: { content }, summary: '读取技能 ' + args.name };
    });
    registerRunTool(kernel, scope, makeCoreContract({
      pluginId: 'core:bootstrap', id: 'core.stage_skill', name: 'stage_skill', exposure: 'deferred',
      effectClass: 'compensatable', tags: ['skill'],
      description: '将技能脚本、模板等复制到当前工作区，返回相对目录。不会执行脚本，按需另用 run_command。',
      inputSchema: { type: 'object', required: ['name'], properties: { name: { type: 'string' } } },
    }), async (run, args) => {
      const { skill, bundles } = await resolveSkill(run, String(args.name));
      const files = await skillFiles(skill, run.session.workspaceDir, run.globalDataDir, bundles);
      const directory = await stageSkill(files, run.session.workspaceDir);
      return { output: { directory, digest: files.digest }, summary: '已暂存技能 ' + skill.name };
    });
    for (const contract of buildBootstrapMetaContracts())
      registerRunTool(kernel, scope, { ...contract, exposure: 'deferred' }, bootstrapTool);
    kernel.registerScopedCapability(scope, managePluginContract(), async (args, ctx) => {
      const manager = kernel.getService<PluginBundleManager>(BUNDLE_MANAGER_SERVICE);
      if (!manager) throw new Error('插件包管理器未启用');
      if (ctx.runId || ctx.source) {
        const run = runContexts(kernel).require(ctx);
        if (run.excluded.has('manage_plugin')) throw new Error('当前运行未启用 manage_plugin');
        if ((run.branchId || run.session.activeBranchId) && !['list', 'inspect', 'health', 'history', 'diff'].includes(String(args.action)))
          throw new Error('探索分支禁止修改全局插件');
      }
      const registry = kernel.services.require<PluginLifecycleCoordinator>('plugins.lifecycle');
      const output = await managePlugin(manager, registry, args, ctx.signal);
      return { output, summary: '插件管理 ' + args.action + ('status' in output ? ' ' + output.status : '') };
    });
  },
});
