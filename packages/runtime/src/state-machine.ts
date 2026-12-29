import {
  DEFAULT_RUN_BUDGET,
  isTerminalRunStatus,
  type BudgetExhaustionReason,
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
  // Interactive sessions opt out of hard step/time ceilings and relax consecutive-failure fuse.
  const budget = { ...DEFAULT_RUN_BUDGET };
  if (interactive) {
    delete budget.maxSteps;
    delete budget.maxModelRequests;
    delete budget.maxWallClockMs;
    budget.maxConsecutiveFailures = Math.max(budget.maxConsecutiveFailures, 20);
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

// Only restore current counters and reasoning history from persisted runs.
export function createInitialBudgetUsage(usage: Partial<RunBudgetUsage> = {}): RunBudgetUsage {
  return {
    steps: usage.steps ?? 0,
    modelRequests: usage.modelRequests ?? 0,
    promptTokens: usage.promptTokens ?? 0,
    completionTokens: usage.completionTokens ?? 0,
    cachedPromptTokens: usage.cachedPromptTokens ?? 0,
    totalTokens: usage.totalTokens ?? 0,
    elapsedMs: usage.elapsedMs ?? 0,
    consecutiveFailures: usage.consecutiveFailures ?? 0,
    noProgressSteps: usage.noProgressSteps ?? 0,
    reasoningDecision: usage.reasoningDecision,
    reasoningSteps: usage.reasoningSteps,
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

  recordModelRequest(tokens: {
    promptTokens: number;
    completionTokens: number;
    cachedPromptTokens: number;
    totalTokens: number;
  }): void {
    this.usage.modelRequests += 1;
    this.usage.promptTokens += tokens.promptTokens;
    this.usage.completionTokens += tokens.completionTokens;
    this.usage.cachedPromptTokens += tokens.cachedPromptTokens;
    this.usage.totalTokens += tokens.totalTokens;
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
        message: `已达到单轮最大工具执行步数上限（${this.budget.maxSteps} 步）`,
      };
    }
    if (this.budget.maxModelRequests !== undefined && this.usage.modelRequests >= this.budget.maxModelRequests) {
      return {
        exhausted: true,
        reason: 'max_model_requests',
        message: `已达到单次运行最大模型请求上限（${this.budget.maxModelRequests} 次）`,
      };
    }
    if (
      this.budget.maxTotalTokens !== undefined &&
      this.usage.totalTokens >= this.budget.maxTotalTokens
    ) {
      return {
        exhausted: true,
        reason: 'max_total_tokens',
        message: `已达到 Token 预算上限（${this.usage.totalTokens}/${this.budget.maxTotalTokens}）`,
      };
    }
    if (
      this.budget.maxWallClockMs !== undefined &&
      this.usage.elapsedMs >= this.budget.maxWallClockMs
    ) {
      return {
        exhausted: true,
        reason: 'max_wall_clock',
        message: `已达到单次运行最大时长上限（${Math.round(this.budget.maxWallClockMs / 1000)}s）`,
      };
    }
    if (this.usage.consecutiveFailures >= this.budget.maxConsecutiveFailures) {
      return {
        exhausted: true,
        reason: 'max_consecutive_failures',
        message: `连续 ${this.usage.consecutiveFailures} 步工具调用全部失败，已触发自动熔断`,
      };
    }
    if (this.usage.noProgressSteps >= this.budget.maxNoProgressSteps) {
      return {
        exhausted: true,
        reason: 'max_no_progress',
        message: `连续 ${this.usage.noProgressSteps} 步未产生有效进展（重复无效循环），已自动停止`,
      };
    }
    return { exhausted: false };
  }
}
