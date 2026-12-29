import { newId } from '@harness/protocol';
import { createAgentTask, executeTask, type AgentTask, type Execution } from './runner.js';
import { TaskWorktree, type MergePolicy, type WorktreeMergeResult } from './worktree.js';
import type { Role } from './roles.js';

export type FanOutBudget = Pick<Role, 'maxSteps' | 'maxTokens' | 'timeoutMs'>;
export interface FanOutTask {
  role: Role;
  prompt: string;
  model: Execution['model'];
}

export interface FanOutOptions extends Pick<Execution, 'kernel' | 'workspaceDir' | 'nodeId' | 'hooks'> {
  sessionId: string;
  tasks: FanOutTask[];
  /** Remaining parent allowance, supplied by the host, never by the model. */
  parentBudget: FanOutBudget;
  authorize(...args: [...Parameters<Execution['authorize']>, task: Readonly<AgentTask>]): Promise<boolean>;
  signal?: AbortSignal;
  maxConcurrency?: number;
  mergePolicy?: MergePolicy;
}

export interface FanOutTaskResult extends AgentTask {
  budget: FanOutBudget;
  merge?: WorktreeMergeResult;
}

export interface FanOutResult {
  status: 'completed' | 'failed' | 'budget_exhausted' | 'cancelled';
  tasks: FanOutTaskResult[];
  conflicts: WorktreeMergeResult['conflicts'];
  errors: string[];
}

export type FanOutService = (options: Omit<FanOutOptions, 'kernel' | 'hooks'>) => Promise<FanOutResult>;

function validateBudget(budget: FanOutBudget) {
  for (const value of [budget.maxSteps, budget.maxTokens, budget.timeoutMs])
    if (!Number.isSafeInteger(value) || value < 0) throw new Error('Invalid subagent budget');
  if (budget.timeoutMs > 2 ** 31 - 1) throw new Error('Invalid timeoutMs');
}

// Reserve disjoint shares up front, so workers cannot spend the same allowance.
function share(remaining: number, count: number, index: number) {
  return Math.floor(remaining / count) + Number(index < remaining % count);
}

function fail(task: AgentTask, error: string, cancelled = false) {
  task.status = cancelled ? 'cancelled' : 'failed';
  task.error = task.error ? task.error + ' / ' + error : error;
  task.finishedAt = new Date().toISOString();
}

export async function runFanOutSubagents(options: FanOutOptions): Promise<FanOutResult> {
  const { parentBudget, maxConcurrency = 3, mergePolicy = 'atomic_all', tasks: jobs } = options;
  if (!Number.isSafeInteger(maxConcurrency) || maxConcurrency < 1 || !jobs.length)
    throw new Error('Expected tasks and positive maxConcurrency');
  if (mergePolicy !== 'atomic_all' && mergePolicy !== 'skip_conflicting') throw new Error('Invalid merge policy');
  validateBudget(parentBudget);
  const deadline = performance.now() + parentBudget.timeoutMs;
  const timeout = AbortSignal.timeout(parentBudget.timeoutMs);
  const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
  const tasks: FanOutTaskResult[] = jobs.map(({ role, prompt }, i) => {
    validateBudget(role);
    return {
      ...createAgentTask(newId('sub'), options.sessionId, role, prompt),
      budget: {
        maxSteps: Math.min(role.maxSteps, share(parentBudget.maxSteps, jobs.length, i)),
        maxTokens: Math.min(role.maxTokens, share(parentBudget.maxTokens, jobs.length, i)),
        timeoutMs: Math.min(role.timeoutMs, parentBudget.timeoutMs),
      },
    };
  });
  const trees = new Map<FanOutTaskResult, TaskWorktree>();
  let next = 0;
  async function worker() {
    while (next < jobs.length) {
      const i = next++;
      const task = tasks[i];
      const { budget } = task;
      budget.timeoutMs = Math.max(0, Math.min(budget.timeoutMs, Math.floor(deadline - performance.now())));
      if (options.signal?.aborted) {
        fail(task, 'cancelled', true);
        continue;
      }
      if (!budget.maxSteps || !budget.maxTokens || !budget.timeoutMs || timeout.aborted) {
        fail(task, 'budget_exhausted: parent allowance');
        continue;
      }
      const role = { ...jobs[i].role, ...budget };
      const worktree = role.mode === 'writable_worktree' ? new TaskWorktree(options.workspaceDir) : undefined;
      if (worktree) trees.set(task, worktree);
      try {
        // executeTask restricts the menu and invocation by role before consulting
        // the parent authorizer for the exact contract, arguments and directory.
        await executeTask({
          task, role, worktree, signal, model: jobs[i].model, kernel: options.kernel, hooks: options.hooks,
          workspaceDir: options.workspaceDir, nodeId: options.nodeId,
          authorize: (...args) => options.authorize(...args, task),
        });
        if (timeout.aborted) fail(task, 'budget_exhausted: parent timeout');
      } catch (error) {
        fail(task, String(error));
      }
    }
  }

  try {
    await Promise.all(Array.from({ length: Math.min(maxConcurrency, jobs.length) }, worker));
    const ready = tasks.filter(t => trees.has(t) && t.status === 'completed');
    if (mergePolicy === 'atomic_all' && tasks.some(t => t.status !== 'completed')) {
      for (const task of ready) fail(task, 'Atomic merge blocked by failed subagent', signal.aborted);
    } else {
      const merges = await TaskWorktree.mergeBatch(ready.map(t => trees.get(t)!), mergePolicy, { signal });
      for (const [i, merge] of merges.entries()) {
        const task = ready[i];
        task.merge = merge;
        if (!merge.applied) fail(task, merge.error ?? merge.conflicts[0]?.reason ?? 'Merge failed', signal.aborted);
      }
    }
  } finally {
    // Never interrupt cleanup with the parent deadline. Drain every tree even
    // if another cleanup fails; retain paths only for actionable diagnostics.
    for (const [task, tree] of trees) {
      try {
        await tree.rollback();
        delete task.worktreePath;
        delete task.branchName;
      } catch (error) {
        fail(task, 'Worktree cleanup failed: ' + String(error));
      }
    }
  }
  const errors = tasks.flatMap(t => t.error ? [t.error] : []);
  const conflicts = tasks.flatMap(t => t.merge?.conflicts ?? []);
  const status = !errors.length ? 'completed' : options.signal?.aborted ? 'cancelled'
    : timeout.aborted || errors.some(e => e.includes('budget_exhausted')) ? 'budget_exhausted' : 'failed';
  return { status, tasks, conflicts, errors };
}
