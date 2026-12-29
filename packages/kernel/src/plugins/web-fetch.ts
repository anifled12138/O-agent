import http from 'node:http';
import https from 'node:https';
import { Readable } from 'node:stream';

// Resolve and validate once per socket. Connect by literal address, retaining original TLS identity.
export async function pinnedFetch(
  url: URL,
  init: {
    method: string;
    headers?: Record<string, string>;
    body?: string;
    signal: AbortSignal;
    redirect: 'manual' | 'error';
  },
) {
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password)
    throw new Error('Invalid target');
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (!/^(GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS)$/i.test(init.method))
    throw new Error('Unsupported HTTP method');
  const records = await dns.lookup(host, { all: true });
  if (!records.length || records.some((r) => isPrivateIp(r.address)))
    throw new Error('Blocked non-public address');
  init.signal.throwIfAborted();
  const headers = new Headers(init.headers);
  headers.set('host', url.host);
  headers.set('accept-encoding', 'identity');
  for (const key of ['transfer-encoding', 'connection', 'content-length', 'upgrade', 'proxy-authorization'])
    headers.delete(key);
  if (init.body) headers.set('content-length', String(Buffer.byteLength(init.body)));
  const secure = url.protocol === 'https:';
  return new Promise<Response>((resolve, reject) => {
    const req = (secure ? https : http).request(
      {
        hostname: records[0].address,
        port: url.port || (secure ? 443 : 80),
        servername: net.isIP(host) ? undefined : host,
        agent: false,
        path: url.pathname + url.search,
        method: init.method,
        signal: init.signal,
        headers: Object.fromEntries(headers.entries()),
      },
      (res) => {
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
        resolve(
          new Response(
            empty ? null : (Readable.toWeb(res) as unknown as ConstructorParameters<typeof Response>[0]),
            { status, headers: out },
          ),
        );
      },
    );
    req.on('error', reject);
    req.end(init.body);
  });
}
import dns from 'node:dns/promises';
import net from 'node:net';
import type { KernelPlugin } from '../microkernel.js';
import { makeCoreContract } from './shared.js';

export type WebFetchMode = 'auto' | 'deepseek' | 'direct';

export interface WebFetchConfig {
  mode: WebFetchMode;
  deepseekApiKey?: string;
  deepseekBaseUrl?: string;
}

export const DEEPSEEK_FETCH_URL = 'https://api.deepseek.com/v1/tools/fetch';
const MAX_BODY_BYTES = 2 * 1024 * 1024;
const DEFAULT_MAX_CHARS = 16_000;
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

async function readBodyCapped(res: Response, maxBytes: number): Promise<Buffer> {
  if (!res.body) return Buffer.alloc(0);
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new Error(`网页响应体积超过 ${Math.round(maxBytes / (1024 * 1024))} MiB 安全上限`);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks);
}

export async function assertPublicUrl(rawUrl: string): Promise<URL> {
  if (rawUrl.length > 8192) {
    throw new Error('URL 长度不能超过 8192 字符');
  }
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
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local')) {
    throw new Error(`安全拦截：禁止访问本地/内网主机 ${host}`);
  }
  if (net.isIP(host)) {
    if (isPrivateIp(host)) throw new Error(`安全拦截：禁止访问内网 IP ${host}`);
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
    if (isPrivateIp(a.address)) {
      throw new Error(`安全拦截：域名 ${host} 解析到私有地址 ${a.address}`);
    }
  }
  return parsed;
}

function htmlToReadableText(html: string): { title: string; text: string } {
  const titleMatch = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  const title = titleMatch ? titleMatch[1].replace(/\s+/g, ' ').trim() : '';
  const cleaned = html
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, ' ')
    .replace(/<noscript\b[^>]*>[\s\S]*?<\/noscript>/gi, ' ')
    .replace(/<\/(p|div|li|h[1-6]|tr|br|section|article)>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return { title, text: cleaned };
}

async function fetchViaDeepSeek(
  targetUrl: string,
  apiKey: string,
  endpoint = DEEPSEEK_FETCH_URL,
  maxChars = DEFAULT_MAX_CHARS,
  signal?: AbortSignal,
) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 15_000);
  const onAbort = () => ctrl.abort();
  signal?.addEventListener('abort', onAbort, { once: true });

  try {
    const res = await fetch(endpoint, {
      method: 'POST',
      redirect: 'error',
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({ url: targetUrl }),
      signal: ctrl.signal,
    });
    const buf = await readBodyCapped(res, MAX_BODY_BYTES);
    if (!res.ok) {
      let detail = '';
      try {
        const errJson = JSON.parse(buf.toString('utf8')) as { error?: { message?: string } };
        detail = errJson.error?.message ? `（${errJson.error.message}）` : '';
      } catch {
        // ignore
      }
      throw new Error(`DeepSeek Fetch 返回 HTTP ${res.status}${detail}`);
    }
    const parsed = JSON.parse(buf.toString('utf8')) as { title?: string; content?: string };
    const content = String(parsed.content ?? '');
    return {
      url: targetUrl,
      status: 200,
      provider: 'DeepSeek Fetch',
      contentType: 'text/markdown',
      title: String(parsed.title ?? '').trim(),
      truncated: content.length > maxChars,
      content: content.slice(0, maxChars),
    };
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
  }
}

async function fetchDirect(parsed: URL, maxChars: number, signal?: AbortSignal) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 15_000);
  const onAbort = () => ctrl.abort();
  signal?.addEventListener('abort', onAbort, { once: true });
  try {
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
        signal: ctrl.signal,
      });
      if (res.status >= 300 && res.status < 400) {
        await res.body?.cancel();
        if (hop === MAX_REDIRECTS) throw new Error(`网页重定向次数超过 ${MAX_REDIRECTS} 次上限`);
        const loc = res.headers.get('location');
        if (!loc) throw new Error('网页重定向缺少 Location');
        const nextUrl = new URL(loc, currentUrl);
        currentUrl = await assertPublicUrl(nextUrl.toString());
        continue;
      }
      break;
    }
    if (!res) throw new Error('网页请求未能完成');
    if (!res.ok) {
      throw new Error(`网页请求返回 HTTP ${res.status}`);
    }
    const buf = await readBodyCapped(res, MAX_BODY_BYTES);
    const contentType = res.headers.get('content-type') ?? '';
    const rawText = buf.toString('utf8');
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
      truncated: content.length > maxChars,
      content: content.slice(0, maxChars),
    };
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
  }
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
        makeCoreContract({
          id: 'core.web_fetch',
          name: 'web_fetch',
          pluginId,
          effectClass: 'read_only',
          description:
            `抓取公开网页或 JSON 接口正文并返回 Markdown / 文本。支持 DeepSeek Fetch 与本地直连回退，直连最多跟随 ${MAX_REDIRECTS} 次重定向，每跳验证公网地址。`,
          inputSchema: {
            type: 'object',
            properties: {
              url: { type: 'string', description: '要读取的公开 http/https 网址' },
              maxChars: { type: 'integer', description: '最大返回字符数，默认 16000，最大 40000' },
            },
            required: ['url'],
          },
          timeoutMs: 20000,
        }),
        async (args, ctx) => {
          const rawUrl = String(args.url ?? '').trim();
          const parsed = await assertPublicUrl(rawUrl);
          const maxChars = Math.min(Math.max(Number(args.maxChars ?? DEFAULT_MAX_CHARS), 500), 40_000);
          const cfg: WebFetchConfig = getConfig?.() ?? { mode: 'direct' };

          const dsKey = cfg.deepseekApiKey?.trim();
          if (cfg.mode === 'deepseek') {
            if (!dsKey) throw new Error('当前抓取模式设为 DeepSeek Fetch，但尚未配置 DeepSeek API Key');
            const out = await fetchViaDeepSeek(
              parsed.toString(),
              dsKey,
              cfg.deepseekBaseUrl || DEEPSEEK_FETCH_URL,
              maxChars,
              ctx.signal,
            );
            return {
              output: out,
              summary: `抓取网页 ${parsed.hostname}（DeepSeek Markdown${out.title ? `，${out.title.slice(0, 32)}` : ''}）`,
            };
          }

          if (cfg.mode === 'auto' && dsKey) {
            try {
              const out = await fetchViaDeepSeek(
                parsed.toString(),
                dsKey,
                cfg.deepseekBaseUrl || DEEPSEEK_FETCH_URL,
                maxChars,
                ctx.signal,
              );
              return {
                output: out,
                summary: `抓取网页 ${parsed.hostname}（DeepSeek Markdown${out.title ? `，${out.title.slice(0, 32)}` : ''}）`,
              };
            } catch {
              // Automatically fall back to direct SSRF-safe fetch when DeepSeek returns 404/policy block
            }
          }

          const out = await fetchDirect(parsed, maxChars, ctx.signal);
          return {
            output: out,
            summary: `抓取网页 ${parsed.hostname}${out.title ? `：${out.title.slice(0, 40)}` : ''}`,
          };
        },
      );
    },
  };
}
