import { safeDetail } from './error-detail.js';

// The runtime classifies "Interrupted ... stream" as transient_network.
// Recovery belongs to the runtime once deltas may have reached a caller.
export class StreamInterruptedError extends Error {
  readonly retryable = true;

  constructor(provider: string, detail: string) {
    super('Interrupted ' + provider + ' stream: ' + detail);
    this.name = 'StreamInterruptedError';
  }
}

// Guard against silent TCP half-open hangs on SSE streams (aligned with Codex stream_idle_timeout_ms = 300_000ms).
// Timer resets on every received byte; only fires if zero data arrives for 5 full minutes.
export const DEFAULT_STREAM_IDLE_TIMEOUT_MS = (() => {
  const env = Number(process.env.O_AGENT_STREAM_IDLE_TIMEOUT_MS);
  return Number.isSafeInteger(env) && env > 0 ? env : 300_000;
})();

/** Decode SSE across arbitrary UTF-8 and CRLF boundaries. A provider decides what counts as completion. */
async function* frames(res: Response, provider: string, signal?: AbortSignal, idleTimeoutMs = DEFAULT_STREAM_IDLE_TIMEOUT_MS) {
  if (!res.body) throw new StreamInterruptedError(provider, 'Empty SSE stream');
  const reader = res.body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let pending = '';
  let cancelledOnAbort = false;
  const readWithIdleGuard = async () => {
    signal?.throwIfAborted();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let onAbort: (() => void) | undefined;
    try {
      const guard = new Promise<never>((_, reject) => {
        if (signal) {
          onAbort = () => {
            // Reject first because cancel can resolve the pending read as EOF.
            reject(signal.reason === undefined ? new DOMException('Aborted', 'AbortError') : signal.reason);
            cancelledOnAbort = true;
            void reader.cancel(signal.reason).catch(() => {});
          };
          signal.addEventListener('abort', onAbort, { once: true });
        }
        if (Number.isFinite(idleTimeoutMs) && idleTimeoutMs > 0) {
          timer = setTimeout(() => {
            reject(new StreamInterruptedError(provider, `Stream idle timeout: no data received for ${idleTimeoutMs}ms`));
          }, idleTimeoutMs);
          if (typeof timer.unref === 'function') timer.unref();
        }
      });
      return await Promise.race([guard, reader.read()]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      if (onAbort) signal?.removeEventListener('abort', onAbort);
    }
  };
  try {
    while (true) {
      const { value, done } = await readWithIdleGuard();
      pending += decoder.decode(value, { stream: !done });
      const batch = pending.split(/\r?\n\r?\n/);
      pending = done ? '' : batch.pop()!;
      for (const frame of batch) {
        signal?.throwIfAborted();
        const lines = frame.split(/\r?\n/);
        const event = lines.find(line => line.startsWith('event:'))?.slice(6).trim();
        const data = lines.filter(line => line.startsWith('data:')).map(line => line.slice(5).trimStart()).join('\n');
        if (data || event === 'error') yield { event, data };
      }
      if (done) return;
    }
  } catch (error) {
    signal?.throwIfAborted();
    if (error instanceof StreamInterruptedError) throw error;
    throw new StreamInterruptedError(provider, 'SSE read or UTF-8 decoding failed');
  } finally {
    if (!cancelledOnAbort) await reader.cancel().catch(() => {});
  }
}

export function errorDetail(error: unknown, apiKey?: string): string {
  return safeDetail(rawDetail(error), apiKey ? [apiKey] : []);
}

function rawDetail(error: unknown): string {
  if (typeof error === 'string') return error;
  if (error && typeof error === 'object' && 'message' in error) return String(error.message);
  return JSON.stringify(error) ?? 'Unknown provider error';
}

export async function* events<T>(res: Response, provider: string, signal?: AbortSignal, apiKey?: string) {
  for await (const { event, data } of frames(res, provider, signal)) {
    if (event === 'error') throw new Error(`${provider} SSE error: ${errorDetail(data, apiKey)}`);
    if (data.trim() === '[DONE]') {
      yield '[DONE]' as const;
      return;
    }
    let frame: Record<string, unknown>;
    try {
      frame = JSON.parse(data);
      if (!frame || typeof frame !== 'object' || Array.isArray(frame)) throw new Error('Expected JSON object');
    } catch {
      throw new StreamInterruptedError(provider, `Invalid ${provider} stream frame`);
    }
    frame.type ??= event;
    if (frame.error || frame.type === 'error') {
      throw new Error(`${provider} SSE error: ${errorDetail(frame.error ?? frame, apiKey)}`);
    }
    yield frame as T;
  }
}
