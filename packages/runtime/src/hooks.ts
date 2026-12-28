import type {
  CapabilityContract,
  ChatMessage,
  RuntimeFailureClass,
  RunStatus,
  ToolCallRequest,
  VerificationReport,
} from '@harness/protocol';

export interface HookBaseContext {
  runId: string;
  sessionId: string;
  workspaceDir: string;
  stepIndex: number;
}

export interface BeforeToolCallResult {
  action?: 'allow' | 'deny' | 'modify';
  reason?: string;
  modifiedArgs?: Record<string, unknown>;
}

export interface RuntimeLifecycleHook {
  id: string;
  priority?: number;
  /** If true, hook errors fail the stage rather than being isolated (use for security/policy hooks). */
  failClosed?: boolean;
  onRunStart?: (ctx: HookBaseContext & { userPrompt: string }) => void | Promise<void>;
  beforeContextBuild?: (
    ctx: HookBaseContext & { messages: ChatMessage[]; tools: CapabilityContract[] },
  ) => void | Promise<void>;
  beforeModelRequest?: (
    ctx: HookBaseContext & { messages: ChatMessage[]; tools: CapabilityContract[] },
  ) => void | Promise<void>;
  afterModelResponse?: (
    ctx: HookBaseContext & { content: string; toolCalls: ToolCallRequest[]; finishReason: string },
  ) => void | Promise<void>;
  beforeToolCall?: (
    ctx: HookBaseContext & { toolCall: ToolCallRequest },
  ) => BeforeToolCallResult | void | Promise<BeforeToolCallResult | void>;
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
  beforeVerification?: (
    ctx: HookBaseContext & { mutatedPaths: string[]; executedCommands: string[] },
  ) => void | Promise<void>;
  onRunEnd?: (
    ctx: HookBaseContext & { status: RunStatus; stopReason?: string; verification?: VerificationReport },
  ) => void | Promise<void>;
}

/**
 * Ordered, error-isolated Runtime Lifecycle Hook Registry.
 * Decouples policy gates, telemetry, auto-linting, verification, and extensions from the agent loop.
 */
export class RuntimeHookRegistry {
  private readonly hooks: RuntimeLifecycleHook[] = [];

  register(hook: RuntimeLifecycleHook): () => void {
    this.unregister(hook.id);
    this.hooks.push(hook);
    this.hooks.sort((a, b) => (a.priority ?? 100) - (b.priority ?? 100));
    return () => this.unregister(hook.id);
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

  async runBeforeToolCall(
    ctx: HookBaseContext & { toolCall: ToolCallRequest },
  ): Promise<{ allowed: boolean; reason?: string; args: Record<string, unknown> }> {
    let currentArgs = ctx.toolCall.arguments;
    for (const hook of [...this.hooks]) {
      if (!hook.beforeToolCall) continue;
      try {
        const res = await hook.beforeToolCall({
          ...ctx,
          toolCall: { ...ctx.toolCall, arguments: currentArgs },
        });
        if (!res) continue;
        if (res.action === 'deny') {
          return {
            allowed: false,
            reason: res.reason || `Blocked by runtime hook "${hook.id}"`,
            args: currentArgs,
          };
        }
        if (res.action === 'modify' && res.modifiedArgs) {
          currentArgs = res.modifiedArgs;
        }
      } catch (err) {
        if (hook.failClosed) {
          throw err;
        }
      }
    }
    return { allowed: true, args: currentArgs };
  }

  async emit<
    K extends Exclude<keyof RuntimeLifecycleHook, 'id' | 'priority' | 'failClosed' | 'beforeToolCall'>,
  >(
    stage: K,
    ctx: Parameters<NonNullable<RuntimeLifecycleHook[K]>>[0],
  ): Promise<void> {
    for (const hook of [...this.hooks]) {
      const fn = hook[stage] as ((arg: unknown) => void | Promise<void>) | undefined;
      if (!fn) continue;
      try {
        await fn(ctx);
      } catch (err) {
        if (hook.failClosed) {
          throw err;
        }
      }
    }
  }
}
