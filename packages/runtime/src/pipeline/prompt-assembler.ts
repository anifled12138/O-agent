import { AsyncLocalStorage } from 'node:async_hooks';
import { newId, type CapabilityContract, type ChatMessage, type KnowledgeUse, type TurnRecord } from '@harness/protocol';
import type { TurnLease } from '@harness/kernel';
import { hydrateTurnsToMessages, estimateTextTokens, estimateChatMessagesTokens } from '../context-manager.js';
import { requestBudget } from '../request-budget.js';
import type { Conversation, RunContext, StepContext } from './types.js';

const knowledgeByMessage = new WeakMap<ChatMessage, KnowledgeUse[]>();

/** Keep provenance out of model payloads; discarded messages do not count as injections. */
export function withKnowledge(message: ChatMessage, knowledge: KnowledgeUse[]): ChatMessage {
  knowledgeByMessage.set(message, structuredClone(knowledge));
  return message;
}

const CORE_DEFAULT_TOOLS = [
  'read_file', 'write_file', 'edit_file', 'glob_files', 'grep_search', 'run_command',
  'manage_process', 'web_fetch', 'ask_user', 'recall_memory', 'tool_search',
];
const coreOrder = new Map(CORE_DEFAULT_TOOLS.map((name, index) => [name, index]));
const MAX_CORE_TOOLS = 12;
const MAX_SCHEMA_TOKENS = 2000;

function declaredCore(contract: CapabilityContract): boolean {
  return contract.exposure === 'core' || coreOrder.has(contract.name);
}

export function isCoreTool(contract: CapabilityContract): boolean {
  // Within tool_search, over-budget core extensions must still be discoverable.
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

export function schemaTokens(tools: CapabilityContract[]) {
  return estimateTextTokens(JSON.stringify(tools.map(t => ({
    name: t.name, description: t.description, parameters: t.inputSchema,
  }))));
}

function coldStartTools(available: ReadonlyMap<string, CapabilityContract>) {
  const core = [...available.values()].filter(declaredCore);
  const rank = (name: string) => coreOrder.get(name) ?? coreOrder.size;
  core.sort((a, b) => rank(a.name) - rank(b.name) || a.name.localeCompare(b.name));
  // Reserve space for discovery before fitting schemas, preserving canonical order on the wire.
  const search = available.get('tool_search');
  const selected: CapabilityContract[] = search ? [search] : [];
  if (schemaTokens(selected) > MAX_SCHEMA_TOKENS) {
    throw new Error('tool_search alone exceeds the core schema token budget');
  }
  for (const tool of core) {
    if (selected.length === MAX_CORE_TOOLS) break;
    if (tool !== search && schemaTokens([...selected, tool]) <= MAX_SCHEMA_TOKENS) selected.push(tool);
  }
  return core.filter(tool => selected.includes(tool));
}

export function selectTools(
  available: ReadonlyMap<string, CapabilityContract>, extras: CapabilityContract[],
  activated: ReadonlySet<string>, selected = coldStartTools(available),
) {
  // Keep explicit host extras and previously discovered schemas outside the cold-start allowance.
  const exposed = new Map([...selected, ...extras].map(tool => [tool.name, tool]));
  for (const name of activated) {
    const tool = available.get(name);
    if (tool && !exposed.has(name)) exposed.set(name, tool);
  }
  return [...exposed.values()];
}

export function restoreActivations({ params, branchId, taskState }: RunContext) {
  const activatedTools = new Set(taskState.activatedTools);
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
}

export function startConversation({ params, runRecord: { id: runId }, branchId, getActiveStepId }: RunContext): Conversation {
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

  return {
    completedTools: new Set(),
    effortPrompt: params.userPrompt,
    messages: [
      withKnowledge({ role: 'system', content: params.systemPrompt }, params.knowledge ?? []),
      ...baseHistory,
      params.userMessage ?? { role: 'user', content: params.userPrompt },
    ],
  };
}

export function injectSteering(ctx: RunContext, stepIndex: number, conversation: Conversation) {
  const { params, runRecord: { id: runId }, branchId, getActiveStepId, monitor, taskState } = ctx;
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
        conversation.effortPrompt = s.content;
        taskState.constraints.push(s.content.slice(0, 240));
      }
      conversation.messages.push({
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
}

export function prepareTools(ctx: RunContext, lease: TurnLease, externalWorker?: boolean) {
  const { params, runRecord, taskState } = ctx;
  const runId = runRecord.id;
  const policy = params.modelClient.config;
  let activatedTools = new Set(taskState.activatedTools);
  const kernelTools = lease
    .listContracts()
    .filter((c) => !params.excludeKernelTools?.has(c.name));
  const extras = params.extraTools ?? [];
  const available = new Map(kernelTools.map(tool => [tool.name, tool]));
  const deferred = !externalWorker && available.has('tool_search');
  const core = deferred ? coldStartTools(available) : kernelTools.filter(declaredCore);
  const coreNames = new Set(core.map(t => t.name));
  const exposedTools = policy.limits?.tools === false ? []
    : deferred ? selectTools(available, extras, activatedTools, core) : [...kernelTools, ...extras];
  const activate = (names: unknown[]) => {
    const next = new Set(activatedTools);
    for (const name of names) {
      const tool = typeof name === 'string' && available.get(name);
      if (tool && !coreNames.has(tool.name)) next.add(tool.name);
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
    discovery.run({ tools: kernelTools, activated: activatedTools, coreNames }, invoke);
  return { exposedTools, deferred, activate, discover };
}

export type ToolSelection = ReturnType<typeof prepareTools>;

export async function assemblePrompt(
  ctx: StepContext, conversation: Conversation, tools: CapabilityContract[], retry: boolean,
) {
  const { params, runRecord: { id: runId }, branchId, stepIndex, currentStepId, budgetTracker } = ctx;
  const { completedTools, effortPrompt } = conversation;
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
  const requestMessages = observation ? [...conversation.messages, observation] : conversation.messages;
  const inputEstimate = estimateChatMessagesTokens(requestMessages) + schemaTokens(tools);
  const allowance = requestBudget(params.modelClient.config, budgetTracker.usage, inputEstimate,
    budgetTracker.budget.maxTotalTokens, { prompt: effortPrompt, retry });
  return { requestMessages, tools, inputEstimate, allowance, knowledge: messageKnowledge(conversation.messages) };
}
