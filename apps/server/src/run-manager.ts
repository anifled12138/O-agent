import type { SteeringMessage } from '@harness/protocol';
import { SteeringQueue } from '@harness/runtime';
import type { StreamEvent } from './agent-runner.js';

type EventListener = (event: StreamEvent, index: number) => void;

interface ActiveRun {
  sessionId: string;
  abortController: AbortController;
  events: StreamEvent[];
  subscribers: Set<EventListener>;
  finished: boolean;
  stoppedByUser: boolean;
  startedAt: string;
  promise: Promise<void>;
}

/**
 * Detached Server-Side Run Manager with Event Replay, Mid-Run Steering, and Follow-Up Queue.
 * - Agent turns run independently of any single browser SSE connection.
 * - Reconnecting clients subscribe via GET /api/v2/sessions/:id/stream and replay missed events.
 * - Mid-run `steer()` injects user constraints at the next safe tool boundary.
 * - `enqueueFollowUp()` queues a next turn that runs automatically after the current run finishes.
 */
export class ActiveRunManager {
  private readonly runs = new Map<string, ActiveRun>();
  constructor(public readonly steeringQueue = new SteeringQueue()) {}

  onIdle?: (sessionId: string) => void;

  resumePending(sessionId: string): void {
    if (this.isRunning(sessionId) || this.reserved.has(sessionId)) return;
    const item = this.steeringQueue.peekFollowUp(sessionId);
    const dispatch = this.followUpDispatcher;
    if (!item || !dispatch) {
      this.onIdle?.(sessionId);
      return;
    }
    // The row stays pending until the new user turn commits. Never spin on dispatcher failure.
    void Promise.resolve().then(() => dispatch(sessionId, item.content, item.id)).catch(() => undefined);
  }
  private followUpDispatcher?: (sessionId: string, content: string, inboxId: string) => void | Promise<void>;

  setFollowUpDispatcher(handler: (sessionId: string, content: string, inboxId: string) => void | Promise<void>): void {
    this.followUpDispatcher = handler;
  }

  private readonly reserved = new Set<string>();

  reserveIdle(sessionId: string) {
    if (this.isRunning(sessionId) || this.reserved.has(sessionId)) throw new Error('Session busy');
    this.reserved.add(sessionId);
    let released = false;
    return () => {
      if (!released) this.reserved.delete(sessionId);
      released = true;
    };
  }

  async withIdleSession<T>(sessionId: string, fn: () => Promise<T>): Promise<T> {
    const release = this.reserveIdle(sessionId);
    try {
      return await fn();
    } finally {
      release();
    }
  }

  isRunning(sessionId: string): boolean {
    const r = this.runs.get(sessionId);
    return Boolean(r && !r.finished);
  }

  getActiveSessionIds(): string[] {
    const ids: string[] = [];
    for (const [id, run] of this.runs.entries()) {
      if (!run.finished) ids.push(id);
    }
    return ids;
  }

  steer(sessionId: string, content: string, mode: 'steer' | 'follow_up' = 'steer'): SteeringMessage {
    return this.steeringQueue.enqueue({ sessionId, mode, content });
  }

  listPendingSteering(sessionId: string): SteeringMessage[] {
    return this.steeringQueue.listPending(sessionId);
  }

  startRun(
    sessionId: string,
    executor: (ctx: { signal: AbortSignal; emit: (ev: StreamEvent) => void }) => Promise<void>,
  ): ActiveRun {
    const existing = this.runs.get(sessionId);
    if (this.reserved.has(sessionId) || (existing && !existing.finished)) {
      throw new Error('该会话当前已有正在执行的任务，可使用 steer 插入引导或等待完成');
    }

    const abortController = new AbortController();
    const run: ActiveRun = {
      sessionId,
      abortController,
      events: [],
      subscribers: new Set(),
      finished: false,
      stoppedByUser: false,
      startedAt: new Date().toISOString(),
      promise: Promise.resolve(),
    };

    const emit = (ev: StreamEvent) => {
      const idx = run.events.length;
      run.events.push(ev);
      for (const listener of run.subscribers) {
        try {
          listener(ev, idx);
        } catch {
          // ignore broken subscriber
        }
      }
    };

    let runFailed = false;
    run.promise = executor({ signal: abortController.signal, emit })
      .catch(() => {
        runFailed = true;
        // Error event already emitted by agent-runner
      })
      .finally(() => {
        run.finished = true;
        // Keep the final SSE frame available for reconnects.
        setTimeout(() => {
          if (this.runs.get(sessionId) === run) {
            this.runs.delete(sessionId);
          }
        }, 30_000).unref?.();

        if (!run.stoppedByUser && !runFailed) this.resumePending(sessionId);
      });

    this.runs.set(sessionId, run);
    return run;
  }

  stopRun(sessionId: string): boolean {
    const run = this.runs.get(sessionId);
    if (!run || run.finished) return false;
    run.stoppedByUser = true;
    this.steeringQueue.clear(sessionId);
    run.abortController.abort();
    return true;
  }

  /**
   * Subscribe to a running (or recently finished) session's event stream,
   * replaying all events from `fromIndex` first.
   */
  subscribe(
    sessionId: string,
    listener: EventListener,
    fromIndex = 0,
  ): { unsubscribe: () => void; promise: Promise<void>; active: boolean } {
    const run = this.runs.get(sessionId);
    if (!run) {
      return { unsubscribe: () => {}, promise: Promise.resolve(), active: false };
    }
    const start = Math.max(0, fromIndex);
    for (let i = start; i < run.events.length; i++) {
      listener(run.events[i], i);
    }
    if (run.finished) {
      return { unsubscribe: () => {}, promise: run.promise, active: false };
    }
    run.subscribers.add(listener);
    return {
      unsubscribe: () => {
        run.subscribers.delete(listener);
      },
      promise: run.promise,
      active: true,
    };
  }
}
