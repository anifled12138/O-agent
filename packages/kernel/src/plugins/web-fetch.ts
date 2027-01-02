import http from 'node:http';
import https from 'node:https';
import { Readable, Transform, pipeline } from 'node:stream';
import { createBrotliDecompress, createGunzip, createInflate } from 'node:zlib';

// Resolve and validate once per socket. Connect by literal address, retaining original TLS identity.
export async function pinnedFetch(
  url: URL,
  init: {
    method: string;
    headers?: Record<string, string>;
    body?: string;
    signal: AbortSignal;
    redirect: 'manual' | 'error';
    runtimeKind?: 'local' | 'cloud';
  },
) {
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password)
    throw new Error('Invalid target');
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (!/^(GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS)$/i.test(init.method))
    throw new Error('Unsupported HTTP method');
  const records = await dns.lookup(host, { all: true });
  if (!records.length || records.some((r) => blockedAddress(host, r.address, init.runtimeKind)))
    throw new Error('Blocked non-public address');
  init.signal.throwIfAborted();
  const headers = new Headers(init.headers);
  headers.set('host', url.host);
  headers.set('accept-encoding', 'gzip, deflate, br');
  for (const key of ['transfer-encoding', 'connection', 'content-length', 'upgrade', 'proxy-authorization'])
    headers.delete(key);
  if (init.body) headers.set('content-length', String(Buffer.byteLength(init.body)));
  const secure = url.protocol === 'https:';
  for (const [index, { address }] of records.entries()) {
    init.signal.throwIfAborted();
    let received = false;
    let connected = false;
    try {
      return await new Promise<Response>((resolve, reject) => {
    const req = (secure ? https : http).request(
      {
        hostname: address,
        port: url.port || (secure ? 443 : 80),
        servername: net.isIP(host) ? undefined : host,
        agent: false,
        path: url.pathname + url.search,
        method: init.method,
        signal: init.signal,
        headers: Object.fromEntries(headers.entries()),
      },
      (res) => {
        received = true;
        const status = res.statusCode ?? 500;
        if (status >= 300 && status < 400 && init.redirect === 'error') {
          res.destroy();
          reject(new Error('Redirect blocked'));
          return;
        }
        const empty = [204, 205, 304].includes(status) || init.method === 'HEAD';
        if (empty) res.resume();
        const out = new Headers();
        for (const [k, v] of Object.entries(res.headers)) if (v) out.set(k, String(v));
        let source: Readable = res;
        const encoding = out.get('content-encoding')?.trim().toLowerCase();
        if (!empty && encoding && encoding !== 'identity') {
          const unzip = encoding === 'gzip' || encoding === 'x-gzip' ? createGunzip()
            : encoding === 'deflate' ? createInflate()
            : encoding === 'br' ? createBrotliDecompress()
            : null;
          if (!unzip) {
            res.destroy();
            reject(new Error('Unsupported Content-Encoding: ' + encoding));
            return;
          }
          let bytes = 0;
          const guard = new Transform({
            transform(chunk, _encoding, done) {
              bytes += chunk.length;
              if (bytes > responseBudget) done(new Error('Decompressed body exceeds memory policy'));
              else done(null, chunk);
            },
          });
          pipeline(res, unzip, guard, error => { if (error) guard.destroy(error); });
          source = guard;
          out.delete('content-encoding');
          out.delete('content-length');
        }
        resolve(
          new Response(
            empty ? null : (Readable.toWeb(source) as unknown as ConstructorParameters<typeof Response>[0]),
            { status, headers: out },
          ),
        );
      },
    );
    req.on('socket', socket => socket.once('connect', () => { connected = true; }));
    req.on('error', reject);
    req.end(init.body);
      });
    } catch (error) {
      init.signal.throwIfAborted();
      // Never replay a potentially delivered write or retry a policy denial.
      if (received || (connected && !/^(GET|HEAD)$/i.test(init.method))
        || index === records.length - 1) throw error;
    }
  }
  throw new Error('No reachable public address');
}
import dns from 'node:dns/promises';
import net from 'node:net';
import type { CapabilityExecutionContext, KernelPlugin } from '../microkernel.js';
import { makeCoreContract, coreMemoryMb, inlineBudget } from './shared.js';

export type WebFetchMode = 'auto' | 'deepseek' | 'direct';

export interface WebFetchConfig {
  mode: WebFetchMode;
  runtimeKind?: 'local' | 'cloud';
  deepseekApiKey?: string;
  deepseekBaseUrl?: string;
}

export const DEEPSEEK_FETCH_URL = 'https://api.deepseek.com/v1/tools/fetch';
// Apply the tool manifest's heap quota to untrusted decoded bodies (including compression bombs).
const responseBudget = coreMemoryMb * 1024 ** 2;
// Existing web tool timeout contract, shared across all attempts.
export const webTimeoutMs = 20_000;
// SSRF policy bounds redirect chains even across distinct origins.
const MAX_REDIRECTS = 5;

function isPrivateIpv4(ip: string): boolean {
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some((p) => Number.isNaN(p) || p < 0 || p > 255)) return true;
  const [a, b] = parts;
  if (a === 10 || a === 127 || a === 0) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if ((a === 198 && (b === 18 || b === 19)) || (a === 192 && b === 0)) return true;
  if (a >= 224) return true; // Multicast / reserved
  return false;
}

export function isPrivateIp(rawIp: string): boolean {
  const ip = rawIp
    .trim()
    .replace(/^\[|\]$/g, '')
    .toLowerCase();
  if (net.isIPv4(ip)) return isPrivateIpv4(ip);
  if (net.isIPv6(ip)) {
    if (ip === '::1' || ip === '::' || ip.startsWith('fc') || ip.startsWith('fd')) return true;
    // fe80::/10 (fe80..febf)
    if (/^fe[89ab][0-9a-f]:/.test(ip)) return true;
    // IPv4-mapped IPv6 dotted form ::ffff:a.b.c.d
    const dottedMapped = ip.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
    if (dottedMapped) return isPrivateIpv4(dottedMapped[1]);
    // IPv4-mapped IPv6 hex form ::ffff:7f00:1
    const hexMapped = ip.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
    if (hexMapped) {
      const hi = parseInt(hexMapped[1], 16);
      const lo = parseInt(hexMapped[2], 16);
      return isPrivateIpv4(`${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`);
    }
    return !/^[23][0-9a-f]{3}:/.test(ip) || /^2002:|^2001:(?:0*:|db8:|[12][0-9a-f]:)/.test(ip);
  }
  return true;
}

function createWebDecoder(charset?: string) {
  try {
    return new TextDecoder(charset || 'utf-8');
  } catch (error) {
    if (!(error instanceof RangeError)) throw error;
    return new TextDecoder('utf-8');
  }
}

export async function readWebText(res: Response) {
  if (!res.body) return '';
  const charset = /charset\s*=\s*["']?([^\s;"']+)/i.exec(res.headers.get('content-type') ?? '')?.[1];
  const reader = res.body.getReader();
  let total = 0, text = '';
  try {
    const decoder = createWebDecoder(charset);
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > responseBudget) throw new Error('Response exceeds memory policy');
      text += decoder.decode(value, { stream: true });
    }
    return text + decoder.decode();
  } catch (error) {
    await reader.cancel(error);
    throw error;
  } finally {
    reader.releaseLock();
  }
}

function explicitLoopback(host: string) {
  return ['localhost', '127.0.0.1', '::1'].includes(host);
}

function blockedAddress(host: string, address: string, runtimeKind = 'cloud') {
  return isPrivateIp(address) && !(runtimeKind === 'local' && explicitLoopback(host) &&
    ['127.0.0.1', '::1'].includes(address));
}

export async function assertPublicUrl(rawUrl: string, runtimeKind: 'local' | 'cloud' = 'cloud'): Promise<URL> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error('无效的 URL 格式');
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error('仅允许访问 http/https 协议的公开网页');
  }
  if (parsed.username || parsed.password) {
    throw new Error('URL 中不允许包含认证凭据');
  }
  const host = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase().replace(/\.$/, '');
  if ((host === 'localhost' && runtimeKind !== 'local') || host.endsWith('.localhost') || host.endsWith('.local')) {
    throw new Error(`安全拦截：禁止访问本地/内网主机 ${host}`);
  }
  if (net.isIP(host)) {
    if (blockedAddress(host, host, runtimeKind)) throw new Error(`安全拦截：禁止访问内网 IP ${host}`);
    return parsed;
  }
  let addrs: Array<{ address: string }>;
  try {
    addrs = await dns.lookup(host, { all: true });
  } catch {
    throw new Error(`安全拦截：无法解析目标域名 ${host}`);
  }
  if (addrs.length === 0) {
    throw new Error(`安全拦截：目标域名 ${host} 无可用解析记录`);
  }
  for (const a of addrs) {
    if (blockedAddress(host, a.address, runtimeKind)) {
      throw new Error(`安全拦截：域名 ${host} 解析到私有地址 ${a.address}`);
    }
  }
  return parsed;
}

const namedEntities: Record<string, string> = {
  nbsp: ' ', amp: '&', lt: '<', gt: '>', quot: '"', apos: "'",
};

function decodeHtmlEntities(text: string): string {
  return text.replace(/&(nbsp|amp|lt|gt|quot|apos|#(\d+)|#x([0-9a-f]+));/gi,
    (match, name: string, decimal?: string, hex?: string) => {
      if (!name.startsWith('#')) return namedEntities[name.toLowerCase()];
      const point = hex ? Number.parseInt(hex, 16) : Number(decimal);
      // String.fromCodePoint accepts surrogates, but they are not Unicode scalar values.
      if (point > 0x10ffff || (point >= 0xd800 && point <= 0xdfff)) return match;
      return String.fromCodePoint(point);
    });
}

export function htmlToReadableText(html: string): { title: string; text: string } {
  const titleMatch = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  const title = decodeHtmlEntities(titleMatch?.[1] ?? '').replace(/\s+/g, ' ').trim();
  const body = html
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, ' ')
    .replace(/<noscript\b[^>]*>[\s\S]*?<\/noscript>/gi, ' ')
    .replace(/<\/(p|div|li|h[1-6]|tr|br|section|article)>/gi, '\n')
    .replace(/<(?:br|hr)\s*\/?>/gi, '\n')
    .replace(/<[^>]+>/g, ' ');
  const cleaned = decodeHtmlEntities(body)
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return { title, text: cleaned };
}

async function fetchViaDeepSeek(
  targetUrl: string,
  apiKey: string,
  endpoint = DEEPSEEK_FETCH_URL,
  signal: AbortSignal,
) {
    const res = await fetch(endpoint, {
      method: 'POST',
      redirect: 'error',
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({ url: targetUrl }),
      signal,
    });
    const buf = await readWebText(res);
    if (!res.ok) {
      let detail = '';
      try {
        const errJson = JSON.parse(buf) as { error?: { message?: string } };
        detail = errJson.error?.message ? `（${errJson.error.message}）` : '';
      } catch {
        // ignore
      }
      throw new Error(`DeepSeek Fetch 返回 HTTP ${res.status}${detail}`);
    }
    const parsed = JSON.parse(buf) as { title?: string; content?: string };
    const content = String(parsed.content ?? '');
    return {
      url: targetUrl,
      status: 200,
      provider: 'DeepSeek Fetch',
      contentType: 'text/markdown',
      title: String(parsed.title ?? '').trim(),
      content,
    };
}

async function fetchDirect(parsed: URL, signal: AbortSignal, runtimeKind: 'local' | 'cloud' = 'cloud') {
    let currentUrl = parsed;
    let res: Response | null = null;
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      res = await pinnedFetch(currentUrl, {
        method: 'GET',
        headers: {
          Accept: 'text/html,application/json,text/plain;q=0.9,*/*;q=0.8',
          'User-Agent': 'O-Agent/1.0',
        },
        redirect: 'manual',
        runtimeKind,
        signal,
      });
      if (res.status >= 300 && res.status < 400) {
        await res.body?.cancel();
        if (hop === MAX_REDIRECTS) throw new Error(`网页重定向次数超过 ${MAX_REDIRECTS} 次上限`);
        const loc = res.headers.get('location');
        if (!loc) throw new Error('网页重定向缺少 Location');
        const nextUrl = new URL(loc, currentUrl);
        currentUrl = await assertPublicUrl(nextUrl.toString(), runtimeKind);
        continue;
      }
      break;
    }
    if (!res) throw new Error('网页请求未能完成');
    if (!res.ok) {
      await res.body?.cancel();
      throw new Error(`网页请求返回 HTTP ${res.status}`);
    }
    const rawText = await readWebText(res);
    const contentType = res.headers.get('content-type') ?? '';
    let title = '';
    let content = rawText;
    if (contentType.includes('text/html') || /^\s*<!doctype html|^\s*<html/i.test(rawText)) {
      const extracted = htmlToReadableText(rawText);
      title = extracted.title;
      content = extracted.text;
    }
    return {
      url: currentUrl.toString(),
      status: res.status,
      provider: 'Direct Fetch',
      contentType,
      title,
      content,
    };
}

/**
 * Built-in Replaceable Substrate Plugin: `core:web-fetch`
 * Supports DeepSeek Fetch API (clean Markdown, shared API Key) + SSRF-safe direct fetch fallback.
 */
export function createWebFetchPlugin(getConfig?: () => WebFetchConfig): KernelPlugin {
  const pluginId = 'core:web-fetch';
  return {
    id: pluginId,
    name: '网页正文抓取',
    setup(kernel, scope) {
      kernel.registerScopedCapability(
        scope,
        buildWebFetchContract(),
        (args, ctx) => executeWebFetch(args, ctx, getConfig),
      );
    },
  };
}

export function buildWebFetchContract() {
  const pluginId = 'core:web-fetch';
  return makeCoreContract({
          id: 'core.web_fetch',
          name: 'web_fetch',
          pluginId,
          effectClass: 'read_only',
          description:
            `抓取公网正文或 JSON。支持 DeepSeek 和直连回退。直连逐跳验址，最多 ${MAX_REDIRECTS} 次重定向。`,
          inputSchema: {
            type: 'object',
            properties: {
              url: { type: 'string', description: '要读取的公开 http/https 网址' },
              maxChars: { type: 'integer', description: '内联预算内的预览字符数，超长另存全文' },
            },
            required: ['url'],
          },
          timeoutMs: webTimeoutMs,
        });
}

export async function executeWebFetch(args: Record<string, unknown>, ctx: CapabilityExecutionContext, getConfig?: () => WebFetchConfig) {

          const timeout = AbortSignal.timeout(webTimeoutMs);
          const signal = ctx.signal ? AbortSignal.any([ctx.signal, timeout]) : timeout;
          const cfg: WebFetchConfig = getConfig?.() ?? { mode: 'direct' };
          const parsed = await assertPublicUrl(String(args.url ?? '').trim(), cfg.runtimeKind);
          const loopback = explicitLoopback(parsed.hostname.replace(/^\[|\]$/g, ''));
          signal.throwIfAborted();
          const budget = Math.min(inlineBudget(ctx), Number(args.maxChars ?? Infinity));
          if (budget < 0) throw new Error('Invalid maxChars');
          const key = cfg.deepseekApiKey?.trim();
          if (!key && cfg.mode === 'deepseek' && !loopback) throw new Error('尚未配置 DeepSeek API Key');
          let page, fallbackError: string | undefined;
          if (key && cfg.mode !== 'direct' && !loopback) {
            try {
              page = await fetchViaDeepSeek(parsed.href, key, cfg.deepseekBaseUrl || DEEPSEEK_FETCH_URL, signal);
            } catch (error) {
              signal.throwIfAborted();
              if (cfg.mode !== 'auto') throw error;
              fallbackError = String(error);
            }
          }
          signal.throwIfAborted();
          page ??= await fetchDirect(parsed, signal, cfg.runtimeKind);
          const truncated = page.content.length > budget;
          return {
            output: { ...page, truncated, content: page.content.slice(0, budget), fallbackError },
            artifactOutput: truncated ? page.content : undefined,
            summary: '抓取网页 ' + parsed.hostname + ' (' + page.provider + ')',
          };
}
