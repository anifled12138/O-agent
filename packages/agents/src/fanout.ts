import { addAbortListener } from 'node:events';
import { availableParallelism } from 'node:os';
import { newId } from '@harness/protocol';
import { BudgetExceeded, deadlineSignal, createAgentTask, executeTask, type AgentTask, type Execution } from './runner.js';
import { TaskWorktree, type MergePolicy, type WorktreeMergeResult } from './worktree.js';
import { allowance, type Role } from './roles.js';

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

// Reserve only the next request. Return the unused part immediately on settlement.
// Keep one first turn for each unstarted job while the parent has enough steps.
class LiveBudget {
  private steps: number;
  private tokens: number;
  private pending: number;
  private inFlight = 0;
  private readonly waiters = new Set<() => void>();

  constructor(parent: FanOutBudget, jobs: number) {
    this.steps = parent.maxSteps ?? Infinity;
    this.tokens = parent.maxTokens ?? Infinity;
    this.pending = jobs;
  }

  private readonly started = new Set<AgentTask>();

  finish(task: AgentTask) {
    if (!this.started.delete(task)) this.pending--;
  }

  async reserve(task: FanOutTaskResult, input: number, signal: AbortSignal) {
    while (this.tokens <= input && this.inFlight) {
      signal.throwIfAborted();
      await new Promise<void>(resolve => {
        const wake = () => {
          this.waiters.delete(wake);
          listener[Symbol.dispose]();
          resolve();
        };
        this.waiters.add(wake);
        const listener = addAbortListener(signal, wake);
      });
    }
    signal.throwIfAborted();
    if (this.steps <= (task.steps ? this.pending : 0)) throw new BudgetExceeded('max_steps');
    if (this.tokens <= input) throw new BudgetExceeded('max_total_tokens');
    const contenders = Math.max(1, this.pending + Number(task.steps > 0));
    const grant = Number.isFinite(this.tokens)
      ? Math.max(input + 1, Math.floor(this.tokens / contenders)) : undefined;
    if (!task.steps) { this.pending--; this.started.add(task); }
    this.steps--;
    this.tokens -= grant ?? 0;
    this.inFlight++;
    return { tokens: grant, settle: (used: number) => {
      this.tokens += (grant ?? 0) - used;
      this.inFlight--;
      for (const wake of this.waiters) wake();
    } };
  }
}

export async function runFanOutSubagents(options: FanOutOptions): Promise<FanOutResult> {
  const { parentBudget, maxConcurrency = availableParallelism(), mergePolicy = 'atomic_all', tasks: jobs } = options;
  if (!Number.isSafeInteger(maxConcurrency) || maxConcurrency < 1 || !jobs.length)
    throw new Error('Expected tasks and positive maxConcurrency');
  if (mergePolicy !== 'atomic_all' && mergePolicy !== 'skip_conflicting') throw new Error('Invalid merge policy');
  const tasks: FanOutTaskResult[] = jobs.map(({ role, prompt }) => {
    // Report an initial fair share for the host. This is advisory only, the live
    // pool can lend the entire remainder to a worker after its peers finish.
    const fair = (key: 'maxSteps' | 'maxTokens') => allowance(key, role[key], parentBudget[key] === undefined
      ? undefined : Math.ceil(parentBudget[key] / jobs.length));
    return {
      ...createAgentTask(newId('sub'), options.sessionId, role, prompt),
      budget: { maxSteps: fair('maxSteps'), maxTokens: fair('maxTokens'),
        timeoutMs: allowance('timeoutMs', role.timeoutMs, parentBudget.timeoutMs) },
    };
  });
  for (const key of ['maxSteps', 'maxTokens', 'timeoutMs'] as const) allowance(key, parentBudget[key]);
  const pool = new LiveBudget(parentBudget, jobs.length);
  const timeout = deadlineSignal(parentBudget.timeoutMs);
  const signal = options.signal ? AbortSignal.any([options.signal, timeout.signal]) : timeout.signal;
  const trees = new Map<FanOutTaskResult, TaskWorktree>();
  function fail(task: AgentTask, error: unknown) {
    const cause = signal.aborted ? signal.reason : error;
    task.status = options.signal?.aborted ? 'cancelled'
      : cause instanceof BudgetExceeded ? 'budget_exhausted' : 'failed';
    const message = error instanceof BudgetExceeded ? error.message : String(error);
    task.error = task.error ? task.error + ' / ' + message : message;
    task.finishedAt = new Date().toISOString();
    if (task.status === 'cancelled') task.endedAt = task.finishedAt;
  }

  let next = 0;
  async function worker() {
    while (!signal.aborted && next < jobs.length) {
      const i = next++;
      const task = tasks[i];
      const role = jobs[i].role;
      const worktree = role.mode === 'writable_worktree' ? new TaskWorktree(options.workspaceDir) : undefined;
      if (worktree) trees.set(task, worktree);
      try {
        // executeTask restricts the menu and invocation by role before consulting
        // the parent authorizer for the exact contract, arguments and directory.
        await executeTask({
          task, role, worktree, signal, model: jobs[i].model, kernel: options.kernel, hooks: options.hooks,
          workspaceDir: options.workspaceDir, nodeId: options.nodeId,
          pool: { reserve: (input, signal) => pool.reserve(task, input, signal) },
          authorize: (...args) => options.authorize(...args, task),
        });
        // The caller owns cancellation even if its abort reason is a BudgetExceeded.
        if (options.signal?.aborted && task.status === 'budget_exhausted') {
          task.status = 'cancelled';
          task.endedAt = task.finishedAt;
        }
      } catch (error) {
        fail(task, error);
      } finally {
        pool.finish(task);
        if (task.budget.maxSteps !== undefined) task.budget.maxSteps = Math.max(task.budget.maxSteps, task.steps);
        if (task.budget.maxTokens !== undefined) task.budget.maxTokens = Math.max(task.budget.maxTokens, task.usage.totalTokens);
      }
    }
  }

  try {
    await Promise.all(Array.from({ length: Math.min(maxConcurrency, jobs.length) }, worker));
    while (next < jobs.length) fail(tasks[next++], signal.reason);
    const ready = tasks.filter(t => trees.has(t) && t.status === 'completed');
    if (signal.aborted) {
      for (const task of ready) fail(task, signal.reason);
    } else if (mergePolicy === 'atomic_all' && tasks.some(t => t.mode === 'writable_worktree' && t.status !== 'completed')) {
      for (const task of ready) fail(task, 'Atomic merge blocked by failed subagent');
    } else {
      const merges = await TaskWorktree.mergeBatch(ready.map(t => trees.get(t)!), mergePolicy, { signal });
      for (const [i, merge] of merges.entries()) {
        const task = ready[i];
        task.merge = merge;
        if (!merge.applied) {
          fail(task, merge.error ?? merge.conflicts[0]?.reason ?? 'Merge failed');
        }
      }
    }
  } finally {
    timeout.dispose();
    // Never interrupt cleanup with the parent deadline. Drain every tree even
    // if another cleanup fails; retain paths only for actionable diagnostics.
    for (const [task, tree] of trees) {
      try {
        await tree.rollback();
        delete task.worktreePath;
        delete task.branchName;
      } catch (error) {
        const message = 'Worktree cleanup failed: ' + String(error);
        if (task.error) task.error += ' / ' + message;
        else fail(task, message);
      }
    }
  }
  const errors = tasks.flatMap(t => t.error ? [t.error] : []);
  const conflicts = tasks.flatMap(t => t.merge?.conflicts ?? []);
  const status = !errors.length ? 'completed' : options.signal?.aborted ? 'cancelled'
    : timeout.signal.aborted || tasks.some(t => t.status === 'budget_exhausted') ? 'budget_exhausted' : 'failed';
  return { status, tasks, conflicts, errors };
}
