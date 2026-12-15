import type { KernelPlugin } from '../microkernel.js';
import { makeCoreContract } from './shared.js';

export type WebSearchProviderKind = 'deepseek' | 'exa' | 'tavily' | 'custom';

export interface WebSearchConfig {
  provider: WebSearchProviderKind;
  apiKey: string;
  baseUrl?: string;
}

export interface WebSearchResultItem {
  title: string;
  url: string;
  snippets: string[];
  siteName?: string;
  date?: string;
  rerankScore?: number;
  authority?: number;
}

export interface WebSearchResponse {
  provider: string;
  query: string;
  results: WebSearchResultItem[];
}

export const DEEPSEEK_SEARCH_URL = 'https://api.deepseek.com/v1/tools/search';
export const EXA_SEARCH_URL = 'https://api.exa.ai/search';
export const TAVILY_SEARCH_URL = 'https://api.tavily.com/search';

const MAX_QUERY_LEN = 2048;
const DEEPSEEK_MAX_QUERY_CHARS = 128;
const MAX_RESULTS = 20;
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
 * DeepSeek Official Search API Adapter:
 * POST https://api.deepseek.com/v1/tools/search
 * Auth: Authorization: Bearer <DeepSeek API Key> (shared with DeepSeek LLM API Key)
 */
async function searchWithDeepSeek(
  query: string,
  limit: number,
  apiKey: string,
  endpoint = DEEPSEEK_SEARCH_URL,
  signal?: AbortSignal,
): Promise<WebSearchResponse> {
  const safeQuery = Array.from(query).slice(0, DEEPSEEK_MAX_QUERY_CHARS).join('').trim();
  const count = Math.min(Math.max(limit, 1), 50);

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
      body: JSON.stringify({
        query: safeQuery,
        count,
        need_content: false,
      }),
      signal: ctrl.signal,
    });

    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length > MAX_BODY_BYTES) {
      throw new Error('DeepSeek Search 响应体积超过 2 MiB 上限');
    }

    if (!res.ok) {
      let detail = '';
      try {
        const errJson = JSON.parse(buf.toString('utf8')) as { error?: { message?: string } };
        detail = errJson.error?.message ? `（${errJson.error.message}）` : '';
      } catch {
        // ignore
      }
      if (res.status === 401 || res.status === 403) {
        throw new Error(`DeepSeek Search 鉴权失败，请检查 DeepSeek API Key${detail}`);
      }
      if (res.status === 402) {
        throw new Error(`DeepSeek 账号余额不足，请充值后重试${detail}`);
      }
      if (res.status === 429) {
        throw new Error(`DeepSeek Search 触发 QPS 限速，请稍后重试${detail}`);
      }
      throw new Error(`DeepSeek Search 返回 HTTP ${res.status}${detail}`);
    }

    const parsed = JSON.parse(buf.toString('utf8')) as {
      results?: Array<{
        title?: string;
        url?: string;
        snippet?: string;
        summary?: string;
        content?: string;
        site_name?: string | null;
        date?: string | null;
        rerank_score?: number;
        authority?: number;
      }>;
    };

    const results: WebSearchResultItem[] = [];
    for (const item of parsed.results ?? []) {
      const cleanUrl = item.url ? sanitizeUrl(item.url) : null;
      const title = String(item.title ?? '').trim().slice(0, 4000);
      if (!cleanUrl || !title) continue;
      const snippets: string[] = [];
      if (item.summary?.trim()) snippets.push(item.summary.trim().slice(0, 3000));
      else if (item.snippet?.trim()) snippets.push(item.snippet.trim().slice(0, 3000));
      if (item.content?.trim() && snippets.length < 2) {
        snippets.push(item.content.trim().slice(0, 3000));
      }
      results.push({
        title,
        url: cleanUrl,
        snippets,
        siteName: item.site_name ?? undefined,
        date: item.date ?? undefined,
        rerankScore: typeof item.rerank_score === 'number' ? item.rerank_score : undefined,
        authority: typeof item.authority === 'number' ? item.authority : undefined,
      });
      if (results.length >= count) break;
    }

    return { provider: 'DeepSeek Search', query: safeQuery, results };
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
  }
}

/**
 * Exa Search Adapter — directly ported from V1 `backend/internal/websearch/service.go`.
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
        numResults: Math.min(limit, 10),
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
 * Pluggable Tavily Search Adapter.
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
      body: JSON.stringify({ api_key: apiKey, query, max_results: Math.min(limit, 10) }),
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
    throw new Error('联网搜索插件尚未配置 API Key，请先在「工具与扩展 → 基座插件 → 联网搜索」中配置或复用 DeepSeek 密钥');
  }

  if (config.provider === 'deepseek') {
    return searchWithDeepSeek(
      query,
      limit,
      config.apiKey.trim(),
      config.baseUrl?.trim() || DEEPSEEK_SEARCH_URL,
      signal,
    );
  }
  if (config.provider === 'tavily') {
    return searchWithTavily(
      query,
      limit,
      config.apiKey.trim(),
      config.baseUrl?.trim() || TAVILY_SEARCH_URL,
      signal,
    );
  }
  return searchWithExa(
    query,
    limit,
    config.apiKey.trim(),
    config.baseUrl?.trim() || EXA_SEARCH_URL,
    signal,
  );
}

/**
 * Built-in Replaceable Substrate Plugin: `core:web-search`
 * Supports DeepSeek Official Search (shared LLM key), Exa Search, Tavily, and custom endpoints.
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
            '搜索公开互联网网页并返回标题、链接与高质量摘要（支持 site:、-site:、lang:、after:、before:、"精确短语" 等搜索语法）。请勿在搜索词中包含密钥或隐私信息，并在回答中附带参考链接。',
          inputSchema: {
            type: 'object',
            properties: {
              query: { type: 'string', description: '简洁的公开网络检索词（建议 128 字以内，禁止包含隐私或密钥）' },
              limit: { type: 'integer', description: '返回结果数，默认 5，最大 20' },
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
