import type { KernelPlugin } from '../microkernel.js';
import { makeCoreContract } from './shared.js';

export type WebSearchProviderKind = 'exa' | 'tavily' | 'custom';

export interface WebSearchConfig {
  provider: WebSearchProviderKind;
  apiKey: string;
  baseUrl?: string;
}

export interface WebSearchResultItem {
  title: string;
  url: string;
  snippets: string[];
}

export interface WebSearchResponse {
  provider: string;
  query: string;
  results: WebSearchResultItem[];
}

const EXA_SEARCH_URL = 'https://api.exa.ai/search';
const TAVILY_SEARCH_URL = 'https://api.tavily.com/search';
const MAX_QUERY_LEN = 2048;
const MAX_RESULTS = 10;
const MAX_BODY_BYTES = 2 * 1024 * 1024;

function sanitizeUrl(raw: string): string | null {
  try {
    const parsed = new URL(raw);
    if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || !parsed.hostname || parsed.username) {
      return null;
    }
    return parsed.toString();
  } catch {
    return null;
  }
}

/**
 * Exa Search Adapter — directly ported from the proven V1 `backend/internal/websearch/service.go`.
 * Uses POST https://api.exa.ai/search with `x-api-key`, `type: "auto"`, and `contents: { highlights: true }`.
 */
async function searchWithExa(
  query: string,
  limit: number,
  apiKey: string,
  endpoint = EXA_SEARCH_URL,
  signal?: AbortSignal,
): Promise<WebSearchResponse> {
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
        'x-api-key': apiKey,
      },
      body: JSON.stringify({
        query,
        numResults: limit,
        type: 'auto',
        contents: { highlights: true },
      }),
      redirect: 'error',
      signal: ctrl.signal,
    });

    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length > MAX_BODY_BYTES) {
      throw new Error('Exa Search 响应体积超过 2 MiB 上限');
    }

    if (!res.ok) {
      if (res.status === 401 || res.status === 403) {
        throw new Error('Exa Search 拒绝了当前 API Key，请在插件设置中核对密钥');
      }
      if (res.status === 402) {
        throw new Error('Exa Search 额度已耗尽，请检查 Exa 控制台余额');
      }
      if (res.status === 429) {
        throw new Error('Exa Search 触发了速率限制，请稍后重试');
      }
      if (res.status >= 500) {
        throw new Error('Exa Search 服务暂时不可用');
      }
      throw new Error(`Exa Search 返回 HTTP ${res.status}`);
    }

    const parsed = JSON.parse(buf.toString('utf8')) as {
      results?: Array<{ url?: string; title?: string; text?: string; highlights?: string[] }>;
    };

    const results: WebSearchResultItem[] = [];
    for (const item of parsed.results ?? []) {
      const cleanUrl = item.url ? sanitizeUrl(item.url) : null;
      const title = String(item.title ?? '').trim().slice(0, 4000);
      if (!cleanUrl || !title) continue;
      const candidates =
        Array.isArray(item.highlights) && item.highlights.length > 0
          ? item.highlights
          : item.text?.trim()
            ? [item.text]
            : [];
      const snippets = candidates
        .map((s) => String(s).trim().slice(0, 3000))
        .filter(Boolean)
        .slice(0, 3);
      results.push({ title, url: cleanUrl, snippets });
      if (results.length >= limit) break;
    }

    return { provider: 'Exa Search', query, results };
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
  }
}

/**
 * Pluggable Tavily Search Adapter (optional swap-in backend).
 */
async function searchWithTavily(
  query: string,
  limit: number,
  apiKey: string,
  endpoint = TAVILY_SEARCH_URL,
  signal?: AbortSignal,
): Promise<WebSearchResponse> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 15_000);
  const onAbort = () => ctrl.abort();
  signal?.addEventListener('abort', onAbort, { once: true });

  try {
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ api_key: apiKey, query, max_results: limit }),
      signal: ctrl.signal,
    });
    if (!res.ok) {
      throw new Error(`Tavily Search 返回 HTTP ${res.status}`);
    }
    const parsed = (await res.json()) as {
      results?: Array<{ title?: string; url?: string; content?: string }>;
    };
    const results: WebSearchResultItem[] = [];
    for (const item of parsed.results ?? []) {
      const cleanUrl = item.url ? sanitizeUrl(item.url) : null;
      const title = String(item.title ?? '').trim().slice(0, 4000);
      if (!cleanUrl || !title) continue;
      const snippet = String(item.content ?? '').trim().slice(0, 3000);
      results.push({ title, url: cleanUrl, snippets: snippet ? [snippet] : [] });
      if (results.length >= limit) break;
    }
    return { provider: 'Tavily Search', query, results };
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
  }
}

export async function executeWebSearch(
  config: WebSearchConfig,
  rawQuery: string,
  rawLimit = 5,
  signal?: AbortSignal,
): Promise<WebSearchResponse> {
  const query = rawQuery.trim();
  if (!query) throw new Error('搜索关键词 query 不能为空');
  if (query.length > MAX_QUERY_LEN) throw new Error(`搜索关键词不能超过 ${MAX_QUERY_LEN} 字符`);
  const limit = Math.min(Math.max(Math.floor(Number(rawLimit) || 5), 1), MAX_RESULTS);
  if (!config.apiKey?.trim()) {
    throw new Error('联网搜索插件尚未配置 API Key，请先在「工具与扩展 → 基座插件 → 联网搜索」中配置密钥');
  }

  if (config.provider === 'tavily') {
    return searchWithTavily(query, limit, config.apiKey.trim(), config.baseUrl?.trim() || TAVILY_SEARCH_URL, signal);
  }
  return searchWithExa(query, limit, config.apiKey.trim(), config.baseUrl?.trim() || EXA_SEARCH_URL, signal);
}

/**
 * Built-in Replaceable Substrate Plugin: `core:web-search`
 * Exposes `web_search` backed by pluggable search providers (Exa Search default, Tavily, or custom endpoint).
 */
export function createWebSearchPlugin(getConfig: () => WebSearchConfig): KernelPlugin {
  const pluginId = 'core:web-search';
  return {
    id: pluginId,
    name: '联网搜索',
    setup(kernel, scope) {
      kernel.registerScopedCapability(
        scope,
        makeCoreContract({
          id: 'core.web_search',
          name: 'web_search',
          pluginId,
          effectClass: 'read_only',
          description:
            '搜索公开互联网网页并返回标题、链接与高光摘要（默认由 Exa Search 驱动，可替换为其他搜索源）。请勿在搜索词中携带密钥或隐私信息，并在回答中附带参考链接。',
          inputSchema: {
            type: 'object',
            properties: {
              query: { type: 'string', description: '简洁的公开网络检索词（禁止包含密码/密钥/隐私数据）' },
              limit: { type: 'integer', description: '返回结果数，默认 5，最大 10' },
            },
            required: ['query'],
          },
          timeoutMs: 20000,
        }),
        async (args, ctx) => {
          const cfg = getConfig();
          const res = await executeWebSearch(cfg, String(args.query ?? ''), Number(args.limit ?? 5), ctx.signal);
          return {
            output: { ...res },
            summary: `联网搜索 "${res.query.slice(0, 32)}"（${res.results.length} 条结果 · ${res.provider}）`,
          };
        },
      );
    },
  };
}
