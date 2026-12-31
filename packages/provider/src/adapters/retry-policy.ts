import { requestSecrets, safeDetail } from './error-detail.js';
import { setTimeout as sleep } from 'node:timers/promises';
import type { CompletionPurpose } from './types.js';

// Compaction can recover locally on the first transport failure without waiting through backoff.
export function transportAttempts(purpose?: CompletionPurpose) {
  return purpose === 'compaction' ? 1 : DEFAULT_MAX_RETRY_ATTEMPTS;
}

function retryAfterMs(header: string | null, now = Date.now()) {
  const value = header?.trim();
  if (!value) return undefined;
  if (/^\d+$/.test(value)) {
    const ms = Number(value) * 1000;
    return Number.isFinite(ms) ? ms : undefined;
  }

  // RFC 9110 sections 5.6.7 and 10.2.3. Normalize obsolete wire formats
  // to IMF-fixdate, then round-trip to reject Date.parse calendar rollovers.
  let canonical = value;
  const old = /^(Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday), (\d{2})-([A-Z][a-z]{2})-(\d{2}) (\d\d:\d\d:\d\d) GMT$/.exec(value);
  const ascii = /^(\w{3}) (\w{3}) ([ \d]\d) (\d\d:\d\d:\d\d) (\d{4})$/.exec(value);
  if (old) {
    // Two-digit RFC 850 years more than 50 years ahead refer to the previous century.
    const cutoff = new Date(now);
    cutoff.setUTCFullYear(cutoff.getUTCFullYear() + 50);
    let year = Math.floor(cutoff.getUTCFullYear() / 100) * 100 + Number(old[4]);
    const format = () => old[1].slice(0, 3) + ', ' + old[2] + ' ' + old[3] + ' ' + year + ' ' + old[5] + ' GMT';
    if (Date.parse(format()) > cutoff.getTime()) year -= 100;
    canonical = format();
  } else if (ascii) {
    canonical = ascii[1] + ', ' + ascii[3].replace(' ', '0') + ' ' + ascii[2] + ' ' + ascii[5] + ' ' + ascii[4] + ' GMT';
  }
  const date = new Date(canonical);
  return date.getTime() > now && date.toUTCString() === canonical ? date.getTime() - now : undefined;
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
    const match = /\b(?:retry\s+(?:after|in)|try\s+again\s+in)\s+(\d+(?:\.\d+)?)\s*(?:(ms|milliseconds?)|(m|mins?|minutes?)(?:\s*(\d+(?:\.\d+)?)\s*(?:s|secs?|seconds?))?|s|secs?|seconds?)\b/i.exec(message);
    if (match) {
      const [, amount, milliseconds, minutes, seconds] = match;
      const value = Number(amount);
      const delay = milliseconds ? value : (minutes ? value * 60 + Number(seconds ?? 0) : value) * 1000;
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

  constructor(readonly status: number, readonly body: string, readonly retryAfterMs?: number, attempts = 1,
    retryExhausted = false, secrets: string[] = []) {
    const tries = attempts > 1 ? ` after ${attempts} attempts` : '';
    const raw = body;
    body = safeDetail(raw, secrets);
    super(`Provider HTTP ${status}${tries}: ${body}`);
    this.name = 'ProviderHttpError';
    this.code = errorCode(body);
    this.isRateLimit = status === 429 || /rate[_ -]?limit(?:ed|[_ -](?:error|exceeded|reached))|RESOURCE_EXHAUSTED/i.test(raw);
    this.isContextOverflow = status === 413 || (!this.isRateLimit && contextOverflow(raw));
    this.retryExhausted = retryExhausted;
  }

  static async fromResponse(response: Response, attempts = 1, retryExhausted = false, secrets: string[] = []) {
    const delay = retryAfterMs(response.headers.get('retry-after'));
    const body = await response.text();
    return new ProviderHttpError(response.status, body, delay ?? bodyRetryAfterMs(body), attempts, retryExhausted, secrets);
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
    if (error instanceof TypeError && error.message === 'fetch failed' && !error.cause) return true;
    if ('retryable' in error && error.retryable === true) return true;
    if ('code' in error && networkCodes.has(String(error.code))) return true;
    error = 'cause' in error ? error.cause : undefined;
  }
  return false;
}

// Default transport retry ceiling: 5 total attempts (1 initial + 4 retries) with exponential backoff
// capped at 60s per interval (~5s, 10s, 20s, 40s) so 1-minute provider rate-limit/rollout windows self-heal.
export const DEFAULT_MAX_RETRY_ATTEMPTS = 5;
const MAX_BACKOFF_MS = 60_000;

function backoff(attempt: number, floor = 0) {
  const jittered = Math.min(MAX_BACKOFF_MS, 5_000 * 2 ** attempt) + Math.floor(Math.random() * 500);
  return Math.max(floor, jittered);
}

export function retryDelayMs(attempt: number, header: string | null, now = Date.now()) {
  return backoff(attempt, retryAfterMs(header, now));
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
 * Callers can lower the five-attempt production ceiling and cancel any wait.
 */
export async function fetchWithRetry(
  url: string,
  init: RequestInit,
  outerSignal?: AbortSignal,
  maxAttempts = DEFAULT_MAX_RETRY_ATTEMPTS,
  timeoutMs?: number,
): Promise<Response> {
  maxAttempts = Math.min(maxAttempts, DEFAULT_MAX_RETRY_ATTEMPTS);
  const secrets = requestSecrets(init.headers);
  const signal = AbortSignal.any([...(init.signal ? [init.signal] : []), ...(outerSignal ? [outerSignal] : [])]);
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    signal.throwIfAborted();
    const timeout = timeoutMs === undefined ? undefined : new AbortController();
    const timer = timeout && setTimeout(() => timeout.abort(new Error(`Provider request timed out (${timeoutMs}ms)`)), timeoutMs);
    timer?.unref?.();
    let response: Response | undefined;
    try {
      // Keep the caller's signal connected to fetch even after the headers arrive.
      response = await fetch(url, { ...init, signal: timeout ? AbortSignal.any([signal, timeout.signal]) : signal });
    } catch (error) {
      signal.throwIfAborted();
      const raw = error instanceof Error ? error.message : String(error);
      const detail = safeDetail(raw, secrets);
      if (!timeout?.signal.aborted && !transient(error)) {
        throw detail === raw ? error : new Error('Provider request failed: ' + detail);
      }
      if (attempt === maxAttempts) {
        const exhausted = new Error(`Provider network error after ${attempt} attempts: ${detail}`);
        if (maxAttempts > 1) Object.assign(exhausted, { retryExhausted: true });
        throw exhausted;
      }
    } finally {
      clearTimeout(timer);
    }

    if (response?.ok) return response;
    const isFinalAttempt = attempt === maxAttempts;
    const failure = response && await ProviderHttpError.fromResponse(response, attempt, isFinalAttempt && maxAttempts > 1, secrets);
    if (failure && (failure.isContextOverflow || !retryable.has(failure.status) || isFinalAttempt)) {
      throw failure;
    }
    await waitForRetry(backoff(attempt - 1, failure?.retryAfterMs), signal);
  }
  throw new RangeError('maxAttempts must be positive');
}
