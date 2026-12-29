import { isIP } from 'node:net';
import { isPrivateIp, pinnedFetch } from '@harness/kernel';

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
    await res.body?.cancel();
    throw new Error('Remote HTTP ' + res.status);
  }
  return res;
}

async function* decoded(res: Response, limit: number) {
  if (!res.body) throw new Error('Empty response');
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      limit -= value.byteLength;
      if (limit < 0) throw new Error('Response size limit exceeded');
      yield decoder.decode(value, { stream: true });
    }
    yield decoder.decode();
  } finally {
    await reader.cancel();
    reader.releaseLock();
  }
}

export async function readJson<T>(res: Response, limit = 4 * 1024 * 1024): Promise<T> {
  let text = '';
  for await (const chunk of decoded(res, limit)) text += chunk;
  try { return JSON.parse(text) as T; } catch { throw new Error('Invalid JSON response'); }
}

export async function* rpcFrames<T>(res: Response): AsyncGenerator<T> {
  if (!res.headers.get('content-type')?.includes('text/event-stream')) {
    yield await readJson<T>(res);
    return;
  }
  let buffer = '';
  for await (const chunk of decoded(res, 16 * 1024 * 1024)) {
    buffer += chunk;
    let split;
    while ((split = /\r?\n\r?\n/.exec(buffer))) {
      const frame = buffer.slice(0, split.index);
      buffer = buffer.slice(split.index + split[0].length);
      const data = frame.split(/\r?\n/).filter(s => s.startsWith('data:'))
        .map(s => s.slice(5).trimStart()).join('\n');
      if (data) {
        let parsed: T;
        try { parsed = JSON.parse(data) as T; }
        catch { throw new Error('Invalid SSE response'); }
        yield parsed;
      }
    }
    if (buffer.length > 4 * 1024 * 1024) throw new Error('SSE frame too large');
  }
}
