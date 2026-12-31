import { setTimeout as sleep } from 'node:timers/promises';
import type { CompletionPurpose } from './types.js';

// Compaction can recover locally on the first transport failure without waiting through backoff.
export function transportAttempts(purpose?: CompletionPurpose) {
  return purpose === 'compaction' ? 1 : DEFAULT_MAX_RETRY_ATTEMPTS;
}

function retryAfterMs(header: string | null, now = Date.now()) {
  const value = header?.trim();
  if (!value) return undefined;
  // Date.parse also accepts malformed delta-seconds such as "-1" as calendar dates.
  const delay = /^\d+(?:\.\d+)?$/.test(value) ? Number(value) * 1000
    : /[a-z]/i.test(value) ? Date.parse(value) - now : NaN;
  return Number.isFinite(delay) ? Math.max(0, delay) : undefined;
}

function bodyRetryAfterMs(body: string) {
  let data;
  try {
    data = JSON.parse(body);
  } catch {
    // Plain-text gateway responses are handled by the same message parser.
    data = body;
  }
  for (const source of [data?.error, data]) {
    for (const [value, unit] of [[source?.retry_after_ms, 1], [source?.retry_after, 1000]]) {
      if (typeof value !== 'number' && typeof value !== 'string') continue;
      const delay = Number(value) * unit;
      if (/^\d+(?:\.\d+)?$/.test(String(value).trim()) && Number.isFinite(delay)) return delay;
    }
  }
  for (const source of [data?.error, data]) {
    const message = typeof source === 'string' ? source : source?.message;
    if (typeof message !== 'string') continue;
    const match = /\b(?:retry\s+(?:after|in)|try\s+again\s+in)\s+(\d+(?:\.\d+)?)\s*(ms|milliseconds?|s|secs?|seconds?)\b/i.exec(message);
    if (match) {
      const delay = Number(match[1]) * (/^m/i.test(match[2]) ? 1 : 1000);
      if (Number.isFinite(delay)) return delay;
    }
  }
}

function errorCode(body: string) {
  let data;
  try {
    data = JSON.parse(body);
  } catch {
    // Proxies also send plain text and HTML. Keep those bodies intact.
    return undefined;
  }
  const error = data?.error ?? data;
  const code = error?.code ?? error?.type ?? error?.status ?? data?.code;
  return typeof code === 'string' || typeof code === 'number' ? code : undefined;
}

function contextOverflow(body: string) {
  // OpenAI codes, Anthropic prompt errors, Gemini input counts and local
  // engines (vLLM, Ollama) use different names for the same boundary.
  return /context[_ -](?:length|window|limit)(?:[_ -](?:exceeded|overflow|too (?:small|long)))|context[_ -]overflow/i.test(body)
    || /maximum context (?:length|window)|max_model_len|too many (?:input |prompt )?tokens/i.test(body)
    || /(?:prompt|input|request|sequence)(?: is)? too (?:long|large)|request[_ -]too[_ -]large|input[_ -]token[_ -]limit[_ -]exceeded/i.test(body)
    || /(?:input|prompt|token count|sequence length|context (?:length|window)).*(?:exceed|longer than|greater than|too large)/i.test(body)
    || /(?:exceed|larger than|longer than|greater than|does not fit).*(?:context|token limit|num_ctx)/i.test(body);
}

export class ProviderHttpError extends Error {
  readonly code?: string | number;
  readonly isContextOverflow: boolean;
  readonly isRateLimit: boolean;
  readonly retryExhausted: boolean;

  constructor(readonly status: number, readonly body: string, readonly retryAfterMs?: number, attempts = 1, retryExhausted = false) {
    const tries = attempts > 1 ? ` after ${attempts} attempts` : '';
    super(`Provider HTTP ${status}${tries}: ${body}`);
    this.name = 'ProviderHttpError';
    this.code = errorCode(body);
    this.isRateLimit = status === 429 || /rate[_ -]?limit(?:ed|[_ -](?:error|exceeded|reached))|RESOURCE_EXHAUSTED/i.test(body);
    this.isContextOverflow = status === 413 || (!this.isRateLimit && contextOverflow(body));
    this.retryExhausted = retryExhausted;
  }

  static async fromResponse(response: Response, attempts = 1, retryExhausted = false) {
    const delay = retryAfterMs(response.headers.get('retry-after'));
    const body = await response.text();
    return new ProviderHttpError(response.status, body, delay ?? bodyRetryAfterMs(body), attempts, retryExhausted);
  }
}

const retryable = new Set([408, 429, 500, 502, 503, 504, 529]);
const networkCodes = new Set([
  'ECONNRESET', 'ECONNREFUSED', 'EPIPE', 'ETIMEDOUT', 'EAI_AGAIN', 'ENETUNREACH', 'EHOSTUNREACH',
  'UND_ERR_SOCKET', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT', 'UND_ERR_ABORTED', 'ECONNABORTED', 'ENOTFOUND',
]);

export function transient(error: unknown) {
  const seen = new Set<object>();
  while (error && typeof error === 'object' && !seen.has(error)) {
    seen.add(error);
    if ('code' in error && networkCodes.has(String(error.code))) return true;
    error = 'cause' in error ? error.cause : undefined;
  }
  return false;
}

// Default transport retry ceiling: 5 total attempts (1 initial + 4 retries) with exponential backoff
// capped at 60s per interval (~5s, 10s, 20s, 40s) so 1-minute provider rate-limit/rollout windows self-heal.
export const DEFAULT_MAX_RETRY_ATTEMPTS = 5;
const MAX_BACKOFF_MS = 60_000;

function backoff(attempt: number) {
  return Math.min(MAX_BACKOFF_MS, 5_000 * 2 ** attempt) + Math.floor(Math.random() * 500);
}

export function retryDelayMs(attempt: number, header: string | null, now = Date.now()) {
  return retryAfterMs(header, now) ?? backoff(attempt);
}

async function waitForRetry(delay: number, signal: AbortSignal) {
  // Node converts delays above signed int32 milliseconds to 1 ms. Wait
  // in timer-sized chunks so even a long server deadline is respected.
  const maxTimerMs = 2 ** 31 - 1;
  try {
    do {
      const chunk = Math.min(Math.ceil(delay), maxTimerMs);
      await sleep(chunk, undefined, { signal });
      delay -= chunk;
    } while (delay > 0);
  } catch (error) {
    signal.throwIfAborted();
    throw error;
  }
}

/** Retry only before handing a response body to a consumer. A partial stream is never replayed.
 * The caller owns cancellation and any optional attempt or header deadline.
 */
export async function fetchWithRetry(
  url: string,
  init: RequestInit,
  outerSignal?: AbortSignal,
  maxAttempts = DEFAULT_MAX_RETRY_ATTEMPTS,
  timeoutMs?: number,
): Promise<Response> {
  const signal = AbortSignal.any([...(init.signal ? [init.signal] : []), ...(outerSignal ? [outerSignal] : [])]);
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    signal.throwIfAborted();
    const timeout = timeoutMs === undefined ? undefined : new AbortController();
    const timer = timeout && setTimeout(() => timeout.abort(new Error(`Provider request timed out (${timeoutMs}ms)`)), timeoutMs);
    let response: Response | undefined;
    try {
      // Keep the caller's signal connected to fetch even after the headers arrive.
      response = await fetch(url, { ...init, signal: timeout ? AbortSignal.any([signal, timeout.signal]) : signal });
    } catch (error) {
      signal.throwIfAborted();
      if (!timeout?.signal.aborted && !transient(error)) throw error;
      if (attempt === maxAttempts) {
        const detail = error instanceof Error ? error.message : String(error);
        const exhausted = new Error(`Provider request failed after ${attempt} attempts: ${detail}`, { cause: error });
        if (maxAttempts > 1) Object.assign(exhausted, { retryExhausted: true });
        throw exhausted;
      }
    } finally {
      clearTimeout(timer);
    }

    if (response?.ok) return response;
    const isFinalAttempt = attempt === maxAttempts;
    const failure = response && await ProviderHttpError.fromResponse(response, attempt, isFinalAttempt && maxAttempts > 1);
    if (failure && (failure.isContextOverflow || !retryable.has(failure.status) || isFinalAttempt)) {
      throw failure;
    }
    await waitForRetry(failure?.retryAfterMs ?? backoff(attempt - 1), signal);
  }
  throw new RangeError('maxAttempts must be positive');
}
