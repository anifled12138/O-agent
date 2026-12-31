import { isIP } from 'node:net';
import { isPrivateIp, pinnedFetch } from '@harness/kernel';
import { FrameError, parseSse } from './streaming.js';

export function endpoint(raw: string, localMcp = false): URL {
  if (typeof raw !== 'string' || raw.length > 8192) throw new Error('Invalid endpoint');
  let url: URL;
  try { url = new URL(raw); } catch { throw new Error('Invalid endpoint'); }
  if (url.username || url.password || url.hash || url.search || !url.hostname)
    throw new Error('Use a URL without credentials, query or fragment');
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (host === '127.0.0.1' || host === '::1') {
    const allowed = (process.env.O_AGENT_LOOPBACK_ORIGINS ?? '').split(',').map(x => x.trim());
    if ((localMcp || allowed.includes(url.origin)) && ['http:', 'https:'].includes(url.protocol)) return url;
  }
  if (url.protocol !== 'https:' || /(^|\.)localhost\.?$/i.test(host) || (isIP(host) && isPrivateIp(host)))
    throw new Error('Only public HTTPS endpoints are allowed');
  return url;
}

// Only literal, operator-authorized loopback origins bypass the kernel DNS pin.
export async function requestEndpoint(raw: string, options: {
  method: 'GET' | 'POST'; headers?: Record<string, string>; body?: string; signal: AbortSignal;
}, localMcp = false, accepted: readonly number[] = []) {
  const url = endpoint(raw, localMcp);
  const init = { ...options, redirect: 'error' as const };
  const res = ['127.0.0.1', '[::1]'].includes(url.hostname)
    ? await fetch(url, init) : await pinnedFetch(url, init);
  if (!res.ok && !accepted.includes(res.status)) {
    const token = new Headers(options.headers).get('authorization')?.replace(/^Bearer /i, '');
    let body: { error?: unknown } | undefined;
    try { body = await readJson(res, undefined, options.signal); }
    catch {
      options.signal.throwIfAborted();
      throw new PeerError('Remote HTTP ' + res.status, res.status);
    }
    throw peerError(body?.error ?? body, token, res.status);
  }
  return res;
}

export class PeerError extends Error {
  constructor(message: string, readonly status?: number, readonly code?: number, readonly data?: unknown) {
    super(message);
    this.name = 'PeerError';
  }
}

export function peerError(error: unknown, token?: string, status?: number) {
  const detail = error as { message?: unknown; code?: number; data?: unknown } | undefined;
  const clean = (value: string) => (token ? value.replaceAll(token, '[redacted]') : value)
    .replace(/Bearer\s+\S+/gi, 'Bearer [redacted]')
    .replace(/((?:password|secret|token|api[_-]?key)\s*[:=]\s*)\S+/gi, '$1[redacted]');
  const redact = (value: unknown): unknown => {
    if (typeof value === 'string') return clean(value);
    if (Array.isArray(value)) return value.map(redact);
    if (!value || typeof value !== 'object') return value;
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [clean(key),
      /authorization|cookie|password|secret|token|api[_-]?key/i.test(key) ? '[redacted]' : redact(item)]));
  };
  const fallback = status ? 'Remote HTTP ' + status : 'Invalid A2A error';
  return new PeerError(typeof detail?.message === 'string' ? clean(detail.message) : fallback,
    status, Number.isInteger(detail?.code) ? detail?.code : undefined, redact(detail?.data));
}

async function* decoded(res: Response, limit?: number, signal?: AbortSignal) {
  if (!res.body) throw new FrameError('Empty response');
  const reader = res.body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  const decode = (bytes?: Uint8Array) => {
    try { return decoder.decode(bytes, { stream: bytes !== undefined }); }
    catch { throw new FrameError('Invalid UTF-8 response'); }
  };
  let cancel: Promise<void> | undefined;
  const abort = () => { cancel = reader.cancel(signal?.reason); };
  try {
    for (;;) {
      signal?.throwIfAborted();
      signal?.addEventListener('abort', abort, { once: true });
      const { done, value } = await reader.read();
      signal?.removeEventListener('abort', abort);
      signal?.throwIfAborted();
      if (done) break;
      if (limit !== undefined && (limit -= value.byteLength) < 0)
        throw new FrameError('Response size limit exceeded');
      yield decode(value);
    }
    yield decode();
  } finally {
    signal?.removeEventListener('abort', abort);
    try { await (cancel ?? reader.cancel()); }
    finally { reader.releaseLock(); }
  }
}

export async function readJson<T>(res: Response, limit?: number, signal?: AbortSignal): Promise<T> {
  let text = '';
  for await (const chunk of decoded(res, limit, signal)) text += chunk;
  try { return JSON.parse(text) as T; } catch { throw new FrameError('Invalid JSON response'); }
}

export async function* rpcFrames<T>(res: Response, signal?: AbortSignal): AsyncGenerator<T> {
  if (res.headers.get('content-type')?.toLowerCase().includes('text/event-stream')) {
    yield* parseSse<T>(decoded(res, undefined, signal), signal);
  } else {
    yield await readJson<T>(res, undefined, signal);
  }
}
