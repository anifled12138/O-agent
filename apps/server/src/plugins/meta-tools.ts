import { makeCoreContract, type CapabilityExecutionContext, type CapabilityExecutionResult,
  type KernelPlugin, type Microkernel, type Scope } from '@harness/kernel';
import { newId, type CapabilityContract, type ChatMessage, type ModelUsage } from '@harness/protocol';
import { captureWorkspaceSnapshot } from '@harness/dag';
import type { ModelClient } from '@harness/provider';
import type { RunAgentParams } from '@harness/runtime';
import type { runRealAgentTurn, StreamEvent } from '../agent-runner.js';
import { evaluateToolApproval } from '../approval.js';
import { BOOTSTRAP_META_TOOL_NAMES, buildBootstrapMetaContracts, executeBootstrapMetaTool } from '../bootstrap-tools.js';
import { BUNDLE_MANAGER_SERVICE, type BundleDraft, type PluginBundleManager } from '../plugin-bundle.js';
import type { ChatSession, PlanStep, StoredCheckpoint, StoredMessage } from '../store.js';
import type { AsyncTaskCoordinator } from './async-tasks.js';

type TurnParams = Parameters<typeof runRealAgentTurn>[0];

export interface RunExecutionContext extends TurnParams {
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
  if (params.uiArtifactsEnabled === false) excluded.add('render_ui');
  if (params.subagentEnabled === false) {
    excluded.add('spawn_subagent');
    excluded.add('message_subagent');
  }
  if (!params.kernel.services.has('async.coordinator') && !params.asyncCoordinator) excluded.add('message_subagent');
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

function capSubagentOutput(raw: string, maxChars = 8_000): string {
  if (raw.length <= maxChars) return raw;
  return `${raw.slice(0, maxChars)}\n...[子代理工具输出已截断，原长 ${raw.length} 字符]`;
}

export async function runIsolatedSubagentTurn(params: {
  role: string;
  task: string;
  session: ChatSession;
  modelClient: ModelClient;
  kernel: Microkernel;
  priorHistory?: ChatMessage[];
  remoteToolExecutor?: (
    toolName: string,
    args: Record<string, unknown>,
  ) => Promise<{ output: unknown; summary?: string }>;
  signal: AbortSignal;
}): Promise<{
  role: string;
  summary: string;
  steps: number;
  toolCalls: number;
  usage: ModelUsage;
  history: ChatMessage[];
}> {
  const subMessages: ChatMessage[] =
    params.priorHistory && params.priorHistory.length > 0
      ? [...params.priorHistory, { role: 'user', content: params.task }]
      : [
          {
            role: 'system',
            content: `你是主助手派生的只读调研子代理（角色：${params.role}）。当前工作区：${params.session.workspaceDir}。
请只用只读工具高效调查事实，最后返回一份简洁、精准、带文件路径与行号依据的结构化摘要给主助手。`,
          },
          { role: 'user', content: params.task },
        ];

  const subUsage: ModelUsage = {
    promptTokens: 0,
    completionTokens: 0,
    cachedPromptTokens: 0,
    totalTokens: 0,
  };
  let toolCallsCount = 0;
  let steps = 0;
  let finalReply = '';

  const subCtrl = new AbortController();
  const subTimer = setTimeout(() => subCtrl.abort(new Error('子代理调研超时 (90s)')), 90_000);
  const onParentAbort = () => subCtrl.abort(params.signal.reason);
  params.signal.addEventListener('abort', onParentAbort, { once: true });

  const allowedSubTools =
    params.session.permissionProfile !== 'ask_every_time'
      ? PARALLEL_SAFE_TOOLS
      : WORKSPACE_READ_ONLY_TOOLS;

  try {
    for (let s = 0; s < 8; s++) {
      if (subCtrl.signal.aborted) throw new Error('子代理已中止或超时');
      steps++;
      const lease = params.kernel.acquireLease();
      try {
        const readOnlyContracts = lease
          .listContracts()
          .filter((c) => allowedSubTools.has(c.name) && c.effectClass === 'read_only' && c.tier === 'BUILTIN');
        const res = await params.modelClient.complete({
          messages: subMessages,
          tools: readOnlyContracts,
          signal: subCtrl.signal,
        });
        subUsage.promptTokens += res.usage.promptTokens;
        subUsage.completionTokens += res.usage.completionTokens;
        subUsage.cachedPromptTokens += res.usage.cachedPromptTokens;
        subUsage.totalTokens += res.usage.totalTokens;

        if (res.content) finalReply = res.content;
        if (res.finishReason === 'length' && res.toolCalls.length === 0) {
          finalReply = `${finalReply}\n\n[子代理输出因长度上限被截断]`.trim();
          break;
        }
        if (res.toolCalls.length === 0) break;

        subMessages.push({
          role: 'assistant',
          content: res.content,
          reasoning: res.reasoning,
          toolCalls: res.toolCalls,
        });
        const results = await Promise.all(
          res.toolCalls.map(async (tc) => {
            toolCallsCount++;
            try {
              const cap = readOnlyContracts.find((c) => c.name === tc.name);
              if (
                !cap ||
                evaluateToolApproval(params.session.permissionProfile, tc.name, tc.arguments, cap.tier, {
                  source: 'subagent',
                  effect: cap.effectClass,
                }).decision !== 'allow'
              ) {
                throw new Error('子代理权限不足');
              }
              const out = params.remoteToolExecutor
                ? await params.remoteToolExecutor(tc.name, tc.arguments)
                : await lease.invoke(tc.name, tc.arguments, {
                    taskId: `${params.session.id}:sub`,
                    sessionId: params.session.id,
                    source: 'subagent',
                    nodeId: params.session.executionNodeId,
                    toolCallId: tc.id,
                    workspaceDir: params.session.workspaceDir,
                    runtimeId: params.kernel.runtimeId,
                    signal: subCtrl.signal,
                  });
              return {
                tc,
                content: capSubagentOutput(JSON.stringify(out.output), 8000),
              };
            } catch (err) {
              return {
                tc,
                content: JSON.stringify({ error: err instanceof Error ? err.message : String(err) }),
              };
            }
          }),
        );
        for (const r of results) {
          subMessages.push({
            role: 'tool',
            toolCallId: r.tc.id,
            toolName: r.tc.name,
            content: r.content,
          });
        }
      } finally {
        await lease.release();
      }
    }
  } finally {
    clearTimeout(subTimer);
    params.signal.removeEventListener('abort', onParentAbort);
  }

  return {
    role: params.role,
    summary: finalReply.trim() || '子代理已完成调研。',
    steps,
    toolCalls: toolCallsCount,
    usage: subUsage,
    history: subMessages,
  };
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
  return makeCoreContract({
    pluginId: 'core:subagents',
    id: 'core.spawn_subagent',
    name: 'spawn_subagent',
    effectClass: 'read_only',
    description:
      '派生一个拥有独立上下文窗口的轻量只读子代理（可执行 list_files/read_file/grep_search/glob_files/web_search/web_fetch）去深入调研大代码库或资料，并仅返回精炼结论，避免污染主对话上下文。',
    tags: ['core', 'runtime', 'subagent'],
    inputSchema: {
      type: 'object',
      properties: {
        role: { type: 'string', description: '子代理角色简称，如 "代码库调研员"' },
        task: { type: 'string', description: '交给子代理的具体调研目标与期望返回内容' },
        async: {
          type: 'boolean',
          description: '设为 true 时在后台并行运行子代理并立即返回 taskId，完成后自动唤醒主 Agent（适合并行调研）',
        },
      },
      // Track 3 also accepts a batch via tasks. Its dispatcher validates each job.
    },
    timeoutMs: 90000,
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
    timeoutMs: 90000,
  });
}

function buildUpdatePlanContract(): CapabilityContract {
  return makeCoreContract({
    pluginId: 'core:plan',
    id: 'session.update_plan',
    name: 'update_plan',
    effectClass: 'read_only',
    description:
      '创建或更新长程任务的依赖步骤图（支持 dependsOn 声明步骤间依赖、状态变更与完成摘要；在本机工作区将步骤标记为 done 时自动保存检查点）。',
    tags: ['plan', 'dag'],
    inputSchema: {
      type: 'object',
      properties: {
        steps: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              id: { type: 'string', description: '步骤唯一短标识，如 step_1' },
              title: { type: 'string', description: '简洁步骤标题' },
              goal: { type: 'string', description: '可选：该步骤具体目标' },
              status: { type: 'string', enum: ['pending', 'in_progress', 'done', 'failed'] },
              dependsOn: { type: 'array', items: { type: 'string' }, description: '前置依赖的步骤 id 数组' },
              summary: { type: 'string', description: '完成时的简短结果摘要' },
              failureReason: { type: 'string', description: '失败时的原因说明' },
            },
            required: ['id', 'title', 'status'],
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
      '在对话中渲染一个受控沙箱交互式 HTML/CSS/SVG/JS 视图卡片（适合实验数据图表、交互式对比表格、架构可视化或小型交互工具）。HTML 必须自包含、无需外链 CDN、自动适配明暗主题变量（--fg/--bg/--muted/--border/--accent）。',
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
      '当任务需求存在关键歧义或需要用户二选一时，弹出结构化选项卡片请用户确认，避免盲目猜测。',
    tags: ['core', 'interaction'],
    inputSchema: {
      type: 'object',
      properties: {
        question: { type: 'string', description: '清晰简短的问题' },
        options: {
          type: 'array',
          items: { type: 'string' },
          description: '可选，最多 6 个候选选项。省略时由用户自由输入',
        },
        allowCustom: { type: 'boolean', description: '是否允许用户输入自定义回答，默认 true' },
      },
      required: ['question'],
    },
    timeoutMs: 300000,
  });
}


const updatePlan: RunHandler = async ({ session, store, emit, remoteToolExecutor, signal }, args) => {
  const rawSteps = Array.isArray(args.steps) ? args.steps : [];
  const prevById = new Map(session.planSteps.map((s) => [s.id, s]));
  const stepNow = new Date().toISOString();

  let newlyDoneCheckpointId: string | undefined;
  let checkpoint: StoredCheckpoint | undefined;
  const hasNewlyDone = rawSteps.some((item, idx) => {
    const s = item as Record<string, unknown>;
    const sid = String(s.id ?? `step_${idx + 1}`);
    const prev = prevById.get(sid);
    return String(s.status) === 'done' && prev?.status !== 'done';
  });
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

  const nextSteps: PlanStep[] = rawSteps.map((item, idx) => {
    const s = item as Record<string, unknown>;
    const sid = String(s.id ?? `step_${idx + 1}`);
    const prev = prevById.get(sid);
    const status = (['pending', 'in_progress', 'done', 'failed', 'invalidated'].includes(
      String(s.status),
    )
      ? String(s.status)
      : 'pending') as PlanStep['status'];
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
      title: String(s.title ?? prev?.title ?? `步骤 ${idx + 1}`),
      goal: s.goal ? String(s.goal) : prev?.goal,
      status,
      dependsOn: dependsOn && dependsOn.length > 0 ? dependsOn : undefined,
      revision: prev?.revision ?? 1,
      summary: s.summary ? String(s.summary) : status === 'done' ? prev?.summary : undefined,
      checkpointId: ckptId,
      failureReason: s.failureReason ? String(s.failureReason) : undefined,
      updatedAt: stepNow,
    };
  });

  signal.throwIfAborted();
  const saved = store.withSessionWrite(() => {
    if (checkpoint) store.saveCheckpoint(checkpoint);
    store.saveRunSession({ ...session, planSteps: nextSteps, updatedAt: stepNow });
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
  const title = String(args.title ?? '交互式视图').trim() || '交互式视图';
  const html = String(args.html ?? '').trim();
  if (!html) throw new Error('render_ui 需要提供 html 内容');
  if (html.length > 200_000) throw new Error('render_ui HTML 大小不能超过 200 KB');
  const height = Math.min(Math.max(Number(args.height ?? 340), 160), 720);
  return {
    output: { ok: true, uiArtifact: { title, html, height } },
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
  const asyncCoordinator = kernel.getService<AsyncTaskCoordinator>('async.coordinator') ?? run.asyncCoordinator;
  const customRunner = kernel.getService<CustomSubagentDispatcher>('agents.runner');
  if (customRunner) {
    const customRes = await customRunner({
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
  }
  const role = String(args.role ?? '代码调研子代理').trim() || '调研子代理';
  const task = String(args.task ?? '').trim();
  if (!task) throw new Error('spawn_subagent 需要提供 task 参数');
  if (Boolean(args.async) && asyncCoordinator) {
    const launched = await asyncCoordinator.launchSubagent({
      sessionId: session.id,
      branchId: effectiveBranchId ?? null,
      workspaceDir: session.workspaceDir,
      role,
      prompt: task,
    });
    return {
      output: {
        async: true,
        taskId: launched.id,
        role,
        status: launched.status,
        logRelPath: launched.logRelPath,
        note: '子代理已在后台并行启动，完成后系统会自动将结论投递给你，无需轮询。',
      },
      summary: `已异步派发子代理「${role}」(${launched.id})`,
    };
  }
  const subRes = await runIsolatedSubagentTurn({
    role,
    task,
    session,
    modelClient,
    kernel,
    remoteToolExecutor,
    signal,
  });
  subagentExtraUsage.promptTokens += subRes.usage.promptTokens;
  subagentExtraUsage.completionTokens += subRes.usage.completionTokens;
  subagentExtraUsage.cachedPromptTokens += subRes.usage.cachedPromptTokens;
  subagentExtraUsage.totalTokens += subRes.usage.totalTokens;
  return {
    output: {
      role: subRes.role,
      summary: subRes.summary,
      steps: subRes.steps,
      toolCalls: subRes.toolCalls,
    },
    summary: `子代理「${role}」完成调研（${subRes.steps} 轮 / ${subRes.toolCalls} 次工具调用）`,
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
    ? args.options.map((x) => String(x).trim()).filter(Boolean).slice(0, 6)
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
export const subagentsPlugin = () => metaPlugin('core:subagents', '子代理工具', [
  [buildSpawnSubagentContract(), spawnSubagent], [buildMessageSubagentContract(), messageSubagent],
]);
function managePluginContract() {
  return makeCoreContract({
    pluginId: 'core:bootstrap', id: 'bootstrap.manage_plugin', name: 'manage_plugin',
    exposure: 'deferred', effectClass: 'compensatable', tags: ['bootstrap', 'meta', 'run-bound'],
    description: '列出、检查、创建、更新、回滚或启停版本化插件。单脚本提供 name 和 sourceCode，多文件提供完整 manifest 和 files，更新也可只提供 files 补丁。'
      + '每个工具都要通过 AST 审计和 sampleInput 沙箱试跑，L3 试跑只使用临时目录，无网络和密钥。改写 L2 脚本默认按 L1 执行。升级新增权限需审批，pending_approval 表示尚未生效。',
    inputSchema: {
      type: 'object', required: ['action'], additionalProperties: false,
      properties: {
        action: { type: 'string', enum: ['list', 'inspect', 'create', 'update', 'rollback', 'toggle'] },
        pluginId: { type: 'string', description: '目标插件 ID，单脚本默认 ext.tool.<name>' },
        id: { type: 'string', description: 'pluginId 的别名' },
        version: { type: 'string', description: 'SemVer，创建默认 1.0.0，更新默认递增补丁号，回滚必填历史版本' },
        enabled: { type: 'boolean', description: 'toggle 必填' },
        name: { type: 'string' }, description: { type: 'string' },
        sourceCode: { type: 'string', description: 'L1 纯函数 input => ({...}) 或 L3 async (input, broker) => ({...})' },
        tier: { type: 'string', enum: ['L1_FRAGMENT', 'L3_RELEASE'] },
        sampleInput: { type: 'object' },
        permissions: { type: 'object', description: '最小权限，timeoutMs 500~30000，maxMemoryMb 32~256' },
        manifest: { type: 'object', description: '含 id、name、description 和 tools（name、description、entry、sampleInput 等）' },
        files: { type: 'object', description: '相对路径到 UTF-8 内容，单文件 ≤512 KiB，包 ≤2 MiB' },
        bundle: { type: 'object', description: '含 manifest 和 files 的便携插件包' },
      },
    },
  });
}

async function managePlugin(manager: PluginBundleManager, args: BundleDraft & { action?: string; enabled?: boolean },
  signal?: AbortSignal) {
  const id = args.pluginId ?? args.id ?? '';
  switch (args.action) {
    case 'list':
      return { bundles: manager.listBundles().map(({ id, name, version, tools, enabled, lifecycleState }) =>
        ({ id, name, version, tools, enabled, lifecycleState })) };
    case 'inspect': {
      const bundle = manager.getBundle(id);
      if (!bundle) throw new Error('插件包不存在');
      return { bundle, summary: manager.lifecycle(id) };
    }
    case 'create':
    case 'update': {
      const result = await manager.publishDraft(args.action, args, signal);
      if (result.status !== 'active') return { ok: false, ...result };
      return { ok: true, pluginId: result.bundle.id, version: result.bundle.version, ...result };
    }
    case 'rollback':
      if (!args.version) throw new Error('请指定要回滚的版本');
      return { ok: true, ...await manager.rollback(id, args.version) };
    case 'toggle':
      if (typeof args.enabled !== 'boolean') throw new Error('请指定启用状态 enabled');
      return { ok: true, bundle: await manager.toggleBundle(id, args.enabled) };
    default: throw new Error('未知的插件操作');
  }
}

export const bootstrapPlugin = (): KernelPlugin => ({
  id: 'core:bootstrap', name: '能力自举引擎',
  setup(kernel, scope) {
    for (const contract of buildBootstrapMetaContracts())
      registerRunTool(kernel, scope, { ...contract, exposure: 'deferred' }, bootstrapTool);
    kernel.registerScopedCapability(scope, managePluginContract(), async (args, ctx) => {
      const manager = kernel.getService<PluginBundleManager>(BUNDLE_MANAGER_SERVICE);
      if (!manager) throw new Error('插件包管理器未启用');
      if (ctx.runId || ctx.source) {
        const run = runContexts(kernel).require(ctx);
        if (run.excluded.has('manage_plugin')) throw new Error('当前运行未启用 manage_plugin');
        if ((run.branchId || run.session.activeBranchId) && args.action !== 'list' && args.action !== 'inspect')
          throw new Error('探索分支禁止修改全局插件');
      }
      const output = await managePlugin(manager, args, ctx.signal);
      return { output, summary: '插件管理 ' + args.action + ('status' in output ? ' ' + output.status : '') };
    });
  },
});
