import type { StreamEvent } from './agent-runner.js';

type EventListener = (event: StreamEvent, index: number) => void;

interface ActiveRun {
  sessionId: string;
  abortController: AbortController;
  events: StreamEvent[];
  subscribers: Set<EventListener>;
  finished: boolean;
  startedAt: string;
  promise: Promise<void>;
}

/**
 * Detached Server-Side Run Manager with Event Replay.
 * Agent turns run independently of any single browser SSE connection:
 * - Closing the browser / switching apps does NOT cancel long-horizon tasks.
 * - Reconnecting clients subscribe via GET /api/v2/sessions/:id/stream and replay missed events.
 * - Only an explicit stop() call aborts the run.
 */
export class ActiveRunManager {
  private readonly runs = new Map<string, ActiveRun>();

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

  startRun(
    sessionId: string,
    executor: (ctx: { signal: AbortSignal; emit: (ev: StreamEvent) => void }) => Promise<void>,
  ): ActiveRun {
    const existing = this.runs.get(sessionId);
    if (existing && !existing.finished) {
      throw new Error('该会话当前已有正在执行的任务，请等待完成或先点击停止');
    }

    const abortController = new AbortController();
    const run: ActiveRun = {
      sessionId,
      abortController,
      events: [],
      subscribers: new Set(),
      finished: false,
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

    run.promise = executor({ signal: abortController.signal, emit })
      .catch(() => {
        // Error event already emitted by agent-runner
      })
      .finally(() => {
        run.finished = true;
        // Keep finished buffer briefly (30s) so rapid reconnects still get the final `done` frame
        setTimeout(() => {
          if (this.runs.get(sessionId) === run) {
            this.runs.delete(sessionId);
          }
        }, 30_000);
      });

    this.runs.set(sessionId, run);
    return run;
  }

  stopRun(sessionId: string): boolean {
    const run = this.runs.get(sessionId);
    if (!run || run.finished) return false;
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
