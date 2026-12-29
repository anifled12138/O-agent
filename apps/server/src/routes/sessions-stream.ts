import type { Context } from 'hono';
import { streamSSE } from 'hono/streaming';
import type { ServerRouteContext } from './context.js';

/** Replay by event cursor, then follow the run. Disconnect only detaches this subscriber. */
export function streamSession(c: Context, ctx: ServerRouteContext, id: string, from = 0) {
  return streamSSE(c, async stream => {
    let writeQueue = Promise.resolve();
    let close!: () => void;
    const clientClosed = new Promise<void>(resolve => { close = resolve; });
    const sub = ctx.runManager.subscribe(id, (ev, idx) => {
      writeQueue = writeQueue
        .then(() => stream.writeSSE({ id: String(idx), event: ev.type, data: JSON.stringify(ev) }))
        .catch(error => {
          if (!stream.aborted) console.warn('Session stream disconnected', id, error);
          close();
        });
    }, from);
    stream.onAbort(close);
    try {
      if (sub.active) await Promise.race([sub.promise, clientClosed]);
    } finally {
      sub.unsubscribe();
      await writeQueue;
    }
  });
}
