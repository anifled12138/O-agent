import {
  computeDigest,
  newId,
  type CapabilityContract,
  type ChatMessage,
  type ModelUsage,
} from '@harness/protocol';
import type { Microkernel } from '@harness/kernel';
import type { ModelClient } from '@harness/provider';
import type { BootstrapEngine } from '@harness/bootstrap';
import { captureWorkspaceSnapshot } from '@harness/dag';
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
  | { type: 'reasoning_delta'; delta: string }
  | { type: 'text_delta'; delta: string }
  | { type: 'plan_update'; steps: PlanStep[] }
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

  return `你是一个高效、务实、可直接操作工作区和终端的智能助手（O-Agent）。
当前工作区目录：${session.workspaceDir}

工作原则：
1. 尽量直接用工具验证事实和完成任务，不要凭空猜测文件内容或命令结果。
2. 简单问题直接回答；涉及 3 步以上的复杂任务，先调用 update_plan 列出清晰步骤并随进度更新状态。
3. 当任务需要反复进行复杂数据清洗、格式解析或计算，且现有工具不够用时，你可以调用 create_tool 现场编写一个纯 JS 函数工具（通过沙箱测试后会自动热挂载，下一轮就能直接调用它）。
4. 回答使用简洁清晰的中文和 Markdown 格式。${notesBlock}`;
}

function buildUpdatePlanContract(): CapabilityContract {
  const now = new Date().toISOString();
  return {
    id: 'session.update_plan',
    name: 'update_plan',
    version: '2.0.0',
    tier: 'BUILTIN',
    digest: computeDigest({ id: 'session.update_plan' }),
    runtimeScope: 'portable',
    effectClass: 'read_only',
    description: '创建或更新当前复杂任务的执行步骤清单（向用户展示清晰进度）。',
    tags: ['plan'],
    inputSchema: {
      type: 'object',
      properties: {
        steps: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              id: { type: 'string' },
              title: { type: 'string' },
              status: { type: 'string', enum: ['pending', 'in_progress', 'done', 'failed'] },
            },
            required: ['title', 'status'],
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

/**
 * Real Streaming ReAct Agent Loop powered by Microkernel + BootstrapEngine + Workspace Checkpoints.
 * Zero fake data, zero mocked scripts: executes real LLM calls, real tools, and real self-bootstrapping.
 */
export async function runRealAgentTurn(params: {
  session: ChatSession;
  userContent: string;
  modelClient: ModelClient;
  kernel: Microkernel;
  bootstrap: BootstrapEngine;
  store: HarnessStore;
  signal: AbortSignal;
  emit: (event: StreamEvent) => void;
}): Promise<StoredMessage> {
  const { session, userContent, modelClient, kernel, bootstrap, store, signal, emit } = params;
  const now = new Date().toISOString();

  // 1. Save user message & auto-title new sessions
  const priorMessages = store.listMessages(session.id);
  const userMsg: StoredMessage = {
    id: newId('msg'),
    sessionId: session.id,
    role: 'user',
    content: userContent,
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

  // 2. Capture real pre-turn workspace checkpoint for surgical rewind
  const snap = await captureWorkspaceSnapshot(session.workspaceDir);
  const checkpointId = newId('ckpt');
  store.saveCheckpoint({
    id: checkpointId,
    sessionId: session.id,
    workspaceTreeHash: snap.workspaceTreeHash,
    snapshot: snap.workspaceSnapshot,
    createdAt: new Date().toISOString(),
  });
  emit({ type: 'checkpoint', checkpointId });

  // 3. Build conversation messages for the LLM
  const notes = store.listNotes();
  const llmMessages: ChatMessage[] = [
    { role: 'system', content: buildSystemPrompt(session, notes) },
  ];
  for (const m of priorMessages.slice(-20)) {
    llmMessages.push({ role: m.role, content: m.content });
  }
  llmMessages.push({ role: 'user', content: userContent });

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

  try {
    for (let step = 0; step < MAX_AGENT_STEPS; step++) {
      if (signal.aborted) {
        throw new Error('已停止生成');
      }

      // Pin fresh capability epoch each step so newly bootstrapped tools become immediately callable!
      const lease = kernel.acquireLease();
      try {
        const kernelTools = lease
          .listContracts()
          .filter((c) => !['fs_write', 'cap_search', 'cap_forge_l1'].includes(c.name));
        const exposedTools: CapabilityContract[] = [
          ...kernelTools,
          updatePlanContract,
          createToolContract,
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

        // Done when no tool calls requested
        if (response.toolCalls.length === 0) {
          break;
        }

        // Append assistant tool-call intent message
        llmMessages.push({
          role: 'assistant',
          content: response.content,
          toolCalls: response.toolCalls,
        });

        // Execute each requested tool call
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

          try {
            let resultObj: unknown;
            let summary = `完成 ${tc.name}`;

            if (tc.name === 'update_plan') {
              const rawSteps = Array.isArray(tc.arguments.steps) ? tc.arguments.steps : [];
              const nextSteps: PlanStep[] = rawSteps.map((item, idx) => {
                const s = item as Record<string, unknown>;
                return {
                  id: String(s.id ?? `step_${idx + 1}`),
                  title: String(s.title ?? `步骤 ${idx + 1}`),
                  status: (['pending', 'in_progress', 'done', 'failed'].includes(String(s.status))
                    ? String(s.status)
                    : 'pending') as PlanStep['status'],
                };
              });
              session.planSteps = nextSteps;
              session.updatedAt = new Date().toISOString();
              store.saveSession(session);
              emit({ type: 'plan_update', steps: nextSteps });
              resultObj = { ok: true, stepCount: nextSteps.length };
              summary = `更新任务计划（${nextSteps.length} 步）`;
            } else if (tc.name === 'create_tool') {
              const forged = await bootstrap.forgeL1Fragment({
                name: String(tc.arguments.name ?? ''),
                description: String(tc.arguments.description ?? ''),
                sourceCode: String(tc.arguments.sourceCode ?? ''),
                inputSchema: { type: 'object' },
                outputSchema: { type: 'object' },
                sampleInputs: [
                  {
                    input:
                      (tc.arguments.sampleInput as Record<string, unknown>) &&
                      typeof tc.arguments.sampleInput === 'object'
                        ? (tc.arguments.sampleInput as Record<string, unknown>)
                        : {},
                  },
                ],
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
