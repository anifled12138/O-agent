import { applySteering } from '../steering-intent.js';
import { AsyncLocalStorage } from 'node:async_hooks';
import { newId, sha256Hex, type CapabilityContract, type ChatMessage, type KnowledgeUse, type SteeringMessage, type TurnRecord } from '@harness/protocol';
import type { TurnLease } from '@harness/kernel';
import { recoveryBlock, hydrateTurnsToMessages, restoredAnchor, estimateChatMessagesTokens } from '../context-manager.js';
import { schemaTokens } from '../token-estimator.js';
export { schemaTokens } from '../token-estimator.js';
import { TokenCalibration, requestBudget } from '../request-budget.js';
import type { Conversation, RunAgentParams, RunContext, StepContext } from './types.js';

const knowledgeByMessage = new WeakMap<ChatMessage, KnowledgeUse[]>();

/** Keep provenance out of model payloads; discarded messages do not count as injections. */
export function withKnowledge(message: ChatMessage, knowledge: KnowledgeUse[]): ChatMessage {
  knowledgeByMessage.set(message, structuredClone(knowledge));
  return message;
}

const CORE_DEFAULT_TOOLS = [
  'read_file', 'write_file', 'edit_file', 'glob_files', 'grep_search', 'run_command',
  'manage_process', 'ask_user', 'tool_search',
];
const coreOrder = new Map(CORE_DEFAULT_TOOLS.map((name, index) => [name, index]));
function declaredCore(contract: CapabilityContract): boolean {
  return contract.exposure === 'core' || (contract.exposure === undefined && coreOrder.has(contract.name));
}

export function isCoreTool(contract: CapabilityContract): boolean {
  return discovery.getStore()?.coreNames.has(contract.name) ?? declaredCore(contract);
}

// Bind discovery to the calling lease, including branch overlays and host exclusions.
// Neither the model nor another concurrent run can supply this context.
const discovery = new AsyncLocalStorage<{
  tools: readonly CapabilityContract[];
  activated: ReadonlySet<string>;
  coreNames: ReadonlySet<string>;
}>();

export function currentToolDiscovery() {
  const scoped = discovery.getStore();
  return scoped && { tools: scoped.tools, activated: scoped.activated };
}

export function messageKnowledge(messages: ChatMessage[]) {
  return messages.flatMap(m => knowledgeByMessage.get(m) ?? []);
}

function byName(a: CapabilityContract, b: CapabilityContract) {
  return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
}

function coldStartTools(available: ReadonlyMap<string, CapabilityContract>) {
  const core = [...available.values()].filter(declaredCore);
  const rank = (name: string) => coreOrder.get(name) ?? coreOrder.size;
  core.sort((a, b) => rank(a.name) - rank(b.name) || byName(a, b));
  return core;
}

export function selectTools(
  available: ReadonlyMap<string, CapabilityContract>, extras: CapabilityContract[],
  activated: ReadonlySet<string>, selected = coldStartTools(available),
) {
  // Keep explicit host extras and discovered schemas after the stable core prefix.
  const exposed = new Map([...selected, ...[...extras].sort(byName)].map(tool => [tool.name, tool]));
  for (const name of activated) {
    const tool = available.get(name);
    if (tool && !exposed.has(name)) exposed.set(name, tool);
  }
  return [...exposed.values()];
}

export function restoreActivations({ params, branchId, taskState }: RunContext) {
  const activatedTools = new Set(taskState.activatedTools);
  // A new goal in the same session does not inherit the previous task's other state.
  if (!params.initialTaskState && params.persistence) {
    const lastTurn = params.persistence.listTurnsBySession(params.sessionId, 1).at(-1);
    if (lastTurn && (lastTurn.branchId ?? 'main') === branchId) {
      const prior = params.persistence.getRun(lastTurn.runId)?.taskState?.activatedTools;
      if (prior) {
        for (const name of prior) activatedTools.add(name);
        taskState.activatedTools = [...activatedTools];
      }
    }
  }
}

export function startConversation({ params, runRecord: { id: runId }, branchId, getActiveStepId }: RunContext): Conversation {
  // Build initial conversation history (preferring lossless TurnRecord history when available)
  let baseHistory: ChatMessage[] = [];
  if (params.priorMessages) {
    baseHistory = params.priorMessages;
  } else if (params.persistence) {
    const priorTurns = params.persistence.readContextWindow?.(params.sessionId, { branchId }).turns
      ?? params.persistence.listTurnsBySession(params.sessionId, -1);
    baseHistory = hydrateTurnsToMessages(priorTurns);
  }

  const userTurn: TurnRecord = {
    id: params.userMessageId ?? newId('turn'),
    runId,
    sessionId: params.sessionId,
    stepIndex: 0,
    stepId: getActiveStepId(),
    branchId,
    role: params.initialGuidance ? 'guidance' : 'user',
    content: params.initialGuidance ?? params.userPrompt, attachments: params.userMessage?.attachments,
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

  const current = params.userMessage ?? { role: 'user' as const, content: params.userPrompt };
  const recovery = params.initialTaskState?.resumeSummary ? recoveryBlock(params.initialTaskState) : '';
  return {
    completedTools: new Set(),
    effortPrompt: params.userPrompt,
    calibration: new TokenCalibration(),
    anchor: restoredAnchor(baseHistory),
    messages: [
      withKnowledge({ role: 'system', content: params.systemPrompt }, params.knowledge ?? []),
      ...baseHistory,
      current,
      ...(recovery && !current.content.includes(recovery) ? [{ role: 'user' as const, content: recovery }] : []),
    ],
  };
}

export function consumeSteering(params: RunAgentParams, runId: string, branchId: string, stepIndex: number,
  getStepId: () => string) {
  return params.steeringQueue?.drainSteering(params.sessionId, s => {
    params.persistence?.appendTurn({
      id: s.id, runId, sessionId: params.sessionId, stepIndex,
      stepId: getStepId(), branchId, role: s.source === 'async' ? 'guidance' : 'steering', content: s.content,
      createdAt: s.consumedAt ?? new Date().toISOString(),
    });
    if (s.source !== 'async') params.onSteeringConsumed?.(s);
  }) ?? [];
}

export function steeringContent(s: SteeringMessage) {
  return s.source === 'async' ? s.content : `[用户在执行期间补充的新约束/引导]\n${s.content}`;
}

export function publishSteering(params: RunAgentParams, runId: string, messages: SteeringMessage[]) {
  params.emit?.({ type: 'steering_injected', runId, messages });
  params.kernel.events.append({
    taskId: params.sessionId, kind: 'run.steered', payload: { runId, count: messages.length },
  });
}

export function injectSteering(ctx: RunContext, stepIndex: number, conversation: Conversation) {
  const { params, runRecord: { id: runId }, branchId, getActiveStepId, monitor, taskState } = ctx;
  const steered = consumeSteering(params, runId, branchId, stepIndex, getActiveStepId);
  if (steered.length > 0) {
    publishSteering(params, runId, steered);
    for (const s of steered) {
      if (!applySteering(params, runId, stepIndex, taskState, s, conversation.completedTools)) continue;
      monitor.resetSequence();
      if (s.source !== 'async') {
        params.conversationScope?.steer(conversation.effortPrompt);
        conversation.effortPrompt = s.content;
      }
      conversation.messages.push({
        role: 'user',
        content: steeringContent(s),
      });
    }
    taskState.updatedAt = new Date().toISOString();
  }
}

function visibleTools(tools: CapabilityContract[], plan: import('../turn-policy.js').TurnPolicy | undefined) {
  if (plan?.tools === 'none' && plan.authority === 'read' && plan.acceptance === 'answer') return [];
  return tools.filter(tool => {
    if (plan?.authority === 'read' && tool.effectClass !== 'read_only' && tool.id !== 'core.browser.control') return false;
    return plan?.tools !== 'external' || !tool.tags.some(tag => tag.startsWith('core:workspace-') || tag === 'core:terminal');
  });
}

export function prepareTools(ctx: RunContext, lease: TurnLease, externalWorker?: boolean) {
  const { params, runRecord, taskState } = ctx;
  const runId = runRecord.id;
  const policy = params.modelClient.config;
  let activatedTools = new Set(taskState.activatedTools);
  const kernelTools = lease
    .listContracts()
    .filter((c) => !params.excludeKernelTools?.has(c.name)).sort(byName);
  const extras = params.extraTools ?? [];
  const available = new Map(kernelTools.map(tool => [tool.name, tool]));
  // The external-<provider> local dispatcher explicitly selects core:worker-<provider>.
  // Its entry point is run-local and must not leak into later model turns.
  if (externalWorker && params.runtimeStrategyId?.startsWith('external-')) {
    const pluginId = params.runtimeStrategyId.replace(/^external-/, 'core:worker-');
    for (const tool of kernelTools) {
      if (tool.tags.includes(pluginId)) activatedTools.add(tool.name);
    }
  }
  const deferred = !externalWorker && available.has('tool_search');
  const core = coldStartTools(available);
  // Resolve after routing. Discovery must see the same subset as the model so it can
  // activate even normally-core tools that were deferred for this verified workflow.
  function currentCore() {
    const method = deferred && params.conversationScope?.method;
    if (!method) return core;
    return core.filter(t => t.name === 'tool_search' || t.name === 'ask_user' || method.tools.includes(t.name));
  }
  const coreNames = () => new Set(currentCore().map(t => t.name));
  function exposedTools() {
    if (policy.limits?.tools === false) return [];
    const scope = params.conversationScope;
    const selected = new Set(activatedTools);
    if (deferred) for (const name of scope?.method?.tools ?? []) selected.add(name);
    if (scope?.skill || scope?.explicitSkills) {
      for (const tool of kernelTools) if (tool.tags.includes('skill')) selected.add(tool.name);
    }
    return visibleTools(selectTools(available, extras, selected, currentCore()), scope?.plan);
  }
  const activate = (names: unknown[]) => {
    const next = new Set(activatedTools);
    const exposed = coreNames();
    for (const name of names) {
      const tool = typeof name === 'string' && available.get(name);
      if (tool && !exposed.has(tool.name)) next.add(tool.name);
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
  const discover = <T>(invoke: () => T) =>
    discovery.run({ tools: visibleTools(kernelTools, params.conversationScope?.plan), activated: activatedTools, coreNames: coreNames() }, invoke);
  return { get exposedTools() { return exposedTools(); }, deferred, activate, discover };
}

export type ToolSelection = ReturnType<typeof prepareTools>;

export async function assemblePrompt(
  ctx: StepContext, conversation: Conversation, tools: CapabilityContract[], retry: boolean,
) {
  const { params, runRecord: { id: runId }, branchId, stepIndex, currentStepId } = ctx;
  const { completedTools } = conversation;
  const plan = params.conversationScope?.plan;
  tools = visibleTools(tools, plan);
  const hookContext = () => ({
    runId, branchId, stepIndex, stepId: currentStepId, sessionId: params.sessionId,
    workspaceDir: params.workspaceDir, messages: conversation.messages, tools,
  });
  // L2 recalls and transient observations live in the message tail. Never render them into L1.
  await params.hooks?.emit('beforeContextBuild', hookContext());
  if (params.hooks) conversation.messages = await params.hooks.runRebuildContext(hookContext());
  await params.hooks?.emit('beforeModelRequest', hookContext());

  const observation = completedTools.size ? await params.observeTools?.(completedTools) : undefined;
  completedTools.clear();
  conversation.tools = tools;
  conversation.observation = observation;
  return measurePrompt(ctx, conversation, retry);
}

export function measurePrompt(ctx: StepContext, conversation: Conversation, retry: boolean) {
  const { params, budgetTracker } = ctx;
  const { messages, tools: availableTools = [], observation, calibration, anchor, effortPrompt } = conversation;
  const remaining = (budgetTracker.budget.maxModelRequests ?? Infinity) - budgetTracker.usage.modelRequests;
  const closing = params.conversationScope && ctx.stepIndex > 1 && remaining === 1;
  const tools = closing ? [] : availableTools;
  const requestMessages = observation ? [...messages, observation] : messages.slice();
  const scope = params.conversationScope;
  // Keep phase guidance out of persisted history and the cached system prefix.
  const instruction = [scope?.instruction, closing
    ? '本轮仅剩这一次模型请求。根据已取得的证据直接反馈，明确说明未完成或未验证的部分，不能继续操作。'
    : undefined].filter(Boolean).join('\n');
  if (instruction) {
    // Keep the latest tool result last. A synthetic user turn here can replay the original task.
    const index = requestMessages.findLastIndex(m => m.role === 'user');
    if (index >= 0) {
      const message = requestMessages[index];
      requestMessages[index] = { ...message, content: message.content + '\n\n[Runtime] ' + instruction };
    }
  }
  const units = estimateChatMessagesTokens(requestMessages) + schemaTokens(tools);
  const inputEstimate = calibration.estimate(units);
  const allowance = requestBudget(params.modelClient.config, budgetTracker.usage, inputEstimate,
    budgetTracker.budget.maxTotalTokens, { prompt: effortPrompt, retry, depth: scope?.plan?.depth });
  conversation.effort = allowance.decision?.effort;
  const promptCacheKey = cacheKey(params.sessionId, anchor);
  return { requestMessages, tools, omitOutputLimit: false, units, calibration, promptCacheKey, inputEstimate, allowance,
    knowledge: messageKnowledge(messages) };
}

export function cacheKey(sessionId: string, anchor: string) {
  return sha256Hex(JSON.stringify([sessionId, anchor]));
}
