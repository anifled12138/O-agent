import { setTimeout as sleep } from 'node:timers/promises';

export class ProviderHttpError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

const retryable = new Set([408, 429, 500, 502, 503, 504, 529]);
const networkCodes = new Set([
  'ECONNRESET', 'ECONNREFUSED', 'EPIPE', 'ETIMEDOUT', 'EAI_AGAIN', 'ENETUNREACH', 'EHOSTUNREACH',
  'UND_ERR_SOCKET', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT',
]);

function transient(error: unknown) {
  if (!(error instanceof Error)) return false;
  const cause = error.cause ?? error;
  return cause instanceof Error && 'code' in cause && networkCodes.has(String(cause.code));
}

export function retryDelayMs(attempt: number, header: string | null, now = Date.now()) {
  const value = header?.trim();
  if (value) {
    // Date.parse also accepts malformed delta-seconds such as "-1" as calendar dates.
    const delay = /^\d+(?:\.\d+)?$/.test(value) ? Number(value) * 1000
      : /[a-z]/i.test(value) ? Date.parse(value) - now : NaN;
    if (Number.isFinite(delay)) return Math.min(15_000, Math.max(0, delay));
  }
  return Math.min(10_000, 800 * 2 ** attempt + Math.floor(Math.random() * 300));
}

/** Retry only before handing a response body to a consumer. A partial stream is never replayed. */
export async function fetchWithRetry(
  url: string,
  init: RequestInit,
  outerSignal?: AbortSignal,
  maxAttempts = 3,
  timeoutMs = 120_000,
): Promise<Response> {
  const signal = AbortSignal.any([...(init.signal ? [init.signal] : []), ...(outerSignal ? [outerSignal] : [])]);
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    signal.throwIfAborted();
    const timeout = new AbortController();
    const timer = setTimeout(() => timeout.abort(new Error(`Provider request timed out (${timeoutMs}ms)`)), timeoutMs);
    let response: Response | undefined;
    try {
      // Keep the caller's signal connected to fetch even after the headers arrive.
      response = await fetch(url, { ...init, signal: AbortSignal.any([signal, timeout.signal]) });
    } catch (error) {
      signal.throwIfAborted();
      if (!timeout.signal.aborted && !transient(error)) throw error;
      if (attempt === maxAttempts) {
        const detail = error instanceof Error ? error.message : String(error);
        throw new Error(`Provider request failed after ${attempt} attempts: ${detail}`, { cause: error });
      }
    } finally {
      clearTimeout(timer);
    }

    if (response?.ok) return response;
    if (response && (!retryable.has(response.status) || attempt === maxAttempts)) {
      const detail = (await response.text()).slice(0, 400);
      const tries = attempt > 1 ? ` after ${attempt} attempts` : '';
      throw new ProviderHttpError(response.status, `Provider HTTP ${response.status}${tries}: ${detail}`);
    }
    const delay = retryDelayMs(attempt - 1, response?.headers.get('retry-after') ?? null);
    await response?.body?.cancel();
    try {
      await sleep(delay, undefined, { signal });
    } catch (error) {
      signal.throwIfAborted();
      throw error;
    }
  }
  throw new RangeError('maxAttempts must be positive');
}
