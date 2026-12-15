import { promises as fs } from 'node:fs';
import path from 'node:path';
import {
  computeDigest,
  newId,
  type CapabilityContract,
  type ChatMessage,
  type MessageAttachment,
  type ModelUsage,
} from '@harness/protocol';
import { safeResolveReal, type Microkernel } from '@harness/kernel';
import type { ModelClient } from '@harness/provider';
import type { BootstrapEngine } from '@harness/bootstrap';
import { captureWorkspaceSnapshot } from '@harness/dag';
import {
  evaluateToolApproval,
  type ApprovalBroker,
  type PendingApproval,
} from './approval.js';
import type { InteractionBroker, PendingQuestion } from './interaction.js';
import { compactSessionContext, estimateSessionContextTokens } from './compaction.js';
import { formatProjectContextForPrompt, loadWorkspaceProjectContext } from './workspace-context.js';
import {
  BOOTSTRAP_META_TOOL_NAMES,
  buildBootstrapMetaContracts,
  executeBootstrapMetaTool,
} from './bootstrap-tools.js';
import type { CronScheduler } from './scheduler.js';
import type { ToolWorkshopManager } from './tool-manager.js';
import type {
  ChatSession,
  ExperienceNote,
  HarnessStore,
  PlanStep,
  StoredMessage,
  ToolCallTrace,
} from './store.js';

export type StreamEvent =
  | { type: 'user_message'; message: StoredMessage }
  | { type: 'checkpoint'; checkpointId: string }
  | { type: 'context_compacted'; beforeTokens: number; afterTokens: number; summary: string }
  | { type: 'reasoning_delta'; delta: string }
  | { type: 'text_delta'; delta: string }
  | { type: 'plan_update'; steps: PlanStep[] }
  | { type: 'approval_required'; approval: PendingApproval }
  | { type: 'approval_resolved'; approvalId: string; decision: string }
  | { type: 'question_required'; question: PendingQuestion }
  | { type: 'question_resolved'; questionId: string; answer: string }
  | { type: 'tool_start'; tool: ToolCallTrace }
  | { type: 'tool_result'; tool: ToolCallTrace }
  | { type: 'capability_created'; capability: CapabilityContract }
  | { type: 'done'; message: StoredMessage }
  | { type: 'error'; error: string };

const MAX_AGENT_STEPS = 30;
const WORKSPACE_READ_ONLY_TOOLS = new Set([
  'list_files',
  'read_file',
  'grep_search',
  'glob_files',
  'read_background_output',
]);
const PARALLEL_SAFE_TOOLS = new Set([
  ...WORKSPACE_READ_ONLY_TOOLS,
  'web_search',
  'web_fetch',
]);

/**
 * Cap a single newly appended tool output once upon insertion (append-only!),
 * preserving LLM Prompt/KV Cache prefix stability across all subsequent steps.
 */
function capToolOutputForModel(raw: string, maxChars = 12_000): string {
  if (raw.length <= maxChars) return raw;
  return `${raw.slice(0, maxChars)}\n...[工具输出已截断，原长 ${raw.length} 字符，请缩小查询范围或分页读取]`;
}

function buildSpawnSubagentContract(): CapabilityContract {
  const now = new Date().toISOString();
  return {
    id: 'core.spawn_subagent',
    name: 'spawn_subagent',
    version: '2.1.0',
    tier: 'BUILTIN',
    digest: computeDigest({ id: 'core.spawn_subagent', v: '2.1.0' }),
    runtimeScope: 'portable',
    effectClass: 'read_only',
    description:
      '派生一个拥有独立上下文窗口的轻量只读子代理（可执行 list_files/read_file/grep_search/glob_files/web_search/web_fetch）去深入调研大代码库或资料，并仅返回精炼结论，避免污染主对话上下文。',
    tags: ['core', 'runtime', 'subagent'],
    inputSchema: {
      type: 'object',
      properties: {
        role: { type: 'string', description: '子代理角色简称，如 "代码库调研员"' },
        task: { type: 'string', description: '交给子代理的具体调研目标与期望返回内容' },
      },
      required: ['task'],
    },
    outputSchema: { type: 'object' },
    permissions: {
      fsReadPaths: ['.'],
      fsWritePaths: [],
      netHttpsHosts: [],
      secretNames: [],
      trustedCommands: [],
      maxMemoryMb: 128,
      timeoutMs: 90000,
    },
    status: 'active',
    evidenceCount: 0,
    createdAt: now,
    updatedAt: now,
  };
}

async function runIsolatedSubagentTurn(params: {
  role: string;
  task: string;
  session: ChatSession;
  modelClient: ModelClient;
  kernel: Microkernel;
  remoteToolExecutor?: (
    toolName: string,
    args: Record<string, unknown>,
  ) => Promise<{ output: unknown; summary?: string }>;
  signal: AbortSignal;
}): Promise<{ role: string; summary: string; steps: number; toolCalls: number; usage: ModelUsage }> {
  const subMessages: ChatMessage[] = [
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

  // Enforce 90s wall-clock cap on subagents so they can never stall the parent turn
  const subCtrl = new AbortController();
  const subTimer = setTimeout(() => subCtrl.abort(new Error('子代理调研超时 (90s)')), 90_000);
  const onParentAbort = () => subCtrl.abort(params.signal.reason);
  params.signal.addEventListener('abort', onParentAbort, { once: true });

  const allowedSubTools =
    params.session.permissionProfile === 'workspace_auto'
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
          .filter((c) => allowedSubTools.has(c.name));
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
              const out = params.remoteToolExecutor
                ? await params.remoteToolExecutor(tc.name, tc.arguments)
                : await lease.invoke(tc.name, tc.arguments, {
                    taskId: `${params.session.id}:sub`,
                    nodeId: params.session.executionNodeId,
                    toolCallId: tc.id,
                    workspaceDir: params.session.workspaceDir,
                    runtimeId: params.kernel.runtimeId,
                    signal: subCtrl.signal,
                  });
              return {
                tc,
                content: capToolOutputForModel(JSON.stringify(out.output), 8000),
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
  };
}

function buildSystemPrompt(
  session: ChatSession,
  notes: ExperienceNote[],
  projectContextBlock = '',
): string {
  const activeNotes = notes.filter((n) => n.enabled).slice(0, 5);
  const notesBlock =
    activeNotes.length > 0
      ? `\n\n## 历史经验笔记（可直接参考）\n${activeNotes.map((n) => `### ${n.title}\n${n.content}`).join('\n\n')}`
      : '';
  const summaryBlock = session.compactedSummary
    ? `\n\n## 较早对话压缩摘要\n${session.compactedSummary}`
    : '';

  return `你是一个高效、务实、可直接操作工作区和终端的智能助手（O-Agent）。
当前工作区目录：${session.workspaceDir}

工作原则：
1. 尽量直接用工具验证事实和完成任务，不要凭空猜测文件内容或命令结果。
2. 简单问题直接回答；涉及 3 步以上的复杂任务，先调用 update_plan 列出清晰步骤（支持 dependsOn 依赖关系）并随进度更新状态。
3. **能力自举优先**：遇到重复性数据处理、特定领域解析、外部 API 适配或项目自动化需求时，可先用 inspect_tool 查看已有自定义工具；没有则用 create_tool 现场编写（纯计算用 L1；需要工作区文件/HTTPS 时申请 L3 受控插件并由用户批准）；若已有工具遇边界错误，用 update_tool 自主修复并热更新；总结出的稳定方法论可用 save_skill 沉淀为可复用技能。
4. 回答使用简洁清晰的中文和 Markdown 格式。${projectContextBlock}${summaryBlock}${notesBlock}`;
}

function buildUpdatePlanContract(): CapabilityContract {
  const now = new Date().toISOString();
  return {
    id: 'session.update_plan',
    name: 'update_plan',
    version: '2.1.0',
    tier: 'BUILTIN',
    digest: computeDigest({ id: 'session.update_plan', v: '2.1.0' }),
    runtimeScope: 'portable',
    effectClass: 'read_only',
    description:
      '创建或更新长程任务的依赖步骤图（支持 dependsOn 声明步骤间依赖、状态变更与完成摘要；每步标记 done 时系统自动落盘真实工作区检查点）。',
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
    outputSchema: { type: 'object' },
    permissions: {
      fsReadPaths: [],
      fsWritePaths: [],
      netHttpsHosts: [],
      secretNames: [],
      trustedCommands: [],
      maxMemoryMb: 32,
      timeoutMs: 2000,
    },
    status: 'active',
    evidenceCount: 0,
    createdAt: now,
    updatedAt: now,
  };
}

function buildRenderUiContract(): CapabilityContract {
  const now = new Date().toISOString();
  return {
    id: 'core.render_ui',
    name: 'render_ui',
    version: '2.2.0',
    tier: 'BUILTIN',
    digest: computeDigest({ id: 'core.render_ui', v: '2.2.0' }),
    runtimeScope: 'portable',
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
    outputSchema: { type: 'object' },
    permissions: {
      fsReadPaths: [],
      fsWritePaths: [],
      netHttpsHosts: [],
      secretNames: [],
      trustedCommands: [],
      maxMemoryMb: 32,
      timeoutMs: 3000,
    },
    status: 'active',
    evidenceCount: 0,
    createdAt: now,
    updatedAt: now,
  };
}

function buildAskUserContract(): CapabilityContract {
  const now = new Date().toISOString();
  return {
    id: 'core.ask_user',
    name: 'ask_user',
    version: '2.1.0',
    tier: 'BUILTIN',
    digest: computeDigest({ id: 'core.ask_user', v: '2.1.0' }),
    runtimeScope: 'portable',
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
          description: '2~5 个候选选项',
        },
        allowCustom: { type: 'boolean', description: '是否允许用户输入自定义回答，默认 true' },
      },
      required: ['question', 'options'],
    },
    outputSchema: { type: 'object' },
    permissions: {
      fsReadPaths: [],
      fsWritePaths: [],
      netHttpsHosts: [],
      secretNames: [],
      trustedCommands: [],
      maxMemoryMb: 32,
      timeoutMs: 300000,
    },
    status: 'active',
    evidenceCount: 0,
    createdAt: now,
    updatedAt: now,
  };
}

async function hydrateMessageForModel(
  msg: StoredMessage,
  workspaceDir: string,
  supportsVision: boolean,
): Promise<ChatMessage> {
  const atts = msg.attachments ?? [];
  if (atts.length === 0) {
    return { role: msg.role, content: msg.content };
  }

  const hydratedAtts: MessageAttachment[] = [];
  const fileHints: string[] = [];

  for (const att of atts) {
    if (att.kind === 'image' && supportsVision) {
      let dataUrl = att.dataUrl;
      if (!dataUrl && att.relPath) {
        try {
          const safePath = await safeResolveReal(workspaceDir, att.relPath);
          const buf = await fs.readFile(safePath);
          dataUrl = `data:${att.mimeType};base64,${buf.toString('base64')}`;
        } catch {
          // ignore unreadable or out-of-workspace image
        }
      }
      if (dataUrl) {
        hydratedAtts.push({ ...att, dataUrl });
        continue;
      }
    }
    fileHints.push(
      `[已附加${att.kind === 'image' ? '图片（当前模型不支持直接看图，路径如下）' : '工作区文件'}: ${att.relPath} (${att.name}, ${att.size} bytes)]`,
    );
  }

  const combinedText =
    fileHints.length > 0 ? `${msg.content}\n\n${fileHints.join('\n')}`.trim() : msg.content;
  return {
    role: msg.role,
    content: combinedText,
    attachments: hydratedAtts.length > 0 ? hydratedAtts : undefined,
  };
}

/**
 * Real Streaming ReAct Agent Loop powered by Microkernel + BootstrapEngine + ApprovalBroker + Auto Compaction.
 */
export async function runRealAgentTurn(params: {
  session: ChatSession;
  userContent: string;
  attachments?: MessageAttachment[];
  modelClient: ModelClient;
  kernel: Microkernel;
  bootstrap: BootstrapEngine;
  toolManager?: ToolWorkshopManager;
  scheduler?: CronScheduler;
  remoteToolExecutor?: (
    toolName: string,
    args: Record<string, unknown>,
  ) => Promise<{ output: unknown; summary?: string }>;
  approvalBroker: ApprovalBroker;
  interactionBroker?: InteractionBroker;
  interactionEnabled?: boolean;
  subagentEnabled?: boolean;
  bootstrapEnabled?: boolean;
  uiArtifactsEnabled?: boolean;
  globalDataDir?: string;
  store: HarnessStore;
  signal: AbortSignal;
  emit: (event: StreamEvent) => void;
}): Promise<StoredMessage> {
  const {
    session,
    userContent,
    attachments,
    modelClient,
    kernel,
    bootstrap,
    toolManager,
    scheduler,
    remoteToolExecutor,
    approvalBroker,
    interactionBroker,
    interactionEnabled,
    subagentEnabled,
    bootstrapEnabled,
    uiArtifactsEnabled,
    globalDataDir,
    store,
    signal,
    emit,
  } = params;
  const now = new Date().toISOString();

  // 1. Save user message (strip large dataUrl from DB when relPath exists on disk)
  const priorMessages = store.listMessages(session.id);
  const storedAttachments = (attachments ?? []).map((a) => ({
    ...a,
    dataUrl: a.kind === 'image' && a.size <= 350_000 ? a.dataUrl : undefined,
  }));
  const userMsg: StoredMessage = {
    id: newId('msg'),
    sessionId: session.id,
    role: 'user',
    content: userContent,
    attachments: storedAttachments.length > 0 ? storedAttachments : undefined,
    toolCalls: [],
    createdAt: now,
  };
  store.saveMessage(userMsg);
  emit({ type: 'user_message', message: userMsg });

  if (priorMessages.length === 0 && (session.title === '新对话' || !session.title.trim())) {
    session.title = userContent.replace(/\s+/g, ' ').trim().slice(0, 32) || '新对话';
  }
  session.status = 'running';
  session.updatedAt = new Date().toISOString();
  store.saveSession(session);

  // 2. Capture real pre-turn workspace checkpoint for surgical rewind (local execution only)
  let checkpointId: string | undefined;
  if (!remoteToolExecutor) {
    const snap = await captureWorkspaceSnapshot(session.workspaceDir);
    checkpointId = newId('ckpt');
    store.saveCheckpoint({
      id: checkpointId,
      sessionId: session.id,
      workspaceTreeHash: snap.workspaceTreeHash,
      snapshot: snap.workspaceSnapshot,
      createdAt: new Date().toISOString(),
    });
    emit({ type: 'checkpoint', checkpointId });
  }

  // 3. Automatic context compaction when approaching model contextWindow (72% threshold)
  const allMessagesNow = [...priorMessages, userMsg];
  const ctxWindow = modelClient.config.contextWindow || 128000;
  const { estimatedTokens, activeMessages } = estimateSessionContextTokens(session, allMessagesNow);
  if (estimatedTokens >= ctxWindow * 0.72 && activeMessages.length > 6) {
    try {
      const compactRes = await compactSessionContext({
        session,
        messages: priorMessages,
        modelClient,
        keepRecentCount: 6,
        signal,
      });
      if (compactRes.compacted) {
        session.compactedSummary = compactRes.summary;
        session.compactedUpToMessageId = compactRes.compactedUpToMessageId;
        store.saveSession(session);
        emit({
          type: 'context_compacted',
          beforeTokens: compactRes.beforeTokens,
          afterTokens: compactRes.afterTokens,
          summary: compactRes.summary,
        });
      }
    } catch {
      // Non-fatal: continue turn even if compaction failed
    }
  }

  // 4. Build hydrated LLM conversation messages (+ project AGENTS.md & Skills index)
  const { activeMessages: messagesToSend } = estimateSessionContextTokens(session, allMessagesNow);
  const notes = store.listNotes();
  const projectCtxBlock = !remoteToolExecutor
    ? formatProjectContextForPrompt(
        await loadWorkspaceProjectContext(session.workspaceDir, globalDataDir).catch(() => ({ skills: [] })),
      )
    : '';
  const supportsVision = Boolean(modelClient.config.supportsVision);
  const llmMessages: ChatMessage[] = [
    { role: 'system', content: buildSystemPrompt(session, notes, projectCtxBlock) },
  ];
  for (const m of messagesToSend) {
    llmMessages.push(await hydrateMessageForModel(m, session.workspaceDir, supportsVision));
  }

  const allToolTraces: ToolCallTrace[] = [];
  const textSegments: string[] = [];
  let combinedReasoning = '';
  let hitMaxSteps = false;
  const totalUsage: ModelUsage = {
    promptTokens: 0,
    completionTokens: 0,
    cachedPromptTokens: 0,
    totalTokens: 0,
  };

  const updatePlanContract = buildUpdatePlanContract();
  const bootstrapContracts = buildBootstrapMetaContracts();
  const askUserContract = buildAskUserContract();
  const spawnSubagentContract = buildSpawnSubagentContract();
  const renderUiContract = buildRenderUiContract();

  kernel.events.append({
    taskId: session.id,
    nodeId: session.executionNodeId,
    kind: 'task.created',
    payload: {
      model: modelClient.config.model,
      permissionProfile: session.permissionProfile,
      promptChars: userContent.length,
    },
  });

  try {
    for (let step = 0; step < MAX_AGENT_STEPS; step++) {
      if (signal.aborted) {
        throw new Error('已停止生成');
      }

      const lease = kernel.acquireLease();
      try {
        const kernelTools = lease
          .listContracts()
          .filter((c) => !['fs_write', 'cap_search', 'cap_forge_l1'].includes(c.name));
        const exposedTools: CapabilityContract[] = [
          ...kernelTools,
          updatePlanContract,
          ...(bootstrapEnabled !== false ? bootstrapContracts : []),
          ...(interactionBroker && interactionEnabled !== false ? [askUserContract] : []),
          ...(subagentEnabled !== false ? [spawnSubagentContract] : []),
          ...(uiArtifactsEnabled !== false ? [renderUiContract] : []),
        ];

        // NOTE: Strictly append-only llmMessages inside the turn — never mutate earlier messages
        // in-place so LLM Prompt/KV Cache stays warm across all tool-call steps!
        let stepText = '';
        let stepReasoning = '';
        const response = modelClient.streamComplete
          ? await modelClient.streamComplete(
              { messages: llmMessages, tools: exposedTools, signal },
              {
                onTextDelta: (delta) => {
                  stepText += delta;
                  emit({ type: 'text_delta', delta });
                },
                onReasoningDelta: (delta) => {
                  stepReasoning += delta;
                  emit({ type: 'reasoning_delta', delta });
                },
              },
            )
          : await modelClient.complete({ messages: llmMessages, tools: exposedTools, signal });

        if (!modelClient.streamComplete) {
          if (response.reasoning) {
            stepReasoning = response.reasoning;
            emit({ type: 'reasoning_delta', delta: response.reasoning });
          }
          if (response.content) {
            stepText = response.content;
            emit({ type: 'text_delta', delta: response.content });
          }
        }

        totalUsage.promptTokens += response.usage.promptTokens;
        totalUsage.completionTokens += response.usage.completionTokens;
        totalUsage.cachedPromptTokens += response.usage.cachedPromptTokens;
        totalUsage.totalTokens += response.usage.totalTokens;

        if (stepReasoning) {
          combinedReasoning = combinedReasoning ? `${combinedReasoning}\n\n${stepReasoning}` : stepReasoning;
        }
        if (stepText.trim()) {
          textSegments.push(stepText.trim());
        }

        if (response.toolCalls.length === 0) {
          break;
        }
        if (step === MAX_AGENT_STEPS - 1) {
          hitMaxSteps = true;
        }

        llmMessages.push({
          role: 'assistant',
          content: response.content,
          reasoning: response.reasoning,
          toolCalls: response.toolCalls,
        });

        // Fast path: execute multiple safe read-only tool calls in parallel!
        const canRunInParallel =
          response.toolCalls.length > 1 &&
          response.toolCalls.every(
            (tc) =>
              PARALLEL_SAFE_TOOLS.has(tc.name) &&
              !evaluateToolApproval(session.permissionProfile, tc.name, tc.arguments).requiresApproval,
          );

        if (canRunInParallel) {
          const parallelResults = await Promise.all(
            response.toolCalls.map(async (tc) => {
              const started = performance.now();
              const trace: ToolCallTrace = {
                id: tc.id,
                name: tc.name,
                args: tc.arguments,
                status: 'running',
              };
              allToolTraces.push(trace);
              emit({ type: 'tool_start', tool: trace });
              try {
                const execRes = remoteToolExecutor
                  ? await remoteToolExecutor(tc.name, tc.arguments)
                  : await lease.invoke(tc.name, tc.arguments, {
                      taskId: session.id,
                      nodeId: session.executionNodeId,
                      toolCallId: tc.id,
                      workspaceDir: session.workspaceDir,
                      runtimeId: kernel.runtimeId,
                      signal,
                    });
                trace.status = 'done';
                trace.summary = execRes.summary ?? `完成 ${tc.name}`;
                trace.output = execRes.output;
                trace.durationMs = Math.round(performance.now() - started);
                emit({ type: 'tool_result', tool: trace });
                kernel.events.append({
                  taskId: session.id,
                  nodeId: session.executionNodeId,
                  kind: 'turn.tool.result',
                  payload: {
                    toolName: tc.name,
                    status: 'done',
                    durationMs: trace.durationMs,
                    summary: trace.summary,
                  },
                });
                return {
                  tc,
                  content: capToolOutputForModel(JSON.stringify(execRes.output)),
                };
              } catch (toolErr) {
                const errMsg = toolErr instanceof Error ? toolErr.message : String(toolErr);
                trace.status = 'error';
                trace.error = errMsg;
                trace.summary = `失败：${errMsg.slice(0, 80)}`;
                trace.durationMs = Math.round(performance.now() - started);
                emit({ type: 'tool_result', tool: trace });
                return { tc, content: JSON.stringify({ error: errMsg }) };
              }
            }),
          );
          for (const item of parallelResults) {
            llmMessages.push({
              role: 'tool',
              toolCallId: item.tc.id,
              toolName: item.tc.name,
              content: item.content,
            });
          }
          continue;
        }

        for (const tc of response.toolCalls) {
          const started = performance.now();
          const trace: ToolCallTrace = {
            id: tc.id,
            name: tc.name,
            args: tc.arguments,
            status: 'running',
          };
          allToolTraces.push(trace);
          emit({ type: 'tool_start', tool: trace });

          // Detect malformed streamed JSON tool arguments early and guide the model to retry
          if (typeof tc.arguments._parseError === 'string') {
            const errMsg = `工具参数 JSON 解析失败：${tc.arguments._parseError}，请重新输出合法的 JSON 参数`;
            trace.status = 'error';
            trace.error = errMsg;
            trace.summary = `参数解析失败：${tc.name}`;
            trace.durationMs = Math.round(performance.now() - started);
            emit({ type: 'tool_result', tool: trace });
            llmMessages.push({
              role: 'tool',
              toolCallId: tc.id,
              toolName: tc.name,
              content: JSON.stringify({ error: errMsg }),
            });
            continue;
          }

          // Interactive Permission Gate (including L3 source-code modification & L2->L3 promotion)
          const existingTargetTool =
            (tc.name === 'update_tool' || tc.name === 'promote_tool') && tc.arguments.nameOrId
              ? store.getCustomTool(String(tc.arguments.nameOrId))
              : undefined;
          const check = evaluateToolApproval(
            session.permissionProfile,
            tc.name,
            tc.arguments,
            existingTargetTool?.tier,
          );
          if (check.requiresApproval) {
            const { approval, promise } = approvalBroker.request(
              {
                sessionId: session.id,
                toolCallId: tc.id,
                toolName: tc.name,
                args: tc.arguments,
                reason: check.reason ?? '该操作需要你的确认',
              },
              signal,
            );
            emit({ type: 'approval_required', approval });
            const decision = await promise;
            emit({ type: 'approval_resolved', approvalId: approval.id, decision });

            if (decision === 'allow_auto') {
              session.permissionProfile = 'workspace_auto';
              store.saveSession(session);
            } else if (decision === 'deny') {
              trace.status = 'error';
              trace.error = '用户拒绝了该操作';
              trace.summary = `已拒绝执行 ${tc.name}`;
              trace.durationMs = Math.round(performance.now() - started);
              emit({ type: 'tool_result', tool: trace });
              llmMessages.push({
                role: 'tool',
                toolCallId: tc.id,
                toolName: tc.name,
                content: JSON.stringify({ error: '用户拒绝了此操作，请尊重决定并调整方案。' }),
              });
              continue;
            }
          }

          try {
            let resultObj: unknown;
            let summary = `完成 ${tc.name}`;

            if (tc.name === 'update_plan') {
              const rawSteps = Array.isArray(tc.arguments.steps) ? tc.arguments.steps : [];
              const prevById = new Map(session.planSteps.map((s) => [s.id, s]));
              const stepNow = new Date().toISOString();

              // Capture a real workspace checkpoint if any step newly became 'done'
              let newlyDoneCheckpointId: string | undefined;
              const hasNewlyDone = rawSteps.some((item, idx) => {
                const s = item as Record<string, unknown>;
                const sid = String(s.id ?? `step_${idx + 1}`);
                const prev = prevById.get(sid);
                return String(s.status) === 'done' && prev?.status !== 'done';
              });
              if (hasNewlyDone && !remoteToolExecutor) {
                const stepSnap = await captureWorkspaceSnapshot(session.workspaceDir);
                newlyDoneCheckpointId = newId('ckpt');
                store.saveCheckpoint({
                  id: newlyDoneCheckpointId,
                  sessionId: session.id,
                  workspaceTreeHash: stepSnap.workspaceTreeHash,
                  snapshot: stepSnap.workspaceSnapshot,
                  createdAt: stepNow,
                });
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

              session.planSteps = nextSteps;
              session.updatedAt = stepNow;
              store.saveSession(session);
              emit({ type: 'plan_update', steps: nextSteps });
              resultObj = {
                ok: true,
                stepCount: nextSteps.length,
                checkpointId: newlyDoneCheckpointId,
              };
              summary = newlyDoneCheckpointId
                ? `更新任务步骤（${nextSteps.length} 步，已自动保存工作区检查点）`
                : `更新任务计划（${nextSteps.length} 步）`;
            } else if (tc.name === 'render_ui') {
              const title = String(tc.arguments.title ?? '交互式视图').trim() || '交互式视图';
              const html = String(tc.arguments.html ?? '').trim();
              if (!html) throw new Error('render_ui 需要提供 html 内容');
              if (html.length > 200_000) throw new Error('render_ui HTML 大小不能超过 200 KB');
              const height = Math.min(Math.max(Number(tc.arguments.height ?? 340), 160), 720);
              resultObj = {
                ok: true,
                uiArtifact: { title, html, height },
              };
              summary = `渲染交互式视图：${title}`;
            } else if (tc.name === 'spawn_subagent') {
              const role = String(tc.arguments.role ?? '代码调研子代理').trim() || '调研子代理';
              const task = String(tc.arguments.task ?? '').trim();
              if (!task) throw new Error('spawn_subagent 需要提供 task 参数');
              const subRes = await runIsolatedSubagentTurn({
                role,
                task,
                session,
                modelClient,
                kernel,
                remoteToolExecutor,
                signal,
              });
              totalUsage.promptTokens += subRes.usage.promptTokens;
              totalUsage.completionTokens += subRes.usage.completionTokens;
              totalUsage.cachedPromptTokens += subRes.usage.cachedPromptTokens;
              totalUsage.totalTokens += subRes.usage.totalTokens;
              resultObj = {
                role: subRes.role,
                summary: subRes.summary,
                steps: subRes.steps,
                toolCalls: subRes.toolCalls,
              };
              summary = `子代理「${role}」完成调研（${subRes.steps} 轮 / ${subRes.toolCalls} 次工具调用）`;
            } else if (tc.name === 'ask_user' && interactionBroker) {
              const qText = String(tc.arguments.question ?? '').trim() || '请确认你的偏好';
              const rawOpts = Array.isArray(tc.arguments.options)
                ? tc.arguments.options.map((x) => String(x).trim()).filter(Boolean).slice(0, 6)
                : [];
              const { question, promise } = interactionBroker.ask(
                {
                  sessionId: session.id,
                  toolCallId: tc.id,
                  question: qText,
                  options: rawOpts,
                  allowCustom: tc.arguments.allowCustom !== false,
                },
                signal,
              );
              emit({ type: 'question_required', question });
              const answer = await promise;
              emit({ type: 'question_resolved', questionId: question.id, answer });
              resultObj = { question: qText, answer };
              summary = `用户已回复：${answer.slice(0, 48)}`;
            } else if (BOOTSTRAP_META_TOOL_NAMES.has(tc.name)) {
              if (toolManager) {
                const res = await executeBootstrapMetaTool({
                  toolName: tc.name,
                  args: tc.arguments,
                  session,
                  toolManager,
                  scheduler,
                  globalDataDir,
                  onCapabilityChanged: (contract) => {
                    emit({ type: 'capability_created', capability: contract });
                  },
                });
                resultObj = res.output;
                summary = res.summary;
              } else if (tc.name === 'create_tool') {
                const sampleInput =
                  (tc.arguments.sampleInput as Record<string, unknown>) &&
                  typeof tc.arguments.sampleInput === 'object'
                    ? (tc.arguments.sampleInput as Record<string, unknown>)
                    : {};
                const forged = await bootstrap.forgeL1Fragment({
                  name: String(tc.arguments.name ?? ''),
                  description: String(tc.arguments.description ?? ''),
                  sourceCode: String(tc.arguments.sourceCode ?? ''),
                  inputSchema: { type: 'object' },
                  outputSchema: { type: 'object' },
                  sampleInputs: [{ input: sampleInput }],
                  taskId: session.id,
                });
                emit({ type: 'capability_created', capability: forged.contract });
                resultObj = {
                  ok: true,
                  name: forged.contract.name,
                  sampleOutput: forged.evidence[0]?.expectedOutputPreview,
                  message: `工具 "${forged.contract.name}" 已通过安全审计与沙箱测试并热挂载，下一轮可直接调用。`,
                };
                summary = `自举并挂载新工具：${forged.contract.name}`;
              } else {
                throw new Error(`工具工坊管理器未启用，无法执行 ${tc.name}`);
              }
            } else if (remoteToolExecutor) {
              const execRes = await remoteToolExecutor(tc.name, tc.arguments);
              resultObj = execRes.output;
              summary = execRes.summary ?? `远程执行 ${tc.name}`;
            } else {
              const execRes = await lease.invoke(tc.name, tc.arguments, {
                taskId: session.id,
                nodeId: session.executionNodeId,
                toolCallId: tc.id,
                workspaceDir: session.workspaceDir,
                runtimeId: kernel.runtimeId,
                signal,
              });
              resultObj = execRes.output;
              summary = execRes.summary ?? summary;
            }

            trace.status = 'done';
            trace.summary = summary;
            trace.output = resultObj;
            trace.durationMs = Math.round(performance.now() - started);
            emit({ type: 'tool_result', tool: trace });

            kernel.events.append({
              taskId: session.id,
              nodeId: session.executionNodeId,
              kind: 'turn.tool.result',
              payload: {
                toolName: tc.name,
                status: 'done',
                durationMs: trace.durationMs,
                summary,
              },
            });

            // For render_ui, keep full HTML in trace.output for the UI card, but send only a compact ack to the LLM
            const llmResultObj =
              tc.name === 'render_ui' &&
              resultObj &&
              typeof resultObj === 'object' &&
              'uiArtifact' in resultObj
                ? {
                    ok: true,
                    rendered: true,
                    title: (resultObj as { uiArtifact: { title: string; html: string } }).uiArtifact.title,
                    htmlBytes: Buffer.byteLength(
                      (resultObj as { uiArtifact: { title: string; html: string } }).uiArtifact.html,
                      'utf8',
                    ),
                  }
                : resultObj;
            llmMessages.push({
              role: 'tool',
              toolCallId: tc.id,
              toolName: tc.name,
              content: capToolOutputForModel(JSON.stringify(llmResultObj)),
            });
          } catch (toolErr) {
            const errMsg = toolErr instanceof Error ? toolErr.message : String(toolErr);
            trace.status = 'error';
            trace.error = errMsg;
            trace.summary = `失败：${errMsg.slice(0, 80)}`;
            trace.durationMs = Math.round(performance.now() - started);
            emit({ type: 'tool_result', tool: trace });

            llmMessages.push({
              role: 'tool',
              toolCallId: tc.id,
              toolName: tc.name,
              content: JSON.stringify({ error: errMsg }),
            });
          }
        }
      } finally {
        await lease.release();
      }
    }

    const combinedText = textSegments.join('\n\n').trim();
    const finalContent = hitMaxSteps
      ? `${combinedText ? `${combinedText}\n\n` : ''}> ⚠️ 已达到单轮最大工具调用步数上限（${MAX_AGENT_STEPS} 步），如需继续执行请回复「继续」。`
      : combinedText || '已完成上述操作。';

    const assistantMsg: StoredMessage = {
      id: newId('msg'),
      sessionId: session.id,
      role: 'assistant',
      content: finalContent,
      reasoning: combinedReasoning || undefined,
      toolCalls: allToolTraces,
      checkpointId,
      usage: totalUsage.totalTokens > 0 ? totalUsage : undefined,
      createdAt: new Date().toISOString(),
    };
    store.saveMessage(assistantMsg);
    session.status = 'idle';
    session.updatedAt = new Date().toISOString();
    store.saveSession(session);

    kernel.events.append({
      taskId: session.id,
      nodeId: session.executionNodeId,
      kind: 'task.completed',
      payload: {
        messageId: assistantMsg.id,
        toolCalls: allToolTraces.length,
        usage: totalUsage,
        hitMaxSteps,
      },
    });

    emit({ type: 'done', message: assistantMsg });
    return assistantMsg;
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err);
    // Preserve partial progress when the user clicks Stop so refreshing never wipes completed tool calls
    if (signal.aborted && (textSegments.length > 0 || allToolTraces.length > 0)) {
      const partialMsg: StoredMessage = {
        id: newId('msg'),
        sessionId: session.id,
        role: 'assistant',
        content: `${textSegments.join('\n\n').trim()}${textSegments.length > 0 ? '\n\n' : ''}_（已由用户手动停止生成）_`,
        reasoning: combinedReasoning || undefined,
        toolCalls: allToolTraces,
        checkpointId,
        usage: totalUsage.totalTokens > 0 ? totalUsage : undefined,
        createdAt: new Date().toISOString(),
      };
      store.saveMessage(partialMsg);
      emit({ type: 'done', message: partialMsg });
    }
    session.status = signal.aborted ? 'idle' : 'error';
    session.updatedAt = new Date().toISOString();
    store.saveSession(session);
    kernel.events.append({
      taskId: session.id,
      nodeId: session.executionNodeId,
      kind: signal.aborted ? 'task.paused' : 'task.failed',
      payload: { reason: errMsg, toolCalls: allToolTraces.length },
    });
    emit({ type: 'error', error: errMsg });
    throw err;
  }
}
