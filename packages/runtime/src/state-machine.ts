import {
  DEFAULT_RUN_BUDGET,
  isTerminalRunStatus,
  type BudgetExhaustionReason,
  type ModelUsage,
  type RunBudget,
  type RunBudgetUsage,
  type RunStatus,
} from '@harness/protocol';

const ALLOWED_TRANSITIONS: Readonly<Record<RunStatus, ReadonlySet<RunStatus>>> = {
  created: new Set(['queued', 'running', 'cancelled', 'failed']),
  queued: new Set(['running', 'cancelled', 'failed']),
  running: new Set([
    'waiting_approval',
    'waiting_user',
    'paused',
    'verifying',
    'completed',
    'budget_exhausted',
    'interrupted',
    'needs_reconciliation',
    'failed',
    'cancelled',
  ]),
  waiting_approval: new Set(['running', 'paused', 'interrupted', 'cancelled', 'failed']),
  waiting_user: new Set(['running', 'paused', 'interrupted', 'cancelled', 'failed']),
  paused: new Set(['running', 'cancelled', 'interrupted', 'failed']),
  verifying: new Set(['running', 'completed', 'budget_exhausted', 'interrupted', 'failed', 'cancelled']),
  completed: new Set([]),
  budget_exhausted: new Set([]),
  interrupted: new Set([]),
  needs_reconciliation: new Set([]),
  failed: new Set([]),
  cancelled: new Set([]),
};

export function canTransitionRunStatus(from: RunStatus, to: RunStatus): boolean {
  if (from === to) return true;
  return ALLOWED_TRANSITIONS[from]?.has(to) ?? false;
}

export class RunStateMachine {
  private status: RunStatus;
  private readonly history: Array<{ from: RunStatus; to: RunStatus; reason?: string; at: string }> = [];

  constructor(initialStatus: RunStatus = 'created') {
    if (!Object.hasOwn(ALLOWED_TRANSITIONS, initialStatus)) {
      throw new Error(`Invalid initial run status: ${String(initialStatus)}`);
    }
    this.status = initialStatus;
  }

  get current(): RunStatus {
    return this.status;
  }

  get isTerminal(): boolean {
    return isTerminalRunStatus(this.status);
  }

  get transitions() {
    return [...this.history];
  }

  transition(next: RunStatus, reason?: string): void {
    if (this.status === next) return;
    if (!canTransitionRunStatus(this.status, next)) {
      throw new Error(`Invalid run state transition: ${this.status} -> ${next}`);
    }
    const prev = this.status;
    this.status = next;
    this.history.push({ from: prev, to: next, reason, at: new Date().toISOString() });
  }
}

export function normalizeRunBudget(partial?: Partial<RunBudget>, interactive = false): RunBudget {
  if (partial !== undefined && (!partial || typeof partial !== 'object' || Array.isArray(partial))) {
    throw new Error('budget must be an object');
  }
  // Interactive sessions opt out of hard step/time/failure/no-progress ceilings unless explicitly requested.
  const budget = { ...DEFAULT_RUN_BUDGET };
  if (interactive) {
    delete budget.maxSteps;
    delete budget.maxModelRequests;
    delete budget.maxWallClockMs;
    delete budget.maxConsecutiveFailures;
    delete budget.maxNoProgressSteps;
  }
  for (const [key, value] of Object.entries(partial ?? {})) {
    if (key !== 'maxTotalTokens' && !Object.hasOwn(DEFAULT_RUN_BUDGET, key)) {
      throw new Error(`Unknown budget field: ${key}`);
    }
    if (value === undefined) continue;
    if (!Number.isSafeInteger(value) || value < 1) {
      throw new Error(`budget.${key} must be a positive safe integer`);
    }
    budget[key as keyof RunBudget] = value;
  }
  return budget;
}

function nonNegativeInt(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.trunc(value) : 0;
}

// Only restore current counters and reasoning history from persisted runs.
export function createInitialBudgetUsage(usage: Partial<RunBudgetUsage> = {}): RunBudgetUsage {
  return {
    ...(usage.estimated && { estimated: true }),
    steps: nonNegativeInt(usage.steps),
    modelRequests: nonNegativeInt(usage.modelRequests),
    promptTokens: nonNegativeInt(usage.promptTokens),
    completionTokens: nonNegativeInt(usage.completionTokens),
    cachedPromptTokens: nonNegativeInt(usage.cachedPromptTokens),
    totalTokens: nonNegativeInt(usage.totalTokens),
    elapsedMs: nonNegativeInt(usage.elapsedMs),
    consecutiveFailures: nonNegativeInt(usage.consecutiveFailures),
    noProgressSteps: nonNegativeInt(usage.noProgressSteps),
    reasoningDecision: usage.reasoningDecision,
    reasoningSteps: usage.reasoningSteps ? [...usage.reasoningSteps] : undefined,
  };
}

export class BudgetTracker {
  public readonly budget: RunBudget;
  public readonly usage: RunBudgetUsage;
  private readonly startedAtMs: number;

  constructor(budget?: Partial<RunBudget>, initialUsage?: Partial<RunBudgetUsage>, interactive = false) {
    this.budget = normalizeRunBudget(budget, interactive);
    this.usage = createInitialBudgetUsage(initialUsage);
    this.startedAtMs = Date.now() - this.usage.elapsedMs;
  }

  refreshElapsed(): number {
    this.usage.elapsedMs = Math.max(0, Date.now() - this.startedAtMs);
    return this.usage.elapsedMs;
  }

  recordModelRequest(tokens: ModelUsage): void {
    if (tokens.estimated) this.usage.estimated = true;
    this.usage.modelRequests += 1;
    this.usage.promptTokens += nonNegativeInt(tokens.promptTokens);
    this.usage.completionTokens += nonNegativeInt(tokens.completionTokens);
    this.usage.cachedPromptTokens += nonNegativeInt(tokens.cachedPromptTokens);
    this.usage.totalTokens += nonNegativeInt(tokens.totalTokens);
    this.refreshElapsed();
  }

  recordStep(outcome: { allToolsFailed: boolean; madeProgress: boolean }): void {
    this.usage.steps += 1;
    if (outcome.allToolsFailed) {
      this.usage.consecutiveFailures += 1;
    } else {
      this.usage.consecutiveFailures = 0;
    }
    if (outcome.madeProgress) {
      this.usage.noProgressSteps = 0;
    } else {
      this.usage.noProgressSteps += 1;
    }
    this.refreshElapsed();
  }

  checkBeforeStep(): { exhausted: boolean; reason?: BudgetExhaustionReason; message?: string } {
    this.refreshElapsed();
    if (this.budget.maxSteps !== undefined && this.usage.steps >= this.budget.maxSteps) {
      return {
        exhausted: true,
        reason: 'max_steps',
        message: `本次运行已执行 ${this.usage.steps} 步，达到设定的 ${this.budget.maxSteps} 步上限`,
      };
    }
    if (this.budget.maxModelRequests !== undefined && this.usage.modelRequests >= this.budget.maxModelRequests) {
      return {
        exhausted: true,
        reason: 'max_model_requests',
        message: `本次运行已请求模型 ${this.usage.modelRequests} 次，达到设定的 ${this.budget.maxModelRequests} 次上限`,
      };
    }
    if (
      this.budget.maxTotalTokens !== undefined &&
      this.usage.totalTokens >= this.budget.maxTotalTokens
    ) {
      return {
        exhausted: true,
        reason: 'max_total_tokens',
        message: `本次运行已使用 ${this.usage.totalTokens} 个 Token，设定上限为 ${this.budget.maxTotalTokens} 个`,
      };
    }
    if (
      this.budget.maxWallClockMs !== undefined &&
      this.usage.elapsedMs >= this.budget.maxWallClockMs
    ) {
      return {
        exhausted: true,
        reason: 'max_wall_clock',
        message: `本次运行已达到设定的 ${this.budget.maxWallClockMs / 1000} 秒时限`,
      };
    }
    if (
      this.budget.maxConsecutiveFailures !== undefined &&
      this.usage.consecutiveFailures >= this.budget.maxConsecutiveFailures
    ) {
      return {
        exhausted: true,
        reason: 'max_consecutive_failures',
        message: `连续 ${this.usage.consecutiveFailures} 步的工具调用均失败，已停止重试`,
      };
    }
    if (
      this.budget.maxNoProgressSteps !== undefined &&
      this.usage.noProgressSteps >= this.budget.maxNoProgressSteps
    ) {
      return {
        exhausted: true,
        reason: 'max_no_progress',
        message: `连续 ${this.usage.noProgressSteps} 步完全重复，无进展，已停止执行`,
      };
    }
    return { exhausted: false };
  }
}
