import type { CapabilityContract, ChatMessage, ReasoningStage, ReasoningStageDecision, SubagentTaskView,
  ToolCallRequest, ModelUsage } from '@harness/protocol';
import path from 'node:path';
import { safeResolveReal, type Microkernel } from '@harness/kernel';
import { requestBudget, type ModelClient } from '@harness/provider';
import { BudgetTracker, estimateChatMessagesTokens, estimateTextTokens, type RuntimeHookRegistry } from '@harness/runtime';
import { TaskWorktree } from './worktree.js';
import type { Role } from './roles.js';

const excludedTools = new Set([
  'spawn_subagent', 'message_subagent', 'ask_user', 'update_plan', 'render_ui',
  'fs_write', 'cap_search', 'cap_forge_l1',
]);

export interface AgentTask extends SubagentTaskView {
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
  hooks?: RuntimeHookRegistry;
  save?(task: AgentTask): void;
  /** Fan-in owns cleanup for these trees, including on failed executions. */
  worktree?: TaskWorktree;
  authorize(tool: CapabilityContract, call: ToolCallRequest, dir: string, signal: AbortSignal): Promise<boolean>;
  remote?: (name: string, args: Record<string, unknown>) => Promise<{ output: unknown }>;
}

function abortable<T>(result: Promise<T>, signal: AbortSignal) {
  signal.throwIfAborted();
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    result.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
  });
}

export async function executeTask(input: Execution) {
  const { task, role, kernel, model, save } = input;
  const timeout = AbortSignal.timeout(role.timeoutMs);
  const signal = AbortSignal.any([input.signal, timeout]);
  const tree = role.mode === 'writable_worktree' ? input.worktree ?? new TaskWorktree(input.workspaceDir) : undefined;
  const dir = tree?.dir ?? input.workspaceDir;
  // Older persisted profiles may still contain an empty menu.
  const allTools = !role.allowedTools?.length || role.allowedTools.includes('*');
  const history: ChatMessage[] = [
    { role: 'system', content: [role.systemPrompt, '工作区 ' + dir,
      tree ? '只在此目录工作，不提交，不操作 Git 元数据。仅用 run_command 执行验证。' : '仅限只读调研。',
      '报告依据和未完成事项。'].join('\n') },
    ...(input.history ?? []).filter(m => m.role !== 'system'),
    { role: 'user', content: task.prompt },
  ];
  const tracker = new BudgetTracker();
  const usage = tracker.usage;
  const limit = Math.min(role.maxTokens, model.config.taskTokens ?? Infinity);
  const failedChecks = new Set<string>();
  let stage: ReasoningStage | undefined;
  let writes = 0;
  try {
    signal.throwIfAborted();
    task.status = 'running';
    task.modelUsed = model.config.model;
    if (tree) {
      if (input.remote) throw new Error('远程会话不支持可写工作树');
      task.worktreePath = dir;
      task.branchName = tree.branch;
    }
    save?.(task);
    await tree?.open(signal);
    while (task.steps < role.maxSteps) {
      signal.throwIfAborted();
      const lease = kernel.acquireLease();
      try {
        const tools = model.config.limits?.tools === false ? [] : lease.listContracts().filter(c =>
          !c.tags.includes('run-bound') && !excludedTools.has(c.name)
          && (role.mode === 'writable_worktree' || c.effectClass === 'read_only')
          && (allTools || role.allowedTools.includes(c.name)));
        const estimate = estimateChatMessagesTokens(history) + estimateTextTokens(JSON.stringify(tools));
        const budget = requestBudget(model.config, usage, estimate, limit, {
          prompt: task.prompt, retry: failedChecks.size > 0, stage,
        });
        if (budget.reason) throw new Error('budget_exhausted: ' + budget.reason);
        task.steps++;
        if (budget.decision) task.decisions.push({ ...budget.decision, step: task.steps });
        save?.(task);
        const res = await abortable(model.complete({ messages: history, tools, signal,
          maxTokens: budget.maxTokens, effort: budget.decision?.effort }), signal);
        const count = res.usage;
        const promptTokens = count.promptTokens || (count.totalTokens ? 0 : estimate);
        const completionTokens = count.completionTokens || (count.totalTokens ? 0 :
          estimateTextTokens(res.content + (res.reasoning ?? '') + JSON.stringify(res.toolCalls)));
        tracker.recordModelRequest({ promptTokens, completionTokens, cachedPromptTokens: count.cachedPromptTokens || 0,
          totalTokens: Math.max(count.totalTokens || 0, promptTokens + completionTokens) });
        task.usage = { promptTokens: usage.promptTokens, completionTokens: usage.completionTokens,
          totalTokens: usage.totalTokens, cachedPromptTokens: usage.cachedPromptTokens };
        if (usage.totalTokens > limit) throw new Error('budget_exhausted: max_total_tokens');
        if (res.finishReason === 'length') throw new Error('budget_exhausted: output');
        history.push({ role: 'assistant', content: res.content, reasoning: res.reasoning, toolCalls: res.toolCalls });
        if (!res.toolCalls.length) {
          if (res.finishReason !== 'stop' || !res.content.trim()) throw new Error('未返回有效结论');
          if (tree) {
            task.diff = await tree.review(signal);
            task.changedFiles = task.diff.files.map(f => f.relPath);
          }
          if (failedChecks.size) throw new Error('验证未通过: ' + [...failedChecks].join(', '));
          if (tree) {
            if ((writes || role.id === 'implementer') && !task.changedFiles?.length) throw new Error('未检测到可审阅的修改');
            if (role.id === 'tester' && !task.tests.length) throw new Error('未执行验证');
          }
          signal.throwIfAborted();
          task.summary = res.content.trim();
          task.status = 'completed';
          task.finishedAt = new Date().toISOString();
          save?.(task);
          return { task, history };
        }
        if (res.toolCalls.length > 16) throw new Error('budget_exhausted: tool batch');
        for (const call of res.toolCalls) {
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
          let output: unknown;
          if (input.remote) {
            output = (await abortable(input.remote(call.name, call.arguments), signal)).output;
          } else {
            // Invoke the exact authorized ID. The kernel's legacy subagent source only supports builtins.
            const invoke = () => lease.invoke(contract.id, call.arguments, {
              source: tree || contract.tier !== 'BUILTIN' ? 'agent' : 'subagent', taskId: task.id, toolCallId: call.id,
              sessionId: task.sessionId, nodeId: input.nodeId, workspaceDir: dir,
              runtimeId: kernel.runtimeId, signal,
            });
            // Browser opens require the host's per-call approval binding after the policy gate.
            const result = input.hooks && contract.tags.includes('browser')
              ? await input.hooks.runAroundToolExecution({
                runId: task.id, sessionId: task.sessionId, workspaceDir: dir, stepIndex: task.steps,
                toolCall: call, lease, isWorkspaceLocal: true, signal,
              }, invoke)
              : await invoke();
            output = result.output;
          }
          if (call.name === 'run_command') {
            const r = output as Record<string, unknown>;
            const command = String(call.arguments.command);
            const exitCode = typeof r.exitCode === 'number' ? r.exitCode : null;
            task.tests.push({ command, exitCode, output: [r.stdout, r.stderr].join('\n').slice(-2000) });
            if (exitCode === 0) failedChecks.delete(command);
            else failedChecks.add(command);
            stage = 'verify';
          } else if (contract.effectClass !== 'read_only') {
            // Browser and external actions need not produce a workspace diff.
            if (contract.permissions.fsWritePaths.length) writes++;
            stage = 'implement';
          }
          history.push({ role: 'tool', toolCallId: call.id, toolName: call.name, content: JSON.stringify(output).slice(0, 12000) });
        }
        tracker.recordStep({ allToolsFailed: false, madeProgress: true });
      } finally {
        await lease.release();
      }
    }
    throw new Error('budget_exhausted: max_steps');
  } catch (error) {
    task.status = input.signal.aborted ? 'cancelled' : 'failed';
    task.error = timeout.aborted ? 'budget_exhausted: timeout' : String(error);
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
  }
}
