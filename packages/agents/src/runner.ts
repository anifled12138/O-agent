import { computeDigest, type CapabilityContract, type ChatMessage, type ReasoningStage, type ReasoningStageDecision, type SubagentTaskView,
  type ToolCallRequest, type ModelUsage } from '@harness/protocol';
import { availableParallelism } from 'node:os';
import path from 'node:path';
import { safeResolveReal, type Microkernel } from '@harness/kernel';
import { requestBudget, type ModelClient } from '@harness/provider';
import { BudgetTracker, compactInTurnMessages, spillToolOutputIfNeeded, estimateChatMessagesTokens, estimateTextTokens, type RuntimeHookRegistry } from '@harness/runtime';
import { TaskWorktree } from './worktree.js';
import { allowance, type Role } from './roles.js';

const excludedTools = new Set([
  'spawn_subagent', 'message_subagent', 'ask_user', 'update_plan', 'render_ui',
  'fs_write', 'cap_search', 'cap_forge_l1',
]);

export interface AgentTask extends SubagentTaskView {
  routing?: Role['routing'];
  artifactPaths?: string[];
  endedAt?: string;
  usage: ModelUsage;
  decisions: Array<ReasoningStageDecision & { step: number }>;
  diff?: Awaited<ReturnType<TaskWorktree['review']>>;
  tests: Array<{ command: string; exitCode: number | null; output: string }>;
}

export function createAgentTask(id: string, sessionId: string, role: Role, prompt: string): AgentTask {
  return {
    id, sessionId, roleId: role.id, roleName: role.name, mode: role.mode,
    status: 'queued', prompt, startedAt: new Date().toISOString(), steps: 0, toolCalls: 0,
    decisions: [], tests: [], usage: { promptTokens: 0, completionTokens: 0, cachedPromptTokens: 0, totalTokens: 0 },
  };
}

export interface Execution {
  task: AgentTask;
  role: Role;
  kernel: Microkernel;
  model: ModelClient;
  workspaceDir: string;
  nodeId: string;
  signal: AbortSignal;
  history?: ChatMessage[];
  pool?: {
    reserve(inputTokens: number, signal: AbortSignal): Promise<{ tokens?: number; settle(tokens: number): void }>;
  };
  hooks?: RuntimeHookRegistry;
  save?(task: AgentTask): void;
  /** Fan-in owns cleanup for these trees, including on failed executions. */
  worktree?: TaskWorktree;
  authorize(tool: CapabilityContract, call: ToolCallRequest, dir: string, signal: AbortSignal): Promise<boolean>;
  remote?: (name: string, args: Record<string, unknown>) => Promise<{ output: unknown }>;
}

function abortable<T>(result: Promise<T>, signal: AbortSignal) {
  return new Promise<T>((resolve, reject) => {
    const abort = () => {
      signal.removeEventListener('abort', abort);
      reject(signal.reason);
    };
    signal.addEventListener('abort', abort, { once: true });
    // A provider can abort synchronously while constructing its promise.
    if (signal.aborted) abort();
    result.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
  });
}

export class BudgetExceeded extends Error {
  constructor(reason: string) { super('budget_exhausted: ' + reason); }
}

// Node timers use signed 32-bit milliseconds. Re-arm for longer user deadlines.
export function deadlineSignal(ms?: number): { signal: AbortSignal; dispose(): void } {
  const controller = new AbortController();
  const end = performance.now() + (ms ?? Infinity);
  let timer: NodeJS.Timeout | undefined;
  function arm() {
    const left = Math.ceil(end - performance.now());
    if (left <= 0) controller.abort(new BudgetExceeded('timeout'));
    else if (ms !== undefined) timer = setTimeout(arm, Math.min(left, 2 ** 31 - 1)).unref();
  }
  arm();
  return { signal: controller.signal, dispose: () => clearTimeout(timer) };
}

export async function executeTask(input: Execution) {
  const { task, role, kernel, model, save } = input;
  const limit = allowance('maxTokens', role.maxTokens, model.config.taskTokens);
  const steps = allowance('maxSteps', role.maxSteps);
  const timeout = deadlineSignal(allowance('timeoutMs', role.timeoutMs));
  const signal = AbortSignal.any([input.signal, timeout.signal]);
  const tree = role.mode === 'writable_worktree' ? input.worktree ?? new TaskWorktree(input.workspaceDir) : undefined;
  // Older persisted profiles may still contain an empty menu.
  const allTools = !role.allowedTools?.length || role.allowedTools.includes('*');
  let history: ChatMessage[] = [];
  const tracker = new BudgetTracker(undefined, undefined, true);
  const usage = tracker.usage;
  let stage: ReasoningStage | undefined;
  let continuation = '';
  let failedCheck: string | undefined;
  const observations = new Set<string>();
  try {
    signal.throwIfAborted();
    task.status = 'running';
    task.modelUsed = model.config.model;
    if (role.routing) {
      task.routing = role.routing;
      if (model.config.id !== role.routing.providerId || task.modelUsed !== role.routing.model)
        throw new Error('Subagent model binding changed before execution');
    }
    if (tree) {
      if (input.remote) throw new Error('远程会话不支持可写工作树');
      task.worktreePath = tree.dir;
      task.branchName = tree.branch;
    }
    save?.(task);
    await tree?.open(signal);
    const dir = tree?.dir ?? input.workspaceDir;
    if (tree) task.worktreePath = dir;
    history = [
      { role: 'system', content: [role.systemPrompt, '工作区 ' + dir,
        tree ? '只在此目录工作，不提交，不操作 Git 元数据。仅用 run_command 执行验证。' : '仅限只读调研。',
        '简要报告结论、依据、产物路径和未完成事项，不要复制工具记录或原始输出。'].join('\n') },
      ...(input.history ?? []).filter(m => m.role !== 'system'),
      { role: 'user', content: task.prompt },
    ];
    while (steps === undefined || task.steps < steps) {
      signal.throwIfAborted();
      const lease = kernel.acquireLease();
      try {
        const tools = model.config.limits?.tools === false ? [] : lease.listContracts().filter(c =>
          !c.tags.includes('run-bound') && !excludedTools.has(c.name)
          && (role.mode === 'writable_worktree' || c.effectClass === 'read_only')
          && (allTools || role.allowedTools.includes(c.name)));
        const estimate = estimateChatMessagesTokens(history) + estimateTextTokens(JSON.stringify(tools));
        if (limit !== undefined && usage.totalTokens + estimate >= limit)
          throw new BudgetExceeded('max_total_tokens');
        if (estimate >= model.config.contextWindow) {
          const compact = await compactInTurnMessages({ messages: history, modelClient: model,
            contextWindow: model.config.contextWindow, force: true, localOnly: true, signal });
          if (!compact.compacted || compact.afterTokens >= compact.beforeTokens)
            throw new Error('context_limit: unable to fit prompt and tools');
          history.splice(0, history.length, ...compact.messages);
          continue;
        }
        const grant = await input.pool?.reserve(estimate, signal);
        const prior = usage.totalTokens;
        let res;
        try {
          signal.throwIfAborted();
          const remaining = grant?.tokens === undefined ? limit : Math.min(limit ?? Infinity, prior + grant.tokens);
          const budget = requestBudget(model.config, usage, estimate, remaining, {
            prompt: task.prompt, retry: failedCheck !== undefined, stage,
          });
          if (budget.reason) throw new BudgetExceeded(budget.reason);
          task.steps++;
          if (budget.decision) task.decisions.push({ ...budget.decision, step: task.steps });
          save?.(task);
          res = await abortable(model.complete({ messages: history, tools, signal,
            maxTokens: budget.maxTokens, effort: budget.decision?.effort }), signal);
          const count = res.usage;
          const promptTokens = count.promptTokens || (count.totalTokens ? 0 : estimate);
          const completionTokens = count.completionTokens || (count.totalTokens ? 0 :
            estimateTextTokens(res.content + (res.reasoning ?? '') + JSON.stringify(res.toolCalls)));
          tracker.recordModelRequest({ promptTokens, completionTokens, cachedPromptTokens: count.cachedPromptTokens || 0,
            totalTokens: Math.max(count.totalTokens || 0, promptTokens + completionTokens) });
        } finally {
          grant?.settle(usage.totalTokens - prior);
        }
        task.usage = { promptTokens: usage.promptTokens, completionTokens: usage.completionTokens,
          totalTokens: usage.totalTokens, cachedPromptTokens: usage.cachedPromptTokens };
        if ((limit !== undefined && usage.totalTokens > limit) ||
            (grant?.tokens !== undefined && usage.totalTokens - prior > grant.tokens))
          throw new BudgetExceeded('max_total_tokens');
        if (res.finishReason === 'length') {
          // Even parsed calls may be partial. Never replay a prefix of a write batch.
          if (res.content) history.push({ role: 'assistant', content: res.content, reasoning: res.reasoning });
          if (!res.toolCalls.length) continuation += res.content;
          history.push({ role: 'user', content: res.toolCalls.length || !res.content
            ? 'Output interrupted. No calls executed. Reissue complete tool calls in smaller groups.'
            : 'Continue exactly where the text ended without repeating it. Reissue interrupted calls in full.' });
          tracker.recordStep({ allToolsFailed: false, madeProgress: Boolean(res.content) });
          continue;
        }
        history.push({ role: 'assistant', content: res.content, reasoning: res.reasoning, toolCalls: res.toolCalls });
        if (!res.toolCalls.length) {
          if (res.finishReason !== 'stop' || !(continuation + res.content).trim()) throw new Error('未返回有效结论');
          if (tree) {
            task.diff = await tree.review(signal);
            task.changedFiles = task.diff.files.map(f => f.relPath);
          }
          if (failedCheck !== undefined) throw new Error('验证未通过: ' + failedCheck);
          if (role.requireDiff && !task.changedFiles?.length) throw new Error('未检测到可审阅的修改');
          if (role.requireTests && !task.tests.length) throw new Error('未执行验证');
          signal.throwIfAborted();
          task.summary = (continuation + res.content).trim();
          task.status = 'completed';
          task.finishedAt = new Date().toISOString();
          save?.(task);
          // The async inbox serializes diff directly. Keep patches in the audited task only.
          if (task.routing) {
            const summary = [task.summary, ...(task.artifactPaths ?? [])].join('\n');
            return { task: { ...task, summary, diff: undefined }, history };
          }
          return { task, history };
        }
        continuation = '';
        let succeeded = 0;
        let madeProgress = false;
        const execute = async (call: ToolCallRequest): Promise<ChatMessage> => {
          signal.throwIfAborted();
          const contract = tools.find(t => t.name === call.name);
          if (!contract) throw new Error('工具不在白名单: ' + call.name);
          if (tree && typeof call.arguments.path === 'string') {
            const resolved = await safeResolveReal(dir, call.arguments.path);
            const root = await safeResolveReal(dir, '.');
            const rel = path.relative(root, resolved);
            if (rel.split(path.sep).some(part => /^\.git[ .]*(:.*)?$/i.test(part)))
              throw new Error('不可操作 Git 元数据');
          }
          task.toolCalls++;
          if (!await abortable(input.authorize(contract, call, dir, signal), signal)) throw new Error('Permission denied');
          signal.throwIfAborted();
          const access: { onAccess?: (kind: 'read' | 'write', path: string) => void } = {};
          const invoke = () => input.remote
            ? abortable(input.remote(call.name, call.arguments), signal)
            : lease.invoke(contract.id, call.arguments, {
                source: tree || contract.tier !== 'BUILTIN' ? 'agent' : 'subagent', taskId: task.id, toolCallId: call.id,
                sessionId: task.sessionId, nodeId: input.nodeId, workspaceDir: dir, runtimeId: kernel.runtimeId, signal, onAccess: access.onAccess,
              });
          let output: unknown;
          try {
            const result = input.hooks ? await input.hooks.runAroundToolExecution({
              runId: task.id, sessionId: task.sessionId, workspaceDir: dir, stepIndex: task.steps,
              // The parent session's workspace journal cannot accept postimages from isolated trees.
              toolCall: call, lease, access, isWorkspaceLocal: !tree && !input.remote, signal,
            }, invoke) : await invoke();
            output = result.output;
          } catch (error) {
            signal.throwIfAborted();
            if (contract.tags.includes('browser')) throw error;
            output = { ok: false, error: String(error) };
          }
          const rawOutput = JSON.stringify(output) ?? 'null';
          const spilled = await spillToolOutputIfNeeded({ rawOutput, workspaceDir: input.workspaceDir,
            runId: task.id, sessionId: task.sessionId, toolCallId: call.id, toolName: call.name,
            contextWindow: model.config.contextWindow });
          // Keep full data inline on disk failure. Parent artifacts survive fan-in cleanup.
          const artifactPath = spilled.artifact && path.join(input.workspaceDir, spilled.artifact.relPath);
          if (artifactPath) (task.artifactPaths ??= []).push(artifactPath);
          const content = artifactPath ? spilled.inlineContent + '\n' + artifactPath : rawOutput;
          const r = (output ?? {}) as Record<string, unknown>;
          let ok = r.ok !== false && !r.error && r.success !== false;
          if (call.name === 'run_command' || call.name === 'run_preset') {
            const command = String(call.arguments.command ?? call.arguments.name);
            const exitCode = typeof r.exitCode === 'number' ? r.exitCode : null;
            ok &&= exitCode === 0;
            task.tests.push({ command, exitCode, output: spilled.artifact ? content : [r.stdout, r.stderr, r.error].join('\n') });
            failedCheck = ok ? undefined : command;
            stage = 'verify';
          } else if (contract.effectClass !== 'read_only') stage = 'implement';
          if (ok) {
            succeeded++;
            const key = computeDigest([call.name, call.arguments, rawOutput]);
            if (!observations.has(key)) madeProgress = true;
            observations.add(key);
          }
          return { role: 'tool', toolCallId: call.id, toolName: call.name, content };
        };
        // Bound simultaneous reads by host CPU availability. Writers are ordered barriers.
        const parallelism = availableParallelism();
        for (let i = 0; i < res.toolCalls.length;) {
          const calls: ToolCallRequest[] = [];
          while (calls.length < parallelism && i < res.toolCalls.length) {
            const call = res.toolCalls[i];
            const read = tools.find(t => t.name === call.name)?.effectClass === 'read_only';
            if (!read && calls.length) break;
            calls.push(call);
            i++;
            if (!read) break;
          }
          const results = await Promise.allSettled(calls.map(execute));
          for (const result of results) {
            if (result.status === 'rejected') throw result.reason;
            history.push(result.value);
          }
        }
        tracker.recordStep({ allToolsFailed: succeeded === 0, madeProgress });
      } finally {
        await lease.release();
      }
    }
    throw new BudgetExceeded('max_steps');
  } catch (error) {
    const cause = signal.aborted ? signal.reason : error;
    task.status = cause instanceof BudgetExceeded ? 'budget_exhausted' : signal.aborted ? 'cancelled' : 'failed';
    task.error = cause instanceof BudgetExceeded ? cause.message : String(cause);
    try {
      if (!input.worktree) {
        await tree?.rollback();
        delete task.worktreePath;
        delete task.branchName;
      }
    } catch (rollbackError) {
      task.error += ' / rollback failed: ' + String(rollbackError);
    }
    task.finishedAt = task.endedAt ?? new Date().toISOString();
    if (task.status === 'cancelled') task.endedAt = task.finishedAt;
    save?.(task);
    return { task, history };
  } finally {
    timeout.dispose();
  }
}
