import { AsyncLocalStorage } from 'node:async_hooks';
import {
  computeDigest,
  newId,
  type CapabilityContract,
  type ChatMessage,
  type EffectClass,
  type RuntimeFailureClass,
  type ModelUsage,
  type KnowledgeUse,
  type RunArtifactRecord,
  type RunBudget,
  type RunRecord,
  type RunStatus,
  type SteeringMessage,
  type TaskState,
  type ToolCallRequest,
  type ToolInvocationRecord,
  type TurnRecord,
  type VerificationReport,
} from '@harness/protocol';
import { formatCommandLogStatus, type Microkernel } from '@harness/kernel';
import type { ModelClient } from '@harness/provider';
import { requestBudget } from './request-budget.js';
import { BudgetTracker, RunStateMachine } from './state-machine.js';
import {
  defaultContextCompactor, needsLocalCompaction, resolveCompressAt, estimateTextTokens, estimateChatMessagesTokens,
  createInitialTaskState,
  hydrateTurnsToMessages,
  spillToolOutputIfNeeded, toolInlineChars,
} from './context-manager.js';
import {
  classifyToolFailure,
  getFailureGuidance,
  runVerificationGate,
  type VerificationSpec,
} from './failure-verifier.js';
import { createProgressAdvisor, StepMonitor, type StepGuidance } from './step-monitor.js';
import { HookTimeoutError, RuntimeHookRegistry } from './hooks.js';
import type { SteeringQueue } from './steering.js';
import type {
  AgentRuntimeStrategy, CompactionOptions, CompactionResult, ContextCompactorService, RuntimePersistencePort,
  RuntimeStrategyRegistryPort,
} from './ports.js';

export type RuntimeEvent =
  | { type: 'run_status'; runId: string; status: RunStatus; reason?: string }
  | ({ type: 'run_guidance'; runId: string; stepIndex: number } & StepGuidance)
  | { type: 'steering_injected'; runId: string; messages: SteeringMessage[] }
  | { type: 'context_compacted'; runId: string; beforeTokens: number; afterTokens: number; summary: string }
  | { type: 'reasoning_delta'; delta: string }
  | { type: 'text_delta'; delta: string }
  | { type: 'tool_output_delta'; toolCallId: string; toolName: string; stream: 'stdout' | 'stderr'; chunk: string }
  | { type: 'tool_start'; invocation: ToolInvocationRecord }
  | { type: 'tool_result'; invocation: ToolInvocationRecord; output?: unknown }
  | { type: 'artifact_created'; artifact: RunArtifactRecord }
  | { type: 'verification_completed'; report: VerificationReport }
  | { type: 'run_finished'; run: RunRecord; finalText: string; verification?: VerificationReport };

const STREAM_BYTES = 32 * 1024;
const CHUNK_BYTES = 4 * 1024;

function toolOutputStream(tc: ToolCallRequest, emit: RunAgentParams['emit']) {
  if (!emit) return undefined;
  let remaining = STREAM_BYTES;
  let buffer: Buffer | undefined;
  return (stream: 'stdout' | 'stderr', text: string) => {
    for (let offset = 0; remaining > 0 && offset < text.length;) {
      // Buffer.write stops at a UTF-8 boundary. Copy out only the bytes retained for SSE.
      buffer ??= Buffer.allocUnsafe(CHUNK_BYTES);
      const written = buffer.write(text.slice(offset, offset + CHUNK_BYTES), 0, Math.min(remaining, CHUNK_BYTES));
      if (!written) {
        remaining = 0;
        break;
      }
      remaining -= written;
      const chunk = buffer.toString('utf8', 0, written);
      emit({ type: 'tool_output_delta', toolCallId: tc.id, toolName: tc.name, stream, chunk });
      offset += chunk.length;
    }
  };
}

export interface RuntimeToolExecResult {
  output: unknown;
  summary?: string;
  mutatedPath?: string;
  effectClass?: EffectClass;
  llmOverrideOutput?: unknown;
  artifactOutput?: string;
}

export interface RunAgentParams {
  runId?: string;
  /** Host-selected strategy, preserved when delegating to the standard loop. */
  runtimeStrategyId?: string;
  parentRunId?: string | null;
  branchId?: string;
  resolveStepId?: () => string;
  sessionId: string;
  workspaceDir: string;
  userPrompt: string;
  userMessage?: ChatMessage;
  userMessageId?: string;
  systemPrompt: string;
  knowledge?: KnowledgeUse[];
  priorMessages?: ChatMessage[];
  initialTaskState?: TaskState;
  resolveSessionCompressAt?: () => number | null | undefined;
  onContextReady?: (compact: (options: CompactionOptions) => Promise<CompactionResult>) => void;
  modelClient: ModelClient;
  kernel: Microkernel;
  /** Only interactive hosts opt out of default step, request and elapsed-time limits. */
  interactive?: boolean;
  budget?: Partial<RunBudget>;
  persistence?: RuntimePersistencePort;
  inboxIds?: string[];
  /** Synchronous host write inside the same transaction as admission. */
  persistInboxMessage?: () => void;
  onInboxAccepted?: () => void;
  steeringQueue?: SteeringQueue;
  hooks?: RuntimeHookRegistry;
  verifiers?: VerificationSpec[];
  additionalChecks?: () => VerificationSpec[];
  // A transient observation is included in the next request only, never in durable turns.
  observeTools?: (tools: ReadonlySet<string>) => Promise<ChatMessage | undefined>;
  maxVerificationAttempts?: number;
  extraTools?: CapabilityContract[];
  excludeKernelTools?: ReadonlySet<string>;
  parallelReadOnlyTools?: ReadonlySet<string>;
  canRunToolWithoutApproval?: (toolCall: ToolCallRequest) => boolean;
  approvalGate?: (
    toolCall: ToolCallRequest,
    ctx: { runId: string; sessionId: string; stepIndex: number },
  ) => Promise<{ allowed: boolean; reason?: string }>;
  toolExecutor?: (
    toolCall: ToolCallRequest,
    ctx: {
      runId: string;
      sessionId: string;
      workspaceDir: string;
      stepIndex: number;
      signal?: AbortSignal;
      contract?: CapabilityContract;
      invokeKernel: (name: string, args: Record<string, unknown>) => Promise<RuntimeToolExecResult>;
    },
  ) => Promise<RuntimeToolExecResult>;
  isWorkspaceLocal?: boolean;
  allowOutsideWorkspace?: boolean | (() => boolean);
  signal?: AbortSignal;
  emit?: (event: RuntimeEvent) => void;
}

export interface RunAgentResult {
  run: RunRecord;
  finalText: string;
  reasoning?: string;
  usage: ModelUsage;
  invocations: ToolInvocationRecord[];
  artifacts: RunArtifactRecord[];
  verification?: VerificationReport;
}

export const linearRuntimeStrategy: AgentRuntimeStrategy = {
  descriptor: {
    id: 'react-linear',
    name: '单线 ReAct 引擎',
    description: '按顺序执行 ReAct 步骤，保持模型请求的上下文前缀稳定，支持流式回复。',
    capabilities: { streaming: true },
  },
  run: runAgentRuntime,
};

const knowledgeByMessage = new WeakMap<ChatMessage, KnowledgeUse[]>();

/** Keep provenance out of model payloads; discarded messages do not count as injections. */
export function withKnowledge(message: ChatMessage, knowledge: KnowledgeUse[]): ChatMessage {
  knowledgeByMessage.set(message, structuredClone(knowledge));
  return message;
}

class ReconciliationRequired extends Error {}

const CORE_DEFAULT_TOOLS = [
  'read_file', 'write_file', 'edit_file', 'glob_files', 'grep_search', 'run_command',
  'manage_process', 'web_fetch', 'ask_user', 'recall_memory', 'tool_search',
];
const coreOrder = new Map(CORE_DEFAULT_TOOLS.map((name, index) => [name, index]));

export function isCoreTool(contract: CapabilityContract): boolean {
  return contract.exposure === 'core' || coreOrder.has(contract.name);
}

// Bind discovery to the calling lease, including branch overlays and host exclusions.
// Neither the model nor another concurrent run can supply this context.
const discovery = new AsyncLocalStorage<{
  tools: readonly CapabilityContract[];
  activated: ReadonlySet<string>;
}>();

export function currentToolDiscovery() {
  return discovery.getStore();
}

function selectTools(available: ReadonlyMap<string, CapabilityContract>, extras: CapabilityContract[], activated: ReadonlySet<string>) {
  const core = [...available.values()].filter(isCoreTool);
  const rank = (name: string) => coreOrder.get(name) ?? coreOrder.size;
  core.sort((a, b) => rank(a.name) - rank(b.name) || a.name.localeCompare(b.name));
  const exposed = new Map([...core, ...extras].map(tool => [tool.name, tool]));
  for (const name of activated) {
    const tool = available.get(name);
    if (tool && !exposed.has(name)) exposed.set(name, tool);
  }
  return [...exposed.values()];
}

const COMMAND_TOOLS = new Set(['run_command','run_async_command','run_preset']);
const MUTATING_TOOL_NAMES = new Set(['write_file', 'edit_file', 'fs_write', 'run_command']);

function inferMutatedPath(toolName: string, args: Record<string, unknown>): string | undefined {
  if (toolName === 'write_file' || toolName === 'edit_file' || toolName === 'fs_write') {
    const p = String(args.path ?? '').trim();
    return p || undefined;
  }
  return undefined;
}

/**
 * Standalone, Durable Agent Runtime Loop.
 * Decoupled from HTTP/UI: enforces state transitions, multi-dimensional budgets,
 * lossless cross-turn tool history, in-turn compaction, artifact spilling,
 * real-time steering, lifecycle hooks, failure loop detection, and post-execution verification.
 */
export async function runAgentRuntime(params: RunAgentParams): Promise<RunAgentResult> {
  const runId = params.runId ?? newId('run');
  const runtimeStrategyId = params.runtimeStrategyId ?? linearRuntimeStrategy.descriptor.id;
  // External workers use complete() as a local dispatcher that checks its own mounted
  // entry point. There is no model to request activation in this strategy.
  const externalWorker = params.kernel.getService<RuntimeStrategyRegistryPort>('runtime.registry')
    ?.get(runtimeStrategyId)?.descriptor.capabilities.externalWorker;
  const branchId = params.branchId ?? 'main';
  const getActiveStepId = () => params.resolveStepId?.() || `turn_${runId}`;
  const now = new Date().toISOString();
  const sm = new RunStateMachine('created');
  const budgetTracker = new BudgetTracker(params.budget, undefined, params.interactive);
  const policy = params.modelClient.config;
  if (policy.taskTokens) {
    budgetTracker.budget.maxTotalTokens = Math.min(budgetTracker.budget.maxTotalTokens ?? Infinity, policy.taskTokens);
  }
  const monitor = new StepMonitor();
  const batchHooks = params.hooks ?? new RuntimeHookRegistry();
  if (!params.hooks) batchHooks.register(createProgressAdvisor());
  const taskState = createInitialTaskState(params.userPrompt, params.initialTaskState);
  let activatedTools = new Set(taskState.activatedTools);
  const invocations: ToolInvocationRecord[] = [];
  const artifacts: RunArtifactRecord[] = [];
  const mutatedPaths: string[] = [];
  const executedCommands: string[] = [];
  const expectedDigests = new Map<string, string>();
  const commandFailures = new Map<string, string>();
  let hasMutations = false;
  let lastVerification: VerificationReport | undefined;

  const runRecord: RunRecord = {
    id: runId,
    sessionId: params.sessionId,
    parentRunId: params.parentRunId ?? null,
    status: sm.current,
    budget: budgetTracker.budget,
    usage: budgetTracker.usage,
    ownerRuntimeId: params.kernel.runtimeId,
    ownerPid: process.pid,
    workspaceDir: params.workspaceDir,
    userPrompt: params.userPrompt,
    taskState,
    createdAt: now,
    updatedAt: now,
  };

  const transitionTo = (next: RunStatus, reason?: string) => {
    const from = sm.current;
    sm.transition(next, reason);
    runRecord.status = sm.current;
    runRecord.stopReason = sm.isTerminal ? reason : undefined;
    runRecord.updatedAt = new Date().toISOString();
    params.persistence?.saveRun(runRecord);
    params.kernel.events.append({
      taskId: params.sessionId, kind: 'run.status_changed',
      payload: { runId, branchId, stepIndex, from, to: next },
    });
    params.emit?.({ type: 'run_status', runId, status: sm.current, reason });
  };

  // Acquire exclusive run lease when persistence is enabled
  if (params.persistence) {
    const leaseAcquired = params.persistence.acquireRunLease({
      runId,
      sessionId: params.sessionId,
      ownerRuntimeId: params.kernel.runtimeId,
      ownerPid: process.pid,
      acquiredAt: now,
      heartbeatAt: now,
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    });
    if (!leaseAcquired) {
      throw new Error(`无法获取会话 ${params.sessionId} 的执行租约（已有活跃运行实例）`);
    }
  }

  const leaseTimer = params.persistence
    ? setInterval(() => {
        try {
          params.persistence?.heartbeatRunLease(
            runId,
            params.kernel.runtimeId,
            new Date(Date.now() + 60_000).toISOString(),
          );
        } catch {
          // Best-effort heartbeat
        }
      }, 15_000)
    : null;
  leaseTimer?.unref?.();

  const textSegments: string[] = [];
  let combinedReasoning = '';
  let stepIndex = 0;
  let verificationAttempt = 0;
  let failedVerifications = 0;
  let effortPrompt = params.userPrompt;
  let pluginContinuations = 0;
  const decide = async (stage: 'beforeStep' | 'beforeRunComplete', report?: VerificationReport, answer?: string) => {
    const decision = await params.hooks?.decide(stage, {
      runId, branchId, sessionId: params.sessionId, workspaceDir: params.workspaceDir, stepIndex,
      stepId: getActiveStepId(), usage: Object.freeze({ ...budgetTracker.usage }),
      verification: report && structuredClone(report), answer,
    });
    if (decision) params.kernel.events.append({
      taskId: params.sessionId, kind: 'run.hook_decision',
      payload: { runId, branchId, stepIndex, stage, hookId: decision.hookId, action: decision.action },
    });
    return decision;
  };
  const maxVerificationAttempts = Math.max(1, params.maxVerificationAttempts ?? 2);
  const contextWindow = params.modelClient.config.contextWindow || 128_000;
  // Very small windows still need room for instructions, tool definitions and a response.
  const maxInlineChars = Math.min(contextWindow, toolInlineChars(contextWindow));

  try {
    // A new goal in the same session does not inherit the previous task's other state.
    if (!params.initialTaskState && params.persistence && params.kernel.listActiveCapabilities(params.branchId)
      .some(tool => tool.name === 'tool_search')) {
      const lastTurn = params.persistence.listTurnsBySession(params.sessionId, 1).at(-1);
      if (lastTurn && (lastTurn.branchId ?? 'main') === branchId) {
        const prior = params.persistence.getRun(lastTurn.runId)?.taskState?.activatedTools;
        if (prior) {
          for (const name of prior) activatedTools.add(name);
          taskState.activatedTools = [...activatedTools];
        }
      }
    }
    params.kernel.events.append({
      taskId: params.sessionId, kind: 'task.created',
      payload: { runId, branchId, runtimeStrategyId, model: params.modelClient.config.model, budget: budgetTracker.budget },
    });
    const generation = {
      runtimeStrategyId, model: params.modelClient.config.model, provider: params.modelClient.config.id,
      systemPromptDigest: computeDigest(params.systemPrompt), budget: { ...budgetTracker.budget },
      knowledge: structuredClone(params.knowledge ?? []),
      plugins: params.kernel.listPluginStates().filter(p => p.state === 'mounted').map(p => p.id).sort(),
      capabilitiesDigest: computeDigest([...params.kernel.listActiveCapabilities(params.branchId), ...(params.extraTools ?? [])]
        .filter(c => !params.excludeKernelTools?.has(c.name)).map(c => [c.id, c.version, c.digest]).sort()),
    };
    runRecord.generation = { ...generation, id: computeDigest(generation) };
    transitionTo('running');
    await params.hooks?.emit('onRunStart', {
      runId,
      sessionId: params.sessionId,
      workspaceDir: params.workspaceDir,
      stepIndex: 0,
      stepId: getActiveStepId(),
      branchId,
      userPrompt: params.userPrompt,
    });

    // Build initial conversation history (preferring lossless TurnRecord history when available)
    let baseHistory: ChatMessage[] = [];
    if (params.priorMessages) {
      baseHistory = [...params.priorMessages];
    } else if (params.persistence) {
      const priorTurns = params.persistence.listTurnsBySession(params.sessionId, 200);
      baseHistory = hydrateTurnsToMessages(priorTurns);
    }

    const userTurn: TurnRecord = {
      id: params.userMessageId ?? newId('turn'),
      runId,
      sessionId: params.sessionId,
      stepIndex: 0,
      stepId: getActiveStepId(),
      branchId,
      role: 'user',
      content: params.userPrompt,
      createdAt: new Date().toISOString(),
    };
    if (params.inboxIds?.length) {
      if (!params.steeringQueue || !params.persistence) throw new Error('Missing inbox persistence');
      params.steeringQueue.accept(params.sessionId, params.inboxIds, () => {
        params.persistInboxMessage?.();
        params.persistence!.appendTurn(userTurn);
      });
      params.onInboxAccepted?.();
    } else params.persistence?.appendTurn(userTurn);

    const completedTools = new Set<string>();
    let llmMessages: ChatMessage[] = [
      withKnowledge({ role: 'system', content: params.systemPrompt }, params.knowledge ?? []),
      ...baseHistory,
      params.userMessage ?? { role: 'user', content: params.userPrompt },
    ];

    const compactContext = async (options?: CompactionOptions): Promise<CompactionResult> => {
      const service = params.kernel.getService<ContextCompactorService>('context.compactor') ?? defaultContextCompactor;
      const percent = resolveCompressAt(params.resolveSessionCompressAt?.(), policy.compressAt);
      const compactRes = await service.compact({
        ...options,
        messages: llmMessages,
        modelClient: params.modelClient,
        contextWindow,
        compressAt: percent,
        force: !!options,
        localOnly: options?.localOnly || needsLocalCompaction(policy, budgetTracker.budget.maxTotalTokens),
        // A tool-triggered compaction must keep the outstanding assistant tool-call batch.
        keepRecentCount: Math.max(1, options?.keepRecentCount ?? (contextWindow <= 8192 ? 2 : 6)),
        beforeCompaction: (estimatedTokens) => params.hooks?.emit('beforeCompaction', {
          runId, sessionId: params.sessionId, workspaceDir: params.workspaceDir,
          stepIndex, branchId, estimatedTokens, contextWindow,
        }),
        taskState,
        signal: params.signal,
      });
      if (compactRes.compacted) {
        llmMessages = compactRes.messages;
        params.emit?.({
          type: 'context_compacted',
          runId,
          beforeTokens: compactRes.beforeTokens,
          afterTokens: compactRes.afterTokens,
          summary: compactRes.summary ?? '',
        });
        params.kernel.events.append({
          taskId: params.sessionId,
          kind: 'context.compacted',
          payload: {
            runId,
            beforeTokens: compactRes.beforeTokens,
            afterTokens: compactRes.afterTokens,
          },
        });
      }
      return compactRes;
    };
    params.onContextReady?.(compactContext);

    while (!sm.isTerminal) {
      if (params.signal?.aborted) {
        transitionTo('cancelled', '用户主动取消运行');
        break;
      }

      const budgetCheck = budgetTracker.checkBeforeStep();
      if (budgetCheck.exhausted) {
        runRecord.budgetExhaustionReason = budgetCheck.reason;
        transitionTo('budget_exhausted', budgetCheck.message);
        break;
      }
      // 1. Drain any real-time Steering instructions injected mid-run
      const steered = params.steeringQueue?.drainSteering(params.sessionId, s => {
        params.persistence?.appendTurn({
          id: newId('turn'), runId, sessionId: params.sessionId, stepIndex,
          stepId: getActiveStepId(), branchId, role: s.source === 'async' ? 'guidance' : 'steering', content: s.content,
          createdAt: s.consumedAt ?? new Date().toISOString(),
        });
      }) ?? [];
      if (steered.length > 0) {
        monitor.resetSequence();
        for (const s of steered) {
          if (s.source !== 'async') {
            effortPrompt = s.content;
            taskState.constraints.push(s.content.slice(0, 240));
          }
          llmMessages.push({
            role: 'user',
            content: s.source === 'async' ? s.content : `[用户在执行期间补充的新约束/引导]\n${s.content}`,
          });
        }
        taskState.updatedAt = new Date().toISOString();
        params.emit?.({ type: 'steering_injected', runId, messages: steered });
        params.kernel.events.append({
          taskId: params.sessionId,
          kind: 'run.steered',
          payload: { runId, count: steered.length },
        });
      }

      stepIndex++;
      const gate = await decide('beforeStep');
      if (params.signal?.aborted) {
        transitionTo('cancelled', '用户已停止运行');
        break;
      }
      if (gate) {
        transitionTo('failed', gate.reason);
        break;
      }

      await compactContext();

      const currentStepId = getActiveStepId();
      const lease = params.kernel.acquireLease({
        branchId: params.branchId,
      });
      try {
        params.kernel.events.append({
          taskId: params.sessionId, kind: 'run.step_started',
          payload: { runId, branchId, stepIndex, stepId: currentStepId, epoch: lease.epoch },
        });
        const kernelTools = lease
          .listContracts()
          .filter((c) => !params.excludeKernelTools?.has(c.name));
        const extras = params.extraTools ?? [];
        const available = new Map(kernelTools.map(tool => [tool.name, tool]));
        const deferred = !externalWorker && available.has('tool_search');
        const exposedTools = policy.limits?.tools === false ? []
          : deferred ? selectTools(available, extras, activatedTools) : [...kernelTools, ...extras];
        const activate = (names: unknown[]) => {
          const next = new Set(activatedTools);
          for (const name of names) {
            const tool = typeof name === 'string' && available.get(name);
            if (tool && !isCoreTool(tool)) next.add(tool.name);
          }
          if (next.size === activatedTools.size) return;
          const updatedAt = new Date().toISOString();
          const change = { activatedTools: [...next], updatedAt };
          // Do not publish a new schema to the next step if the durable write failed.
          if (params.persistence) {
            params.persistence.saveRun({ ...runRecord, taskState: { ...taskState, ...change }, updatedAt });
            const saved = params.persistence.getRun(runId)?.taskState?.activatedTools;
            if (JSON.stringify(saved) !== JSON.stringify(change.activatedTools))
              throw new Error('工具激活状态写入校验失败');
          }
          activatedTools = next;
          Object.assign(taskState, change);
          runRecord.updatedAt = updatedAt;
        };

        await params.hooks?.emit('beforeContextBuild', {
          runId,
          sessionId: params.sessionId,
          workspaceDir: params.workspaceDir,
          stepIndex,
          stepId: currentStepId,
          branchId,
          messages: llmMessages,
          tools: exposedTools,
        });
        if (params.hooks) {
          llmMessages = await params.hooks.runRebuildContext({
            runId,
            sessionId: params.sessionId,
            workspaceDir: params.workspaceDir,
            stepIndex,
            stepId: currentStepId,
            branchId,
            messages: llmMessages,
            tools: exposedTools,
          });
        }
        await params.hooks?.emit('beforeModelRequest', {
          runId,
          sessionId: params.sessionId,
          workspaceDir: params.workspaceDir,
          stepIndex,
          stepId: currentStepId,
          branchId,
          messages: llmMessages,
          tools: exposedTools,
        });

        const observation = completedTools.size ? await params.observeTools?.(completedTools) : undefined;
        completedTools.clear();
        const requestMessages = observation ? [...llmMessages, observation] : llmMessages;
        const inputEstimate = estimateChatMessagesTokens(requestMessages) + estimateTextTokens(JSON.stringify(
          exposedTools.map(t => ({ name: t.name, description: t.description, parameters: t.inputSchema }))
        ));
        const allowance = requestBudget(policy, budgetTracker.usage, inputEstimate,
          budgetTracker.budget.maxTotalTokens, { prompt: effortPrompt, retry: failedVerifications > 0 });
        if (allowance.reason) {
          runRecord.budgetExhaustionReason = allowance.reason;
          transitionTo('budget_exhausted', allowance.message);
          break;
        }
        const knowledge = llmMessages.flatMap(m => knowledgeByMessage.get(m) ?? []);
        let stepText = '';
        let stepReasoning = '';
        const response = params.modelClient.streamComplete
          ? await params.modelClient.streamComplete(
              { messages: requestMessages, tools: exposedTools, maxTokens: allowance.maxTokens, effort: allowance.decision?.effort, signal: params.signal },
              {
                onTextDelta: (delta) => {
                  stepText += delta;
                  params.emit?.({ type: 'text_delta', delta });
                },
                onReasoningDelta: (delta) => {
                  stepReasoning += delta;
                  params.emit?.({ type: 'reasoning_delta', delta });
                },
              },
            )
          : await params.modelClient.complete({
              messages: requestMessages,
              tools: exposedTools,
              maxTokens: allowance.maxTokens, effort: allowance.decision?.effort,
              signal: params.signal,
            });

        if (!params.modelClient.streamComplete) {
          if (response.reasoning) {
            stepReasoning = response.reasoning;
            params.emit?.({ type: 'reasoning_delta', delta: response.reasoning });
          }
          if (response.content) {
            stepText = response.content;
            params.emit?.({ type: 'text_delta', delta: response.content });
          }
        }

        if (budgetTracker.budget.maxTotalTokens && !response.usage.totalTokens) {
          const completion = estimateTextTokens(response.content + (response.reasoning ?? '') + JSON.stringify(response.toolCalls));
          response.usage = { promptTokens: inputEstimate, completionTokens: completion,
            totalTokens: inputEstimate + completion, cachedPromptTokens: 0 };
        }
        budgetTracker.recordModelRequest(response.usage);
        budgetTracker.usage.reasoningDecision = allowance.decision;
        params.kernel.events.append({
          taskId: params.sessionId, kind: 'turn.model.response',
          payload: { runId, branchId, stepIndex, stepId: currentStepId,
            finishReason: response.finishReason, toolCount: response.toolCalls.length, usage: response.usage,
            reasoningDecision: allowance.decision },
        });
        await params.hooks?.emit('afterModelResponse', {
          runId,
          sessionId: params.sessionId,
          workspaceDir: params.workspaceDir,
          stepIndex, stepId: currentStepId, branchId,
          content: response.content,
          toolCalls: response.toolCalls,
          finishReason: response.finishReason,
        });

        if (stepReasoning) {
          combinedReasoning = combinedReasoning
            ? `${combinedReasoning}\n\n${stepReasoning}`
            : stepReasoning;
        }
        if (stepText.trim()) {
          textSegments.push(stepText.trim());
        }

        const assistantTurn: TurnRecord = {
          id: newId('turn'),
          runId,
          sessionId: params.sessionId,
          stepIndex,
          stepId: currentStepId,
          branchId,
          role: 'assistant',
          content: response.content,
          reasoning: response.reasoning,
          toolCalls: response.toolCalls.length > 0 ? response.toolCalls : undefined,
          usage: response.usage,
          finishReason: response.finishReason,
          createdAt: new Date().toISOString(),
        };
        params.persistence?.appendTurn(assistantTurn);

        if (budgetTracker.budget.maxTotalTokens && budgetTracker.usage.totalTokens > budgetTracker.budget.maxTotalTokens) {
          runRecord.budgetExhaustionReason = 'max_total_tokens';
          transitionTo('budget_exhausted', '已超出任务 Token 预算，停止后续操作');
          break;
        }
        // A truncated tool batch is unsafe to execute, even if some calls parsed.
        if (response.finishReason === 'length') {
          runRecord.budgetExhaustionReason = 'model_output_limit';
          transitionTo(
            'budget_exhausted',
            '模型输出达到单次响应长度上限（finishReason=length），结果不完整',
          );
          break;
        }

        // 5. Model proposed finishing -> enter Independent Verification Gate
        if (response.toolCalls.length === 0) {
          transitionTo('verifying', '执行独立验证检查');
          params.kernel.events.append({
            taskId: params.sessionId,
            kind: 'task.verifying',
            payload: { runId, branchId, stepIndex, attempt: verificationAttempt + 1, pathCount: mutatedPaths.length },
          });
          await params.hooks?.emit('beforeVerification', {
            runId,
            sessionId: params.sessionId,
            workspaceDir: params.workspaceDir,
            stepIndex, stepId: currentStepId, branchId,
            mutatedPaths,
            executedCommands,
          });

          verificationAttempt += 1;
          const report = await runVerificationGate({
            runId,
            sessionId: params.sessionId,
            attempt: verificationAttempt,
            workspaceDir: params.workspaceDir,
            mutatedPaths,
            hasMutations,
            specs: params.verifiers,
            additionalChecks: params.additionalChecks?.(),
            commandFailures: [...commandFailures.values()],
            expectedDigests,
            signal: params.signal,
          });
          lastVerification = report;
          params.persistence?.saveVerification(report);
          params.emit?.({ type: 'verification_completed', report });
          params.kernel.events.append({
            taskId: params.sessionId,
            kind: 'verification.completed',
            payload: { runId, branchId, stepIndex, status: report.status, attempt: report.attempt },
          });

          await params.hooks?.emit('afterVerification', {
            runId, sessionId: params.sessionId, workspaceDir: params.workspaceDir,
            stepIndex, stepId: currentStepId, branchId, verification: structuredClone(report),
          });
          if (report.status === 'passed' || report.status === 'skipped' || report.status === 'unverifiable') {
            const decision = await decide('beforeRunComplete', report, response.content);
            if (params.signal?.aborted) {
              transitionTo('cancelled', '用户已停止运行');
              break;
            }
            if (decision?.action === 'reject') {
              transitionTo('failed', decision.reason);
              break;
            }
            const steeringPending = params.steeringQueue?.listPending(params.sessionId).some(m => m.mode === 'steer');
            if (steeringPending || decision?.action === 'continue') {
              // Fresh user input takes precedence over plugin continuations.
              if (!steeringPending && ++pluginContinuations > 2) {
                transitionTo('failed', '插件连续要求补充执行，已达两次续跑上限');
                break;
              }
              llmMessages.push({ role: 'assistant', content: response.content, reasoning: response.reasoning });
              if (!steeringPending && decision) {
                const content = '[运行时验收反馈] ' + decision.reason;
                llmMessages.push({ role: 'user', content });
                params.persistence?.appendTurn({
                  id: newId('turn'), sessionId: params.sessionId, runId, stepIndex,
                  stepId: currentStepId, branchId, role: 'guidance', content, createdAt: new Date().toISOString(),
                });
                params.emit?.({ type: 'run_guidance', runId, stepIndex, reason: 'plugin', message: decision.reason });
              }
              monitor.resetSequence();
              transitionTo('running');
              continue;
            }
            transitionTo('completed');
            break;
          }

          // Verification FAILED! Feed concrete failure evidence back into the loop if attempts & budget remain
          const failedDetails = report.checks
            .filter((c) => !c.passed)
            .map((c) => `- ${c.name}: ${c.summary}${c.details ? `\n  ${c.details.slice(0, 800)}` : ''}`)
            .join('\n');
          taskState.failedApproaches.push(`验证未通过(第${verificationAttempt}次): ${report.summary}`);
          monitor.resetSequence();
          budgetTracker.recordStep({ allToolsFailed: true, madeProgress: false });

          const limit = budgetTracker.checkBeforeStep();
          if (limit.exhausted) {
            runRecord.budgetExhaustionReason = limit.reason;
            transitionTo('budget_exhausted', limit.message);
            break;
          }
          if (++failedVerifications < maxVerificationAttempts) {
            transitionTo('running', '验证未通过，回灌失败证据继续修复');
            const feedback = `独立验证未通过，不能结束交付：\n${failedDetails}\n\n请根据上述失败证据定位原因并修复，然后再次验证。`;
            llmMessages.push({ role: 'assistant', content: response.content, reasoning: response.reasoning });
            llmMessages.push({ role: 'user', content: `[独立验证反馈]\n${feedback}` });
            params.persistence?.appendTurn({
              id: newId('turn'),
              runId,
              sessionId: params.sessionId,
              stepIndex, stepId: currentStepId, branchId,
              role: 'verification',
              content: feedback,
              createdAt: new Date().toISOString(),
            });
            continue;
          }

          transitionTo('failed', report.summary);
          break;
        }

        // 5. Execute tool calls
        llmMessages.push({
          role: 'assistant',
          content: response.content,
          reasoning: response.reasoning,
          toolCalls: response.toolCalls,
        });

        let stepSuccessCount = 0;
        let stepFailureCount = 0;
        const recordToolEvent = (inv: ToolInvocationRecord) => {
          params.kernel.events.append({
            taskId: params.sessionId,
            kind: inv.status === 'running' ? 'turn.tool.called' : 'turn.tool.result',
            payload: {
              runId, branchId, stepIndex, stepId: inv.stepId, invocationId: inv.id,
              toolCallId: inv.toolCallId, toolName: inv.toolName, status: inv.status,
              durationMs: inv.durationMs, failureClass: inv.failureClass,
            },
          });
        };
        const fingerprints = new Map<ToolCallRequest, string>();

        const executeSingleTool = async (tc: ToolCallRequest) => {
          // Exposure only controls the model schema. Direct calls still pass all normal gates.
          if (deferred && !exposedTools.some(tool => tool.name === tc.name)) activate([tc.name]);
          const startedMs = performance.now();
          const startedIso = new Date().toISOString();
          const toolStepId = getActiveStepId();
          const cap = lease.getCapability(tc.name)?.contract ?? params.extraTools?.find(tool => tool.name === tc.name);
          // An undeclared effect must never be treated as safe to repeat.
          const effectClass: EffectClass = cap?.effectClass ?? 'irreversible';

          // Run beforeToolCall lifecycle hooks
          let effectiveArgs = tc.arguments;
          if (params.hooks) {
            const hookDecision = await params.hooks.runBeforeToolCall({
              runId,
              sessionId: params.sessionId,
              workspaceDir: params.workspaceDir,
              stepIndex,
              stepId: toolStepId,
              branchId,
              toolCall: tc,
            });
            if (!hookDecision.allowed) {
              const inv: ToolInvocationRecord = {
                id: newId('inv'),
                runId,
                sessionId: params.sessionId,
                turnId: assistantTurn.id,
                toolCallId: tc.id,
                toolName: tc.name,
                argsDigest: computeDigest(effectiveArgs),
                argsJson: JSON.stringify(effectiveArgs).slice(0, 4000),
                effectClass,
                status: 'denied',
                failureClass: 'permission_denied',
                summary: `已被运行时钩子拦截：${tc.name}`,
                error: hookDecision.reason,
                durationMs: Math.round(performance.now() - startedMs),
                startedAt: startedIso,
                finishedAt: new Date().toISOString(),
              };
              invocations.push(inv);
              inv.stepId = toolStepId;
              inv.branchId = branchId;
              params.persistence?.saveToolInvocation(inv);
              recordToolEvent(inv);
              params.emit?.({ type: 'tool_result', invocation: inv });
              stepFailureCount++;
              return {
                tc,
                stepId: toolStepId,
                content: JSON.stringify({
                  error: hookDecision.reason ?? 'Blocked by runtime hook',
                  failureClass: 'permission_denied',
                  guidance: getFailureGuidance('permission_denied'),
                }),
              };
            }
            effectiveArgs = hookDecision.args;
          }

          // Check malformed streamed JSON args early
          if (typeof effectiveArgs._parseError === 'string') {
            const errMsg = `工具参数 JSON 解析失败：${effectiveArgs._parseError}`;
            const inv: ToolInvocationRecord = {
              id: newId('inv'),
              runId,
              sessionId: params.sessionId,
              turnId: assistantTurn.id,
              toolCallId: tc.id,
              toolName: tc.name,
              argsDigest: computeDigest(effectiveArgs),
              argsJson: JSON.stringify(effectiveArgs).slice(0, 4000),
              effectClass,
              status: 'error',
              failureClass: 'invalid_args',
              summary: `参数解析失败：${tc.name}`,
              error: errMsg,
              durationMs: Math.round(performance.now() - startedMs),
              startedAt: startedIso,
              finishedAt: new Date().toISOString(),
            };
            invocations.push(inv);
            inv.stepId = toolStepId;
            inv.branchId = branchId;
            params.persistence?.saveToolInvocation(inv);
            recordToolEvent(inv);
            params.emit?.({ type: 'tool_result', invocation: inv });
            stepFailureCount++;
            return {
              tc,
              stepId: toolStepId,
              content: JSON.stringify({
                error: errMsg,
                failureClass: 'invalid_args',
                guidance: getFailureGuidance('invalid_args'),
              }),
            };
          }

          if (params.persistence?.confirmedEffect?.(params.sessionId, tc.name, computeDigest(effectiveArgs))) {
            throw new Error('已人工核实该操作生效，禁止重复执行：' + tc.name);
          }

          // Interactive / Policy Approval Gate
          if (params.approvalGate) {
            const approval = await (async () => {
              transitionTo('waiting_approval', `等待确认执行 ${tc.name}`);
              try {
                return await params.approvalGate!(
                  { ...tc, arguments: effectiveArgs },
                  { runId, sessionId: params.sessionId, stepIndex },
                );
              } finally {
                if (!sm.isTerminal && sm.current === 'waiting_approval') {
                  transitionTo('running');
                }
              }
            })();
            if (!approval.allowed) {
              const reason = approval.reason ?? '用户拒绝了该操作';
              const inv: ToolInvocationRecord = {
                id: newId('inv'),
                runId,
                sessionId: params.sessionId,
                turnId: assistantTurn.id,
                toolCallId: tc.id,
                toolName: tc.name,
                argsDigest: computeDigest(effectiveArgs),
                argsJson: JSON.stringify(effectiveArgs).slice(0, 4000),
                effectClass,
                status: 'denied',
                failureClass: 'permission_denied',
                summary: `已拒绝执行 ${tc.name}`,
                error: reason,
                durationMs: Math.round(performance.now() - startedMs),
                startedAt: startedIso,
                finishedAt: new Date().toISOString(),
              };
              invocations.push(inv);
              inv.stepId = toolStepId;
              inv.branchId = branchId;
              params.persistence?.saveToolInvocation(inv);
              recordToolEvent(inv);
              params.emit?.({ type: 'tool_result', invocation: inv });
              stepFailureCount++;
              return {
                tc,
                stepId: toolStepId,
                content: JSON.stringify({
                  error: reason,
                  failureClass: 'permission_denied',
                  guidance: getFailureGuidance('permission_denied'),
                }),
              };
            }
          }

          // Write-ahead persistence of invocation intent BEFORE execution
          const invocation: ToolInvocationRecord = {
            id: newId('inv'),
            runId,
            sessionId: params.sessionId,
            turnId: assistantTurn.id,
            stepId: toolStepId,
            branchId,
            toolCallId: tc.id,
            toolName: tc.name,
            argsDigest: computeDigest(effectiveArgs),
            argsJson: JSON.stringify(effectiveArgs).slice(0, 4000),
            effectClass,
            status: 'running',
            evidence: {
              epoch: lease.epoch, knowledge, outcome: 'unknown',
              modelTokensShare: Math.round((response.usage?.totalTokens ?? 0) / response.toolCalls.length),
              capability: cap && { id: cap.id, version: cap.version, digest: cap.digest },
            },
            startedAt: startedIso,
          };
          invocations.push(invocation);
          params.persistence?.saveToolInvocation(invocation);
          recordToolEvent(invocation);
          params.emit?.({ type: 'tool_start', invocation });

          const access: { onAccess?: (kind: 'read' | 'write', path: string) => void } = {};
          const commandKey = JSON.stringify([tc.name, effectiveArgs.command ?? effectiveArgs.name, effectiveArgs.cwd]);
          const onOutput = toolOutputStream(tc, params.emit);
          const invokeKernel = async (
            name: string,
            args: Record<string, unknown>,
          ): Promise<RuntimeToolExecResult> => {
            const allowOutsideWorkspace =
              typeof params.allowOutsideWorkspace === 'function'
                ? params.allowOutsideWorkspace()
                : params.allowOutsideWorkspace;
            const invoke = () => lease.invoke(name, args, {
              onAccess: access.onAccess,
              onOutput,
              maxInlineChars,
              allowOutsideWorkspace,
              runId,
              taskId: params.sessionId,
              sessionId: params.sessionId,
              nodeId: params.kernel.runtimeId,
              toolCallId: tc.id,
              workspaceDir: params.workspaceDir,
              runtimeId: params.kernel.runtimeId,
              signal: params.signal,
            });
            const res = name === 'tool_search'
              ? await discovery.run({ tools: kernelTools, activated: activatedTools }, invoke)
              : await invoke();
            return { output: res.output, summary: res.summary, llmOverrideOutput: res.llmOverrideOutput, artifactOutput: res.artifactOutput };
          };

          let failedCommandOutput: string | undefined;
          let failedCommandResult: unknown;
          let dispatched = false;
          const baseExec = () => {
            dispatched = true;
            return params.toolExecutor
              ? params.toolExecutor(
                  { ...tc, arguments: effectiveArgs },
                  {
                    runId,
                    sessionId: params.sessionId,
                    workspaceDir: params.workspaceDir,
                    stepIndex,
                    signal: params.signal,
                    contract: cap,
                    invokeKernel,
                  },
                )
              : invokeKernel(tc.name, effectiveArgs);
          };

          try {
            const execRes = params.hooks
              ? await params.hooks.runAroundToolExecution(
                  {
                    invocationId: invocation.id,
                    access,
                    recordChanges: changes => monitor.recordChanges(changes),
                    runId,
                    sessionId: params.sessionId,
                    workspaceDir: params.workspaceDir,
                    stepIndex,
                    stepId: toolStepId,
                    branchId,
                    toolCall: { ...tc, arguments: effectiveArgs },
                    lease,
                    isWorkspaceLocal: params.isWorkspaceLocal !== false,
                    signal: params.signal,
                  },
                  baseExec,
                )
              : await baseExec();

            if (deferred && tc.name === 'tool_search') {
              const names = (execRes.output as { activated?: unknown } | null)?.activated;
              if (Array.isArray(names)) activate(names);
            }
            const rawForModel = JSON.stringify(
              execRes.llmOverrideOutput !== undefined ? execRes.llmOverrideOutput : execRes.output,
            );
            const spilled = await spillToolOutputIfNeeded({
              rawOutput: rawForModel,
              artifactOutput: execRes.artifactOutput,
              maxInlineChars,
              runId,
              sessionId: params.sessionId,
              toolCallId: tc.id,
              toolName: tc.name,
              workspaceDir: params.isWorkspaceLocal !== false ? params.workspaceDir : undefined,
            });

            if (spilled.artifact) {
              artifacts.push(spilled.artifact);
              params.persistence?.saveArtifact(spilled.artifact);
              params.emit?.({ type: 'artifact_created', artifact: spilled.artifact });
              invocation.resultArtifactPath = spilled.artifact.relPath;
              invocation.evidence!.producedArtifactId = spilled.artifact.id;
            }

            if (tc.name === 'run_command' && execRes.artifactOutput) {
              const output = execRes.output as { stdout?: string; stderr?: string; captureError?: string };
              const finalize = (s: string) => formatCommandLogStatus(s, !!spilled.artifact, !!output.captureError);
              spilled.inlineContent = finalize(spilled.inlineContent);
              if (typeof output.stdout === 'string' && typeof output.stderr === 'string') {
                execRes.output = { ...output, stdout: finalize(output.stdout), stderr: finalize(output.stderr) };
              }
            }
            let acceptedInBackground = false;
            if (COMMAND_TOOLS.has(tc.name)) {
              const result = execRes.output as { exitCode?: number; backgrounded?: boolean; status?: string; timedOut?: boolean;
                taskId?: string; stderr?: string; stdout?: string; output?: string; captureError?: string } | null;
              acceptedInBackground = tc.name !== 'run_command' && result?.backgrounded === true &&
                !!result.taskId && result.status !== 'failed';
              if (!acceptedInBackground && (result?.exitCode !== 0 || result?.status === 'failed')) {
                if (typeof result?.exitCode === 'number') invocation.evidence!.outcome = 'confirmed_failure';
                failedCommandOutput = spilled.inlineContent;
                failedCommandResult = execRes.output;
                // Artifact names vary per attempt. Compare captured output, including hidden middle sections.
                fingerprints.set(tc, computeDigest([tc.name, effectiveArgs, 'error', execRes.artifactOutput ?? rawForModel]));
                const detail = [result?.stdout, result?.output, result?.stderr, result?.captureError].filter(Boolean).join('\n').slice(-4000);
                if (result?.timedOut) throw new Error(execRes.summary ?? 'Command timed out');
                throw new Error(`Command failed (exitCode=${result?.exitCode ?? 'unknown'}): ${detail}`);
              }
              if (!acceptedInBackground) commandFailures.delete(commandKey);
            }
            if (tc.name === 'read_file' && typeof effectiveArgs.path === 'string') {
              const digest = (execRes.output as { digest?: string } | null)?.digest;
              const rel = effectiveArgs.path.replaceAll('\\', '/').replace(/^\.\//, '');
              if (digest && rel.startsWith('.o-artifacts/')) {
                invocation.evidence!.consumedArtifactId = artifacts.find(a => a.relPath === rel && a.digest === digest)?.id
                  ?? params.persistence?.findArtifactId?.(params.sessionId, rel, digest);
              }
            }
            const mutatedPath = execRes.mutatedPath ?? inferMutatedPath(tc.name, effectiveArgs);
            if (mutatedPath) {
              hasMutations = true;
              const digest = (execRes.output as { digest?: unknown } | null)?.digest;
              if (typeof digest === 'string') expectedDigests.set(mutatedPath, digest);
              else expectedDigests.delete(mutatedPath);
              if (!mutatedPaths.includes(mutatedPath)) mutatedPaths.push(mutatedPath);
              if (!taskState.artifacts.includes(mutatedPath)) taskState.artifacts.push(mutatedPath);
            } else if (MUTATING_TOOL_NAMES.has(tc.name) || effectClass !== 'read_only') {
              hasMutations = true;
            }
            if (tc.name === 'run_command' && typeof effectiveArgs.command === 'string') {
              executedCommands.push(effectiveArgs.command);
            }

            if (cap?.tier === 'L2_CAPSULE') invocation.evidence!.outputDigest = computeDigest(execRes.output);
            invocation.evidence!.outcome = acceptedInBackground ? 'accepted' : 'confirmed_success';
            invocation.status = 'done';
            invocation.summary = execRes.summary ?? `完成 ${tc.name}`;
            invocation.durationMs = Math.round(performance.now() - startedMs);
            invocation.finishedAt = new Date().toISOString();
            params.persistence?.saveToolInvocation(invocation);
            stepSuccessCount++;
            recordToolEvent(invocation);
            params.emit?.({ type: 'tool_result', invocation, output: execRes.output });

            fingerprints.set(tc, computeDigest([tc.name, effectiveArgs, 'done', execRes.artifactOutput ?? execRes.output]));

            await params.hooks?.emit('afterToolCall', {
              runId,
              sessionId: params.sessionId,
              workspaceDir: params.workspaceDir,
              stepIndex, stepId: toolStepId, branchId,
              toolCall: { ...tc, arguments: effectiveArgs },
              ok: true,
              output: execRes.output,
              durationMs: invocation.durationMs,
            });

            completedTools.add(tc.name);
            return { tc, stepId: toolStepId, content: spilled.inlineContent };
          } catch (err) {
            // Post-execution observer failures must not reclassify an already committed side effect.
            if (invocation.status === 'done') throw err;
            const errMsg = err instanceof Error ? err.message : String(err);
            if (COMMAND_TOOLS.has(tc.name)) commandFailures.set(commandKey, errMsg);
            const failureClass: RuntimeFailureClass = classifyToolFailure(errMsg, tc.name);
            if (!fingerprints.has(tc)) fingerprints.set(tc, computeDigest([tc.name, effectiveArgs, 'error', errMsg]));

            if (!dispatched) invocation.evidence!.outcome = 'not_started';
            invocation.status = 'error';
            invocation.failureClass = failureClass;
            invocation.error = errMsg;
            invocation.summary = `失败 [${failureClass}]：${errMsg.slice(0, 80)}`;
            invocation.durationMs = Math.round(performance.now() - startedMs);
            invocation.finishedAt = new Date().toISOString();
            params.persistence?.saveToolInvocation(invocation);
            recordToolEvent(invocation);
            params.emit?.({ type: 'tool_result', invocation, output: failedCommandResult });

            if (effectClass === 'irreversible' && invocation.evidence!.outcome === 'unknown') {
              throw new ReconciliationRequired('工具 ' + tc.name + ' 的外部操作结果未知，请核实后再继续。');
            }
            if (err instanceof HookTimeoutError) throw err;
            taskState.failedApproaches.push(`${tc.name}(${failureClass}): ${errMsg.slice(0, 120)}`);
            stepFailureCount++;

            await params.hooks?.emit('afterToolCall', {
              runId,
              sessionId: params.sessionId,
              workspaceDir: params.workspaceDir,
              stepIndex, stepId: toolStepId, branchId,
              toolCall: { ...tc, arguments: effectiveArgs },
              ok: false,
              error: errMsg,
              failureClass,
              durationMs: invocation.durationMs,
            });

            return {
              tc,
              stepId: toolStepId,
              content: failedCommandOutput
                ? JSON.stringify({ error: errMsg.split(': ', 1)[0], failureClass, guidance: getFailureGuidance(failureClass) })
                    + '\n' + failedCommandOutput
                : JSON.stringify({ error: errMsg, failureClass, guidance: getFailureGuidance(failureClass) }),
            };
          }
        };

        const canParallel =
          response.toolCalls.length > 1 &&
          params.parallelReadOnlyTools &&
          response.toolCalls.every(
            (tc) =>
              tc.name !== 'tool_search' && params.parallelReadOnlyTools!.has(tc.name) &&
              (lease.getCapability(tc.name)?.contract ?? params.extraTools?.find(t => t.name === tc.name))?.effectClass === 'read_only' &&
              (params.canRunToolWithoutApproval ? params.canRunToolWithoutApproval(tc) : true),
          );

        const toolResults = canParallel
          ? await Promise.allSettled(response.toolCalls.map((tc) => executeSingleTool(tc))).then(results =>
              results.map(result => {
                if (result.status === 'rejected') throw result.reason;
                return result.value;
              }))
          : await (async () => {
              const out: Array<{ tc: ToolCallRequest; stepId?: string; content: string }> = [];
              for (const tc of response.toolCalls) {
                out.push(await executeSingleTool(tc));
              }
              return out;
            })();

        for (const item of toolResults) {
          llmMessages.push({
            role: 'tool',
            toolCallId: item.tc.id,
            toolName: item.tc.name,
            content: item.content,
          });
          params.persistence?.appendTurn({
            id: newId('turn'),
            runId,
            sessionId: params.sessionId,
            stepIndex,
            stepId: item.stepId ?? currentStepId,
            branchId,
            role: 'tool',
            toolCallId: item.tc.id,
            toolName: item.tc.name,
            content: item.content,
            createdAt: new Date().toISOString(),
          });
        }

        const allToolsFailed = stepFailureCount > 0 && stepSuccessCount === 0;
        const identicalBatches = monitor.observe(
          toolResults.map(({ tc, content }) => fingerprints.get(tc) ?? computeDigest([tc.name, tc.arguments, content])),
          Boolean(canParallel),
        );
        budgetTracker.recordStep({ allToolsFailed, madeProgress: monitor.madeProgress });
        const limit = budgetTracker.checkBeforeStep();
        const repeatedFailure = allToolsFailed && identicalBatches >= 3;
        const stopReason = limit.reason ?? (repeatedFailure ? 'max_no_progress' : undefined);
        const cycle = monitor.cycle && Object.freeze({ ...monitor.cycle });
        const usage = Object.freeze({ ...budgetTracker.usage });
        params.kernel.events.append({
          taskId: params.sessionId,
          kind: 'run.step_reviewed',
          payload: { runId, branchId, stepId: currentStepId, stepIndex, identicalBatches, cycle, allToolsFailed, stopReason },
        });
        const advice: StepGuidance[] = [];
        const failures = invocations.filter(i => i.turnId === assistantTurn.id && (i.status === 'error' || i.status === 'denied'))
          .map(i => ({ id: i.toolCallId, kind: i.failureClass ?? 'execution_error' as const,
            effect: i.effectClass, chars: i.error?.length ?? 0 }));
        let shorten = false;
        await batchHooks.emit('afterToolBatch', {
          runId, sessionId: params.sessionId, workspaceDir: params.workspaceDir,
          stepIndex, stepId: currentStepId, branchId, usage, identicalBatches, cycle, allToolsFailed, stopReason,
          recovery: { budget: Object.freeze({ ...budgetTracker.budget }), failures,
            shortenFailedOutputs: () => { shorten = true; } },
          advise: (message, reason = 'plugin') => {
            if (message.trim() && advice.length < 4) advice.push({ reason, message: message.trim().slice(0, 500) });
          },
        });
        if (stopReason) {
          runRecord.budgetExhaustionReason = stopReason;
          transitionTo('budget_exhausted', limit.message ?? '连续三步工具输入与失败结果相同，已停止重试');
          break;
        }
        if (shorten && failures.length) {
          // Only shorten this batch's failed outputs. Keep call IDs and durable turns intact.
          for (const msg of llmMessages.slice(-toolResults.length)) {
            if (msg.role === 'tool' && msg.content.length > 900 && failures.some(f => f.id === msg.toolCallId)) {
              msg.content = msg.content.slice(0, 420) + '\n[已省略失败日志中段]\n' + msg.content.slice(-420);
            }
          }
        }
        for (const { reason, message } of advice) {
          const content = `[运行时提示]\n${message}`;
          llmMessages.push({ role: 'user', content });
          params.persistence?.appendTurn({
            id: newId('turn'), runId, sessionId: params.sessionId, stepIndex, stepId: currentStepId,
            branchId, role: 'guidance', content, createdAt: new Date().toISOString(),
          });
          params.kernel.events.append({
            taskId: params.sessionId, kind: 'run.guidance',
            payload: { runId, branchId, stepId: currentStepId, stepIndex, reason, identicalBatches },
          });
          params.emit?.({ type: 'run_guidance', runId, stepIndex, reason, message });
        }
      } finally {
        try {
          await lease.release();
        } finally {
          params.kernel.events.append({
            taskId: params.sessionId, kind: 'run.step_ended',
            payload: { runId, stepIndex, branchId, stepId: currentStepId, status: sm.current },
          });
        }
      }
    }
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err);
    if (err instanceof ReconciliationRequired) {
      transitionTo('needs_reconciliation', errMsg);
    } else if (!sm.isTerminal) {
      if (params.signal?.aborted) {
        transitionTo('cancelled', '用户主动停止生成');
      } else {
        transitionTo('failed', errMsg);
      }
    }
    if (!(err instanceof ReconciliationRequired)) throw err;
  } finally {
    try {
      runRecord.usage = { ...budgetTracker.usage };
      runRecord.completedAt = new Date().toISOString();
      runRecord.updatedAt = runRecord.completedAt;
      params.persistence?.saveRun(runRecord);

      // Emit honest semantic kernel event matching actual terminal status
      const eventKind =
        runRecord.status === 'completed'
          ? 'task.completed'
          : runRecord.status === 'budget_exhausted'
            ? 'task.budget_exhausted'
            : runRecord.status === 'cancelled'
              ? 'task.cancelled'
              : runRecord.status === 'needs_reconciliation'
                ? 'task.needs_reconciliation'
              : runRecord.status === 'interrupted'
                ? 'task.interrupted'
                : 'task.failed';

      params.kernel.events.append({
        taskId: params.sessionId,
        kind: eventKind,
        payload: {
          runId, branchId, stepIndex, runtimeStrategyId,
          status: runRecord.status,
          stopReason: runRecord.stopReason,
          budgetExhaustionReason: runRecord.budgetExhaustionReason,
          toolCalls: invocations.length,
          usage: runRecord.usage,
        },
      });

      await params.hooks?.emit('onRunEnd', {
        runId,
        sessionId: params.sessionId,
        workspaceDir: params.workspaceDir,
        stepIndex, branchId,
        status: runRecord.status,
        stopReason: runRecord.stopReason,
        verification: lastVerification,
      });
    } finally {
      if (leaseTimer) clearInterval(leaseTimer);
      params.persistence?.releaseRunLease(runId, params.kernel.runtimeId);
    }
  }

  const combinedText = textSegments.join('\n\n').trim();
  let finalText = combinedText;
  if (runRecord.status === 'budget_exhausted') {
    finalText = `${combinedText ? `${combinedText}\n\n` : ''}> ⚠️ 任务尚未完成（状态：\`budget_exhausted\`）：${
      runRecord.stopReason ?? '已达到运行预算上限'
    }。如需继续，请回复「继续」或调整预算。`;
  } else if (runRecord.status === 'needs_reconciliation') {
    finalText = '任务已暂停。' + runRecord.stopReason;
  } else if (runRecord.status === 'cancelled') {
    finalText = `${combinedText ? `${combinedText}\n\n` : ''}_（已由用户手动停止生成）_`;
  } else if (runRecord.status === 'failed') {
    finalText = `${combinedText ? `${combinedText}\n\n` : ''}> ❌ 任务未通过完成检查（状态：\`failed\`）：${
      runRecord.stopReason ?? '执行或验证失败'
    }`;
  } else if (!finalText) {
    finalText = '已完成上述操作。';
  }

  const usage: ModelUsage = {
    promptTokens: runRecord.usage.promptTokens,
    completionTokens: runRecord.usage.completionTokens,
    cachedPromptTokens: runRecord.usage.cachedPromptTokens,
    totalTokens: runRecord.usage.totalTokens,
  };

  params.emit?.({
    type: 'run_finished',
    run: runRecord,
    finalText,
    verification: lastVerification,
  });

  return {
    run: runRecord,
    finalText,
    reasoning: combinedReasoning || undefined,
    usage,
    invocations,
    artifacts,
    verification: lastVerification,
  };
}
