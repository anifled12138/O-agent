import type { KernelPlugin } from '../microkernel.js';
import { readWebText, webTimeoutMs } from './web-fetch.js';
import { inlineBudget, previewRows, makeCoreContract } from './shared.js';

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
  queryTruncated?: boolean;
  originalQuery?: string;
  query: string;
  results: WebSearchResultItem[];
}

export const DEEPSEEK_SEARCH_URL = 'https://api.deepseek.com/v1/tools/search';
export const EXA_SEARCH_URL = 'https://api.exa.ai/search';
export const TAVILY_SEARCH_URL = 'https://api.tavily.com/search';

// DeepSeek search request field limit, counted in Unicode code points.
const DEEPSEEK_MAX_QUERY_CHARS = 128;
// Shared search contract follows Tavily's max_results upper bound.
const MAX_RESULTS = 20;

function sanitizeUrl(raw: string): string | null {
  try {
    const parsed = new URL(raw);
    if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') ||
        !parsed.hostname || parsed.username || parsed.password) {
      return null;
    }
    return parsed.toString();
  } catch {
    return null;
  }
}

function parseSearchJson<T>(provider: string, raw: string): T {
  try {
    return JSON.parse(raw) as T;
  } catch {
    throw new Error(`${provider} 返回了无效的 JSON 响应`);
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
  const count = limit;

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
      redirect: 'error', signal,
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

    const parsed = parseSearchJson<{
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
    }>('DeepSeek Search', buf);

    const results: WebSearchResultItem[] = [];
    for (const item of parsed.results ?? []) {
      const cleanUrl = item.url ? sanitizeUrl(item.url) : null;
      const title = String(item.title ?? '').trim();
      if (!cleanUrl || !title) continue;
      const snippets: string[] = [];
      if (item.summary?.trim()) snippets.push(item.summary.trim());
      else if (item.snippet?.trim()) snippets.push(item.snippet.trim());
      if (item.content?.trim()) {
        snippets.push(item.content.trim());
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

    return { provider: 'DeepSeek Search', query: safeQuery, queryTruncated: safeQuery !== query,
      originalQuery: safeQuery !== query ? query : undefined, results };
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
      redirect: 'error', signal,
    });

    const buf = await readWebText(res);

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

    const parsed = parseSearchJson<{
      results?: Array<{ url?: string; title?: string; text?: string; highlights?: string[] }>;
    }>('Exa Search', buf);

    const results: WebSearchResultItem[] = [];
    for (const item of parsed.results ?? []) {
      const cleanUrl = item.url ? sanitizeUrl(item.url) : null;
      const title = String(item.title ?? '').trim();
      if (!cleanUrl || !title) continue;
      const candidates =
        Array.isArray(item.highlights) && item.highlights.length > 0
          ? item.highlights
          : item.text?.trim()
            ? [item.text]
            : [];
      const snippets = candidates
        .map((s) => String(s).trim())
        .filter(Boolean)
        ;
      results.push({ title, url: cleanUrl, snippets });
      if (results.length >= limit) break;
    }

    return { provider: 'Exa Search', query, results };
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
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ api_key: apiKey, query, max_results: limit }),
      redirect: 'error', signal,
    });
    if (!res.ok) {
      await res.body?.cancel();
      if (res.status === 401 || res.status === 403) {
        throw new Error('Tavily Search 鉴权失败，请检查 Tavily API Key');
      }
      if (res.status === 402) {
        throw new Error('Tavily Search 额度已耗尽，请检查 Tavily 控制台余额');
      }
      if (res.status === 429) {
        throw new Error('Tavily Search 触发了速率限制，请稍后重试');
      }
      if (res.status >= 500) {
        throw new Error('Tavily Search 服务暂时不可用');
      }
      throw new Error(`Tavily Search 返回 HTTP ${res.status}`);
    }
    const parsed = parseSearchJson<{
      results?: Array<{ title?: string; url?: string; content?: string }>;
    }>('Tavily Search', await readWebText(res));
    const results: WebSearchResultItem[] = [];
    for (const item of parsed.results ?? []) {
      const cleanUrl = item.url ? sanitizeUrl(item.url) : null;
      const title = String(item.title ?? '').trim();
      if (!cleanUrl || !title) continue;
      const snippet = String(item.content ?? '').trim();
      results.push({ title, url: cleanUrl, snippets: snippet ? [snippet] : [] });
      if (results.length >= limit) break;
    }
    return { provider: 'Tavily Search', query, results };
}

export async function executeWebSearch(
  config: WebSearchConfig,
  rawQuery: string,
  rawLimit = 5,
  signal?: AbortSignal,
): Promise<WebSearchResponse> {
  const query = rawQuery.trim();
  if (!query) throw new Error('搜索关键词 query 不能为空');
  if (!Number.isInteger(rawLimit) || rawLimit < 1 || rawLimit > MAX_RESULTS)
    throw new RangeError('limit must be between 1 and ' + MAX_RESULTS);
  const limit = rawLimit;
  const timeout = AbortSignal.timeout(webTimeoutMs);
  signal = signal ? AbortSignal.any([signal, timeout]) : timeout;
  signal.throwIfAborted();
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
            '搜索公开互联网网页并返回标题、链接与高质量摘要（支持 site:、-site:、lang:、after:、before:、"精确短语" 等搜索语法）。仅保留不含用户名或密码的 HTTP(S) 链接。请勿在搜索词中包含密钥或隐私信息，并在回答中附带参考链接。',
          inputSchema: {
            type: 'object',
            properties: {
              query: { type: 'string', description: '简洁的公开网络检索词（DeepSeek 截取前 128 字并标记 queryTruncated，禁止包含隐私或密钥）' },
              limit: { type: 'integer', description: '返回结果数，默认 5，最大 20' },
            },
            required: ['query'],
          },
          timeoutMs: webTimeoutMs,
        }),
        async (args, ctx) => {
          const cfg = getConfig();
          const res = await executeWebSearch(cfg, String(args.query ?? ''), Number(args.limit ?? 5), ctx.signal);
          const page = previewRows(res.results, inlineBudget(ctx));
          return {
            output: { ...res, results: page.items, truncated: page.truncated },
            artifactOutput: page.artifactOutput,
            summary: `联网搜索 "${res.query}"（${res.results.length} 条结果，${res.provider}）`,
          };
        },
      );
    },
  };
}
