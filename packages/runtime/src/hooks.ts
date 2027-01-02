import { computeDigest } from '@harness/protocol';
import type {
  CapabilityContract,
  ChatMessage,
  EffectClass,
  RuntimeFailureClass,
  RunStatus,
  ToolCallRequest,
  VerificationReport,
} from '@harness/protocol';
import type { TurnLease } from '@harness/kernel';

export interface HookBaseContext {
  hookSignal?: AbortSignal;
  runId: string;
  sessionId: string;
  workspaceDir: string;
  stepIndex: number;
  stepId?: string;
  branchId?: string;
}

export interface BeforeToolCallResult {
  action?: 'allow' | 'deny' | 'modify';
  reason?: string;
  modifiedArgs?: Record<string, unknown>;
}

export interface HookToolExecResult {
  output: unknown;
  summary?: string;
  mutatedPath?: string;
  effectClass?: EffectClass;
  llmOverrideOutput?: unknown;
  artifactOutput?: string;
}

export interface AroundToolContext extends HookBaseContext {
  invocationId?: string;
  recordChanges?: (effects: Array<{ path: string; before?: string; after?: string }>) => void;
  access?: { onAccess?: (kind: 'read' | 'write', path: string) => void };
  toolCall: ToolCallRequest;
  lease: TurnLease;
  isWorkspaceLocal: boolean;
  signal?: AbortSignal;
}

type StepDecision = { action: 'reject' | 'continue'; reason: string };
type DecisionContext = HookBaseContext & {
  usage: Readonly<import('@harness/protocol').RunBudgetUsage>;
  answer?: string;
  verification?: Readonly<VerificationReport>;
};
type DecisionHook = (ctx: DecisionContext) => StepDecision | void | Promise<StepDecision | void>;

export class HookTimeoutError extends Error {}

/** Shared by hook events and the ops log. Never serialize the thrown object or its stack. */
export function redactDiagnostic(text: string) {
  return text.replace(/https?:\/\/[^\s"'<>]+/gi, '[url]')
    .replace(/\/ops\/callback\/[^\s"'<>]+/gi, '[callback]')
    .replace(/\b(?:Bearer|Basic)\s+[^\s,;"']+/gi, '[redacted]')
    .replace(/--(?:api[-_]?key|token|secret|password|auth(?:orization)?)\s*=\s*(?:"[^"]*"|'[^']*'|[^\s,;"']+)/gi, '[redacted]')
    .replace(/((?:api[\s_-]?key|token|secret|password|authorization)["']?\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;"']+)/gi, '$1[redacted]')
    .replace(/\b(api[\s_-]?key|token|secret|password)\s+[^\s,;"']+/gi, '$1 [redacted]')
    .replace(/\b(?:(?:sk-|pt_live[_-])[\w.-]+|\d{5,}:[\w-]{15,}|enc:v1:\S+)/gi, '[redacted]')
    .replace(/\b(?:(?:whsec_|xox[baprs]-|gh[pousr]_|github_pat_|glpat-)[\w-]+|AIza[\w-]{10,})/g, '[redacted]')
    .replace(/\s+/g, ' ').trim();
}

function failureDetails(hookId: string, stage: string, error: unknown) {
  const fields = error && typeof error === 'object' ? error as Record<string, unknown> : {};
  const clean = (v: unknown) => typeof v === 'string' || typeof v === 'number' ? redactDiagnostic(String(v)) : '';
  const errorName = error instanceof HookTimeoutError ? 'HookTimeoutError' : clean(fields.name) || 'Error';
  const errorCode = clean(fields.code);
  const errorMessage = clean(fields.message) || clean(error) || errorName;
  return { errorName, ...(errorCode && { errorCode }), errorMessage,
    errorFingerprint: computeDigest([hookId, stage, errorMessage]) };
}

export interface RuntimeLifecycleHook {
  timeoutMs?: number;
  beforeStep?: DecisionHook;
  beforeRunComplete?: DecisionHook;
  id: string;
  priority?: number;
  /** If true, hook errors fail the stage rather than being isolated (use for security/policy hooks). */
  failClosed?: boolean;
  onRunStart?: (ctx: HookBaseContext & { userPrompt: string }) => void | Promise<void>;
  /** Review each settled batch before the next model request. */
  afterToolBatch?: (ctx: HookBaseContext & {
    usage: Readonly<import('@harness/protocol').RunBudgetUsage>;
    identicalBatches: number;
    cycle?: Readonly<import('./step-monitor.js').Cycle>;
    allToolsFailed: boolean;
    recovery?: {
      budget: Readonly<import('@harness/protocol').RunBudget>;
      failures: ReadonlyArray<{ id: string; kind: RuntimeFailureClass; effect: EffectClass; chars: number }>;
      outcomes?: ReadonlyArray<{ name: string; ok: boolean }>;
      shortenFailedOutputs: () => void;
    };
    stopReason?: string;
    advise: (message: string, reason?: import('./step-monitor.js').StepGuidance['reason']) => void;
  }) => void | Promise<void>;
  beforeContextBuild?: (
    ctx: HookBaseContext & { messages: ChatMessage[]; tools: CapabilityContract[] },
  ) => void | Promise<void>;
  rebuildContext?: (
    ctx: HookBaseContext & { messages: ChatMessage[]; tools: CapabilityContract[] },
  ) => ChatMessage[] | void | Promise<ChatMessage[] | void>;
  beforeModelRequest?: (
    ctx: HookBaseContext & { messages: ChatMessage[]; tools: CapabilityContract[] },
  ) => void | Promise<void>;
  afterModelResponse?: (
    ctx: HookBaseContext & { content: string; toolCalls: ToolCallRequest[]; finishReason: string },
  ) => void | Promise<void>;
  beforeToolCall?: (
    ctx: HookBaseContext & { toolCall: ToolCallRequest },
  ) => BeforeToolCallResult | void | Promise<BeforeToolCallResult | void>;
  aroundToolExecution?: (
    ctx: AroundToolContext,
    next: () => Promise<HookToolExecResult>,
  ) => Promise<HookToolExecResult>;
  afterToolCall?: (
    ctx: HookBaseContext & {
      toolCall: ToolCallRequest;
      ok: boolean;
      output?: unknown;
      error?: string;
      failureClass?: RuntimeFailureClass;
      durationMs: number;
    },
  ) => void | Promise<void>;
  beforeCompaction?: (
    ctx: HookBaseContext & { estimatedTokens: number; contextWindow: number },
  ) => void | Promise<void>;
  afterVerification?: (ctx: HookBaseContext & { verification: VerificationReport }) => void | Promise<void>;
  beforeVerification?: (
    ctx: HookBaseContext & { mutatedPaths: string[]; executedCommands: string[] },
  ) => void | Promise<void>;
  onRunEnd?: (
    ctx: HookBaseContext & { status: RunStatus; stopReason?: string; verification?: VerificationReport },
  ) => void | Promise<void>;
}

/**
 * Ordered, error-isolated Runtime Lifecycle Hook Registry.
 * Decouples workspace attribution, recovery policies, policy gates, telemetry,
 * and immunity plugins from the core agent loop.
 */
export class RuntimeHookRegistry {
  private readonly hooks: RuntimeLifecycleHook[] = [];

  private readonly active = new Map<RuntimeLifecycleHook, Set<Promise<void>>>();

  get inFlight(): number {
    let total = 0;
    for (const calls of this.active.values()) total += calls.size;
    return total;
  }

  async drain(id?: string): Promise<void> {
    await Promise.all([...this.active].flatMap(([hook, calls]) => !id || hook.id === id ? [...calls] : []));
  }

  private async invoke<T>(hook: RuntimeLifecycleHook,
    run: (signal: AbortSignal, pause: () => void, resume: () => void) => T | Promise<T>,
  ): Promise<T> {
    const calls = this.active.get(hook) ?? new Set<Promise<void>>();
    this.active.set(hook, calls);
    let finish!: () => void;
    const done = new Promise<void>(resolve => { finish = resolve; });
    calls.add(done);
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let expire!: (reason: Error) => void;
    const deadline = new Promise<never>((_, reject) => { expire = reject; });
    const pause = () => {
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
    };
    const resume = () => {
      // Only enforce a hook deadline when explicitly configured by the hook author.
      // Interactive hooks without an explicit timeoutMs follow run cancellation instead of an arbitrary wall-clock cap.
      if (controller.signal.aborted || hook.timeoutMs === undefined) return;
      timer = setTimeout(() => {
        const error = new HookTimeoutError('Hook timed out: ' + hook.id);
        expire(error);
        controller.abort(error);
      }, hook.timeoutMs);
      timer.unref?.();
    };
    resume();
    const work = Promise.resolve().then(() => run(controller.signal, pause, resume));
    let grace: ReturnType<typeof setTimeout> | undefined;
    const release = () => {
      clearTimeout(grace);
      if (!calls.delete(done)) return;
      if (!calls.size) this.active.delete(hook);
      finish();
    };
    void work.then(release, release);
    try {
      return await Promise.race([deadline, work]);
    } finally {
      pause();
      controller.abort();
      // Allow cooperative cancellation to finish cleanup without blocking the run.
      // A callback ignoring its signal cannot hold the scope forever.
      if (calls.has(done)) {
        grace = setTimeout(release, 1000);
        grace.unref?.();
      }
    }
  }

  constructor(private readonly onFailure?: (failure: {
    sessionId: string; runId: string; stepIndex: number; hookId: string; stage: string; failClosed: boolean; timedOut: boolean;
  } & ReturnType<typeof failureDetails>) => void) {}

  private report(ctx: HookBaseContext, hook: RuntimeLifecycleHook, stage: string, error: unknown) {
    this.onFailure?.({ sessionId: ctx.sessionId, runId: ctx.runId, stepIndex: ctx.stepIndex,
      hookId: redactDiagnostic(hook.id), stage, timedOut: error instanceof HookTimeoutError, failClosed: Boolean(hook.failClosed),
      ...failureDetails(hook.id, stage, error) });
  }

  register(hook: RuntimeLifecycleHook, scope?: import('@harness/kernel').Scope): () => void {
    // A stale disposer from a replaced plugin must not unregister its successor.
    // Node timers use signed 32-bit milliseconds.
    if (hook.timeoutMs !== undefined && (!Number.isSafeInteger(hook.timeoutMs) || hook.timeoutMs < 1 || hook.timeoutMs > 2147483647))
      throw new Error('Invalid hook timeoutMs');
    const entry = { ...hook };
    const dispose = () => {
      const index = this.hooks.indexOf(entry);
      if (index >= 0) this.hooks.splice(index, 1);
    };
    scope?.beforeDispose(async () => {
      dispose();
      await Promise.all([...(this.active.get(entry) ?? [])]);
    });
    this.unregister(hook.id);
    this.hooks.push(entry);
    this.hooks.sort((a, b) => (a.priority ?? 100) - (b.priority ?? 100));
    return dispose;
  }

  async decide(stage: 'beforeStep' | 'beforeRunComplete', ctx: DecisionContext) {
    let pending: (StepDecision & { hookId: string }) | undefined;
    for (const hook of [...this.hooks]) {
      if (!this.hooks.includes(hook)) continue;
      const fn = hook[stage];
      if (!fn) continue;
      try {
        const decision = await this.invoke(hook, hookSignal => fn({ ...ctx, hookSignal, verification: ctx.verification && structuredClone(ctx.verification) }));
        if (!decision) continue;
        if (!decision.reason?.trim() || (decision.action !== 'reject' &&
            !(stage === 'beforeRunComplete' && decision.action === 'continue'))) {
          throw new Error('Invalid hook decision');
        }
        const result = { action: decision.action, reason: decision.reason.trim(), hookId: hook.id };
        if (decision.action === 'reject') return result;
        pending ??= result;
      } catch (err) {
        this.report(ctx, hook, stage, err);
        if (hook.failClosed) throw err;
      }
    }
    return pending;
  }

  unregister(id: string): boolean {
    const idx = this.hooks.findIndex((h) => h.id === id);
    if (idx < 0) return false;
    this.hooks.splice(idx, 1);
    return true;
  }

  listIds(): string[] {
    return this.hooks.map((h) => h.id);
  }

  async runRebuildContext(
    ctx: HookBaseContext & { messages: ChatMessage[]; tools: CapabilityContract[] },
  ): Promise<ChatMessage[]> {
    let current = ctx.messages;
    for (const hook of [...this.hooks]) {
      if (!this.hooks.includes(hook)) continue;
      if (!hook.rebuildContext) continue;
      try {
        const next = await this.invoke(hook, hookSignal => hook.rebuildContext!({ ...ctx, hookSignal, messages: current }));
        if (Array.isArray(next)) {
          current = next;
        }
      } catch (err) {
        this.report(ctx, hook, 'rebuildContext', err);
        if (hook.failClosed) throw err;
      }
    }
    return current;
  }

  async runAroundToolExecution(
    ctx: AroundToolContext,
    baseExecutor: () => Promise<HookToolExecResult>,
  ): Promise<HookToolExecResult> {
    const middlewares = [...this.hooks].filter((h) => typeof h.aroundToolExecution === 'function');
    if (middlewares.length === 0) {
      return baseExecutor();
    }
    const dispatch = async (index: number): Promise<HookToolExecResult> => {
      if (index >= middlewares.length) return baseExecutor();
      const hook = middlewares[index];
      if (!this.hooks.includes(hook)) {
        if (hook.failClosed) throw new Error('Required middleware unloaded: ' + hook.id);
        return dispatch(index + 1);
      }
      let downstream: Promise<HookToolExecResult> | undefined;
      let innerError: unknown;
      try {
        return await this.invoke(hook, async (hookSignal, pause, resume) => {
          const next = () => {
            if (hookSignal.aborted) return Promise.reject(hookSignal.reason);
            if (downstream) return Promise.reject(new Error('Tool middleware called next twice'));
            pause(); // A long-running command has its own timeout.
            downstream = Promise.resolve().then(() => dispatch(index + 1));
            void downstream.then(resume, err => { innerError = err; resume(); });
            return downstream;
          };
          try {
            return await hook.aroundToolExecution!({ ...ctx, hookSignal }, next);
          } finally {
            await downstream?.catch(() => undefined);
          }
        });
      } catch (err) {
        if (err === innerError && downstream) throw err;
        this.report(ctx, hook, 'aroundToolExecution', err);
        if (hook.failClosed) throw err;
        return downstream ?? dispatch(index + 1);
      }
    };
    return dispatch(0);
  }

  async runBeforeToolCall(
    ctx: HookBaseContext & { toolCall: ToolCallRequest },
  ): Promise<{ allowed: boolean; reason?: string; args: Record<string, unknown> }> {
    let currentArgs = ctx.toolCall.arguments;
    for (const hook of [...this.hooks]) {
      if (!this.hooks.includes(hook)) continue;
      if (!hook.beforeToolCall) continue;
      try {
        const res = await this.invoke(hook, hookSignal => hook.beforeToolCall!({
          ...ctx, hookSignal,
          toolCall: { ...ctx.toolCall, arguments: currentArgs },
        }));
        if (!res) continue;
        const { action } = res;
        if (action === undefined || action === 'allow') continue;
        if (action === 'deny') {
          return {
            allowed: false,
            reason: res.reason || `Blocked by runtime hook "${hook.id}"`,
            args: currentArgs,
          };
        }
        if (action !== 'modify') throw new Error('Invalid beforeToolCall hook result');
        const { modifiedArgs } = res;
        if (typeof modifiedArgs !== 'object' || modifiedArgs === null || Array.isArray(modifiedArgs)) {
          throw new Error('Invalid modifiedArgs in beforeToolCall hook');
        }
        currentArgs = modifiedArgs;
      } catch (err) {
        this.report(ctx, hook, 'beforeToolCall', err);
        if (hook.failClosed) {
          throw err;
        }
      }
    }
    return { allowed: true, args: currentArgs };
  }

  async emit<
    K extends Exclude<
      keyof RuntimeLifecycleHook,
      'beforeStep' | 'beforeRunComplete' | 'id' | 'timeoutMs' | 'priority' | 'failClosed' | 'beforeToolCall' | 'aroundToolExecution' | 'rebuildContext'
    >,
  >(
    stage: K,
    ctx: Parameters<NonNullable<RuntimeLifecycleHook[K]>>[0],
  ): Promise<void> {
    for (const hook of [...this.hooks]) {
      if (!this.hooks.includes(hook)) continue;
      const fn = hook[stage] as ((arg: unknown) => void | Promise<void>) | undefined;
      if (!fn) continue;
      try {
        await this.invoke(hook, hookSignal => {
          if ('advise' in ctx) {
            const advise: typeof ctx.advise = (...args) => {
              if (!hookSignal.aborted) ctx.advise(...args);
            };
            return fn({ ...ctx, hookSignal, advise });
          }
          return fn({ ...ctx, hookSignal });
        });
      } catch (err) {
        this.report(ctx, hook, stage, err);
        // The terminal state is already committed. Cleanup observers cannot veto it.
        if (stage !== 'onRunEnd' && hook.failClosed) {
          throw err;
        }
      }
    }
  }
}
