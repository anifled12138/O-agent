// Guard against silent TCP half-open hangs on SSE streams (aligned with Codex stream_idle_timeout_ms = 300_000ms).
// Timer resets on every received byte; only fires if zero data arrives for 5 full minutes.
export const DEFAULT_STREAM_IDLE_TIMEOUT_MS = (() => {
  const env = Number(process.env.O_AGENT_STREAM_IDLE_TIMEOUT_MS);
  return Number.isSafeInteger(env) && env > 0 ? env : 300_000;
})();

/** Decode SSE across arbitrary UTF-8 and CRLF boundaries. A provider decides what counts as completion. */
async function* frames(res: Response, signal?: AbortSignal, idleTimeoutMs = DEFAULT_STREAM_IDLE_TIMEOUT_MS) {
  if (!res.body) throw new Error('Empty SSE stream');
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let pending = '';
  const readWithIdleGuard = async () => {
    if (!Number.isFinite(idleTimeoutMs) || idleTimeoutMs <= 0) return reader.read();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        reader.read(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            void reader.cancel().catch(() => {});
            reject(new Error(`Stream idle timeout: no data received for ${idleTimeoutMs}ms`));
          }, idleTimeoutMs);
          if (typeof timer.unref === 'function') timer.unref();
        }),
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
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
  } finally {
    await reader.cancel().catch(() => {});
  }
}

export function errorDetail(error: unknown): string {
  if (typeof error === 'string') return error;
  if (error && typeof error === 'object' && 'message' in error) return String(error.message);
  return JSON.stringify(error) ?? 'Unknown provider error';
}

export async function* events<T>(res: Response, provider: string, signal?: AbortSignal) {
  for await (const { event, data } of frames(res, signal)) {
    if (event === 'error') throw new Error(`${provider} SSE error: ${data}`);
    if (data.trim() === '[DONE]') {
      yield '[DONE]' as const;
      return;
    }
    let frame: Record<string, unknown>;
    try {
      frame = JSON.parse(data);
      if (!frame || typeof frame !== 'object' || Array.isArray(frame)) throw new Error('Expected JSON object');
    } catch (cause) {
      throw new Error(`Invalid ${provider} stream frame`, { cause });
    }
    frame.type ??= event;
    if (frame.error || frame.type === 'error') {
      throw new Error(`${provider} SSE error: ${errorDetail(frame.error ?? frame)}`);
    }
    yield frame as T;
  }
}
