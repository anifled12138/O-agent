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
import type { Microkernel } from '@harness/kernel';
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

const MAX_AGENT_STEPS = 16;

function buildSystemPrompt(session: ChatSession, notes: ExperienceNote[]): string {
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
2. 简单问题直接回答；涉及 3 步以上的复杂任务，先调用 update_plan 列出清晰步骤并随进度更新状态。
3. 当任务需要反复进行复杂数据清洗、格式解析或计算，且现有工具不够用时，你可以调用 create_tool 现场编写一个纯 JS 函数工具（通过沙箱测试后会自动热挂载，下一轮就能直接调用它）。
4. 回答使用简洁清晰的中文和 Markdown 格式。${summaryBlock}${notesBlock}`;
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

function buildCreateToolContract(): CapabilityContract {
  const now = new Date().toISOString();
  return {
    id: 'session.create_tool',
    name: 'create_tool',
    version: '2.0.0',
    tier: 'BUILTIN',
    digest: computeDigest({ id: 'session.create_tool' }),
    runtimeScope: 'portable',
    effectClass: 'idempotent',
    description:
      '现场编写、在隔离沙箱中测试并热挂载一个可复用的纯 JavaScript 工具（形式为 (input) => ({ ... })，禁止使用 fs/net/env/Date/Math.random）。挂载成功后下一轮即可直接调用。',
    tags: ['bootstrap', 'tool'],
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: '工具英文标识符（如 parse_csv_metrics）' },
        description: { type: 'string', description: '简洁说明该工具的功能' },
        sourceCode: { type: 'string', description: '纯函数源码，如 (input) => ({ sum: input.a + input.b })' },
        sampleInput: { type: 'object', description: '用于验证该工具的示例 JSON 输入对象' },
      },
      required: ['name', 'description', 'sourceCode', 'sampleInput'],
    },
    outputSchema: { type: 'object' },
    permissions: {
      fsReadPaths: [],
      fsWritePaths: [],
      netHttpsHosts: [],
      secretNames: [],
      trustedCommands: [],
      maxMemoryMb: 64,
      timeoutMs: 5000,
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
          const buf = await fs.readFile(path.resolve(workspaceDir, att.relPath));
          dataUrl = `data:${att.mimeType};base64,${buf.toString('base64')}`;
        } catch {
          // ignore unreadable image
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
  remoteToolExecutor?: (
    toolName: string,
    args: Record<string, unknown>,
  ) => Promise<{ output: unknown; summary?: string }>;
  approvalBroker: ApprovalBroker;
  interactionBroker?: InteractionBroker;
  interactionEnabled?: boolean;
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
    remoteToolExecutor,
    approvalBroker,
    interactionBroker,
    interactionEnabled,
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

  // 4. Build hydrated LLM conversation messages
  const { activeMessages: messagesToSend } = estimateSessionContextTokens(session, allMessagesNow);
  const notes = store.listNotes();
  const supportsVision = Boolean(modelClient.config.supportsVision);
  const llmMessages: ChatMessage[] = [
    { role: 'system', content: buildSystemPrompt(session, notes) },
  ];
  for (const m of messagesToSend) {
    llmMessages.push(await hydrateMessageForModel(m, session.workspaceDir, supportsVision));
  }

  const allToolTraces: ToolCallTrace[] = [];
  let finalText = '';
  let combinedReasoning = '';
  const totalUsage: ModelUsage = {
    promptTokens: 0,
    completionTokens: 0,
    cachedPromptTokens: 0,
    totalTokens: 0,
  };

  const updatePlanContract = buildUpdatePlanContract();
  const createToolContract = buildCreateToolContract();
  const askUserContract = buildAskUserContract();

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
          createToolContract,
          ...(interactionBroker && interactionEnabled !== false ? [askUserContract] : []),
        ];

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
        if (stepText) {
          finalText = finalText && response.toolCalls.length === 0 ? `${finalText}\n\n${stepText}` : stepText;
        }

        if (response.toolCalls.length === 0) {
          break;
        }

        llmMessages.push({
          role: 'assistant',
          content: response.content,
          toolCalls: response.toolCalls,
        });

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

          // Interactive Permission Gate
          const check = evaluateToolApproval(session.permissionProfile, tc.name, tc.arguments);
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
            } else if (tc.name === 'create_tool') {
              const sampleInput =
                (tc.arguments.sampleInput as Record<string, unknown>) &&
                typeof tc.arguments.sampleInput === 'object'
                  ? (tc.arguments.sampleInput as Record<string, unknown>)
                  : {};
              if (toolManager) {
                const created = await toolManager.createTool({
                  name: String(tc.arguments.name ?? ''),
                  description: String(tc.arguments.description ?? ''),
                  sourceCode: String(tc.arguments.sourceCode ?? ''),
                  sampleInput,
                  workspaceDir: session.workspaceDir,
                  taskId: session.id,
                });
                emit({ type: 'capability_created', capability: created.contract });
                resultObj = {
                  ok: true,
                  name: created.contract.name,
                  version: created.contract.version,
                  sampleOutput: created.sampleOutput,
                  message: `工具 "${created.contract.name}" 已通过安全审计与沙箱测试并永久保存、热挂载，下一轮可直接调用。`,
                };
                summary = `自举并挂载新工具：${created.contract.name}`;
              } else {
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

            const serialized = JSON.stringify(resultObj);
            llmMessages.push({
              role: 'tool',
              toolCallId: tc.id,
              toolName: tc.name,
              content: serialized.length > 16000 ? `${serialized.slice(0, 16000)}...(truncated)` : serialized,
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

    const assistantMsg: StoredMessage = {
      id: newId('msg'),
      sessionId: session.id,
      role: 'assistant',
      content: finalText.trim() || '已完成上述操作。',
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

    emit({ type: 'done', message: assistantMsg });
    return assistantMsg;
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err);
    session.status = signal.aborted ? 'idle' : 'error';
    session.updatedAt = new Date().toISOString();
    store.saveSession(session);
    emit({ type: 'error', error: errMsg });
    throw err;
  }
}
