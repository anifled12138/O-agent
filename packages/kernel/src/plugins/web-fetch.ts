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

function isPrivateIp(ip: string): boolean {
  if (ip === '::1' || ip === '::' || ip.startsWith('fc') || ip.startsWith('fd') || ip.startsWith('fe80:')) {
    return true;
  }
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some(Number.isNaN)) return false;
  const [a, b] = parts;
  if (a === 10 || a === 127 || a === 0) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  return false;
}

async function assertPublicUrl(rawUrl: string): Promise<URL> {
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
  const host = parsed.hostname.toLowerCase();
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local')) {
    throw new Error(`安全拦截：禁止访问本地/内网主机 ${host}`);
  }
  if (net.isIP(host)) {
    if (isPrivateIp(host)) throw new Error(`安全拦截：禁止访问内网 IP ${host}`);
    return parsed;
  }
  try {
    const addrs = await dns.lookup(host, { all: true });
    for (const a of addrs) {
      if (isPrivateIp(a.address)) {
        throw new Error(`安全拦截：域名 ${host} 解析到私有地址 ${a.address}`);
      }
    }
  } catch (err) {
    if (err instanceof Error && err.message.startsWith('安全拦截')) throw err;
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
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({ url: targetUrl }),
      signal: ctrl.signal,
    });
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length > MAX_BODY_BYTES) {
      throw new Error('DeepSeek Fetch 响应体积超过 2 MiB 上限');
    }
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
    const res = await fetch(parsed.toString(), {
      method: 'GET',
      headers: {
        Accept: 'text/html,application/json,text/plain;q=0.9,*/*;q=0.8',
        'User-Agent': 'O-Agent/2.1 (+https://github.com/anifled12138/O-agent)',
      },
      redirect: 'follow',
      signal: ctrl.signal,
    });
    if (!res.ok) {
      throw new Error(`网页请求返回 HTTP ${res.status}`);
    }
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length > MAX_BODY_BYTES) {
      throw new Error('网页响应体积超过 2 MiB 安全上限');
    }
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
      url: res.url || parsed.toString(),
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
            '抓取公开网页或 JSON 接口正文内容并返回干净 Markdown / 文本（支持 DeepSeek Fetch 引擎与本地直连回退，内置内网 SSRF 防护）。',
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
              summary: `抓取网页 ${parsed.hostname}（DeepSeek Markdown${out.title ? ` · ${out.title.slice(0, 32)}` : ''}）`,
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
                summary: `抓取网页 ${parsed.hostname}（DeepSeek Markdown${out.title ? ` · ${out.title.slice(0, 32)}` : ''}）`,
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
