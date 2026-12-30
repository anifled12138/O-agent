import { newId, type SteeringMessage } from '@harness/protocol';
import { SteeringQueue, SteeringError, type InterruptInput } from '@harness/runtime';
import type { StreamEvent } from './agent-runner.js';

type EventListener = (event: StreamEvent, index: number) => void;
const REPLAY_BYTES = 16 * 1024;

export type StopIntent =
  | { kind: 'user_stop' }
  | { kind: 'interrupt'; inboxId: string; targetRunId: string }
  | { kind: 'shutdown' };

interface ActiveRun {
  runId: string;
  sessionId: string;
  abortController: AbortController;
  events: StreamEvent[];
  // SSE IDs count live frames. Offsets allow resuming inside a merged output event.
  cursors: { lastId: number; offsets?: number[] }[];
  subscribers: Set<EventListener>;
  emit?: (ev: StreamEvent) => void;
  finished: boolean;
  stopIntent?: StopIntent;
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

  private readonly dispatching = new Set<string>();
  private readonly suspended = new Set<string>();
  suspension?: { get(id: string): boolean; set(id: string, stopped: boolean): void };

  canDispatch(id: string) {
    return !this.isRunning(id) && !this.reserved.has(id) && !this.dispatching.has(id) &&
      !(this.suspension?.get(id) ?? this.suspended.has(id));
  }

  private suspend(id: string, value: boolean) {
    if (this.suspension) this.suspension.set(id, value);
    else if (value) this.suspended.add(id);
    else this.suspended.delete(id);
  }

  async dispatchIdle(id: string, dispatch: () => void | Promise<void>) {
    if (!this.canDispatch(id)) return;
    this.dispatching.add(id);
    try {
      await dispatch();
    } finally {
      this.dispatching.delete(id);
    }
  }

  broadcastEvent(sessionId: string, event: StreamEvent) {
    const run = this.runs.get(sessionId);
    if (run && !run.finished) run.emit?.(event);
  }

  onIdle?: (sessionId: string) => void;

  resumePending(sessionId: string): void {
    if (!this.canDispatch(sessionId)) return;
    const item = this.steeringQueue.peekFollowUp(sessionId);
    const dispatch = this.followUpDispatcher;
    if (!item || !dispatch) {
      this.onIdle?.(sessionId);
      return;
    }
    // The row stays pending until the new user turn commits. Never spin on dispatcher failure.
    void this.dispatchIdle(sessionId, () => dispatch(sessionId, item.content, item.id))
      .catch(error => console.error('Follow-up dispatch failed', sessionId, item.id, error));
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
      if (released) return;
      released = true;
      this.reserved.delete(sessionId);
      this.resumePending(sessionId);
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
    const item = this.steeringQueue.enqueue({ sessionId, mode, content });
    this.broadcastQueue(sessionId);
    return item;
  }

  getActiveRunId(sessionId: string) {
    const run = this.runs.get(sessionId);
    return run && !run.finished ? run.runId : undefined;
  }

  listUserPendingSteering(sessionId: string) {
    return this.steeringQueue.listUserPending(sessionId);
  }

  broadcastQueue(sessionId: string) {
    const pending = this.listUserPendingSteering(sessionId);
    this.broadcastEvent(sessionId, { type: 'steering_queue_updated', pending });
    return pending;
  }

  interruptRun(sessionId: string, input: InterruptInput & { expectedRunId?: string }) {
    const run = this.runs.get(sessionId);
    if (!run || run.finished || run.stopIntent ||
        (input.expectedRunId !== undefined && input.expectedRunId !== run.runId))
      throw new SteeringError('CONFLICT', 'Session idle, stopping or active run changed');
    const item = this.steeringQueue.promoteToPriorityFollowUp(sessionId, input);
    run.stopIntent = { kind: 'interrupt', inboxId: item.id, targetRunId: run.runId };
    try {
      const pending = this.broadcastQueue(sessionId);
      return { item, pending, interruptedRunId: run.runId, delivery: 'interrupting' as const };
    } finally {
      run.abortController.abort();
    }
  }

  listPendingSteering(sessionId: string): SteeringMessage[] {
    return this.steeringQueue.listPending(sessionId);
  }

  startRun(
    sessionId: string,
    executor: (ctx: { runId: string; signal: AbortSignal; emit: (ev: StreamEvent) => void }) => Promise<void>,
  ): ActiveRun {
    const existing = this.runs.get(sessionId);
    if (this.reserved.has(sessionId) || (existing && !existing.finished)) {
      throw new Error('该会话当前已有正在执行的任务，可使用 steer 插入引导或等待完成');
    }

    if (this.suspension?.get(sessionId) ?? this.suspended.has(sessionId)) this.suspend(sessionId, false);
    const abortController = new AbortController();
    const run: ActiveRun = {
      sessionId,
      abortController,
      events: [],
      cursors: [],
      subscribers: new Set(),
      finished: false,
      runId: newId('run'),
      startedAt: new Date().toISOString(),
      promise: Promise.resolve(),
    };

    let nextId = 0;
    const remaining = new Map<string, number>();
    const remember = (ev: StreamEvent, idx: number) => {
      if (ev.type !== 'tool_output_delta') {
        run.events.push(ev);
        run.cursors.push({ lastId: idx });
        return;
      }
      const budget = remaining.get(ev.toolCallId) ?? REPLAY_BYTES;
      if (!budget || !ev.chunk) return;
      const bytes = Buffer.byteLength(ev.chunk);
      let chunk = ev.chunk;
      if (bytes > budget) {
        const buffer = Buffer.allocUnsafe(budget);
        chunk = buffer.toString('utf8', 0, buffer.write(chunk));
      }
      remaining.set(ev.toolCallId, Math.max(0, budget - bytes));
      if (!chunk) return;
      const previous = run.events.at(-1);
      const cursor = run.cursors.at(-1);
      if (previous?.type === 'tool_output_delta' && previous.toolCallId === ev.toolCallId &&
          previous.stream === ev.stream && cursor?.lastId === idx - 1) {
        (cursor.offsets ??= [0]).push(previous.chunk.length);
        cursor.lastId = idx;
        run.events[run.events.length - 1] = { ...previous, chunk: previous.chunk + chunk };
      } else {
        run.events.push({ ...ev, chunk });
        run.cursors.push({ lastId: idx });
      }
    };
    let runFailed = false;
    const emit = (ev: StreamEvent) => {
      if (ev.type === 'error' || (ev.type === 'done' && ev.runStatus && ev.runStatus !== 'completed'))
        runFailed = true;
      const idx = nextId++;
      remember(ev, idx);
      for (const listener of run.subscribers) {
        try {
          listener(ev, idx);
        } catch {
          // ignore broken subscriber
        }
      }
    };

    run.emit = emit;
    this.runs.set(sessionId, run);
    run.promise = executor({ runId: run.runId, signal: abortController.signal, emit })
      .catch(error => {
        runFailed = true;
        console.error('Run executor failed', sessionId, error);
      })
      .finally(() => {
        run.finished = true;
        // Keep the final SSE frame available for reconnects.
        setTimeout(() => {
          if (this.runs.get(sessionId) === run) {
            this.runs.delete(sessionId);
          }
        }, 30_000).unref?.();

        if (run.stopIntent?.kind === 'interrupt') {
          this.resumePending(sessionId);
        } else if (!run.stopIntent && !runFailed) {
          // Only normal completion converts late input. Idle steering waits for explicit resume.
          for (const item of this.listUserPendingSteering(sessionId)) {
            if (item.mode === 'steer')
              this.steeringQueue.update(sessionId, item.id, { mode: 'follow_up', expectedRevision: item.revision });
          }
          this.resumePending(sessionId);
        }
      });

    return run;
  }

  async shutdown() {
    this.onIdle = undefined;
    this.followUpDispatcher = undefined;
    const active = [...this.runs.values()].filter(run => !run.finished);
    for (const run of active) {
      run.stopIntent = { kind: 'shutdown' };
      run.abortController.abort();
    }
    await Promise.all(active.map(run => run.promise));
  }

  stopRun(sessionId: string): boolean {
    this.suspend(sessionId, true);
    const run = this.runs.get(sessionId);
    this.steeringQueue.clear(sessionId);
    if (!run || run.finished) return false;
    run.stopIntent = { kind: 'user_stop' };
    try {
      this.broadcastQueue(sessionId);
    } finally {
      run.abortController.abort();
    }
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
    const start = Math.max(0, Math.trunc(fromIndex));
    for (const [i, event] of run.events.entries()) {
      const { lastId, offsets } = run.cursors[i];
      if (lastId < start) continue;
      if (event.type === 'tool_output_delta' && offsets) {
        const firstId = lastId - offsets.length + 1;
        listener({ ...event, chunk: event.chunk.slice(offsets[Math.max(0, start - firstId)]) }, lastId);
      } else {
        listener(event, lastId);
      }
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
