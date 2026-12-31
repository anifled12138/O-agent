import { afterEach, describe, expect, it, vi } from 'vitest';
import { executeWebSearch } from '../src/plugins/web-search.js';

const apiKey = 'mock-private-key';
const url = 'https://example.com/path';

function mockFetch(response: Response) {
  const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(response);
  vi.stubGlobal('fetch', fetch);
  return fetch;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe.each([
  ['deepseek', 'DeepSeek Search'],
  ['exa', 'Exa Search'],
  ['tavily', 'Tavily Search'],
] as const)('%s search', (provider, name) => {
  it('keeps only HTTP(S) results without credentials', async () => {
    const urls = [
      'https://user@example.com/path',
      'https://:secret@example.com/path',
      'javascript:alert(1)',
      'file://example.com/path',
      'http://example.com/path',
      url,
    ];
    mockFetch(Response.json({ results: urls.map(url => ({ title: 'Page', url })) }));
    const { results } = await executeWebSearch({ provider, apiKey }, 'page', urls.length);
    expect(results.map(item => item.url)).toEqual(['http://example.com/path', url]);
  });

  it.each(['<html>private gateway error</html>', '{"results":['])(
    'reports a safe error for HTTP 200 with invalid JSON %s',
    async raw => {
      mockFetch(new Response(raw));
      await expect(executeWebSearch({ provider, apiKey }, 'page')).rejects.toMatchObject({
        name: 'Error', message: `${name} 返回了无效的 JSON 响应`,
      });
    },
  );
});

it.each([
  [401, '鉴权失败，请检查 Tavily API Key'],
  [403, '鉴权失败，请检查 Tavily API Key'],
  [402, '额度已耗尽，请检查 Tavily 控制台余额'],
  [429, '触发了速率限制，请稍后重试'],
  [500, '服务暂时不可用'],
  [502, '服务暂时不可用'],
  [400, '返回 HTTP 400'],
] as const)('discards the Tavily HTTP %i body and reports a safe error', async (status, detail) => {
  const response = new Response(`private upstream detail: ${apiKey}`, { status });
  mockFetch(response);
  await expect(executeWebSearch({ provider: 'tavily', apiKey }, 'page')).rejects.toMatchObject({
    message: `Tavily Search ${detail}`,
  });
  expect(response.bodyUsed).toBe(true);
});

it.each([false, true])('honors the DeepSeek 128 code point boundary (truncated=%s)', async truncated => {
  const query = '搜'.repeat(127) + '🔎';
  const original = truncated ? query + '索' : query;
  const fetch = mockFetch(Response.json({
    results: [{ title: ' Page ', url, summary: ' Summary ', snippet: 'Fallback', content: ' Body ' }],
  }));
  const result = await executeWebSearch({ provider: 'deepseek', apiKey }, original);
  expect(JSON.parse(String(fetch.mock.calls[0]?.[1]?.body)).query).toBe(query);
  expect(result).toMatchObject({
    provider: 'DeepSeek Search', query, queryTruncated: truncated,
    originalQuery: truncated ? original : undefined,
    results: [{ title: 'Page', url, snippets: ['Summary', 'Body'] }],
  });
});

it('prefers Exa highlights and falls back to text for empty highlights', async () => {
  mockFetch(Response.json({ results: [
    { title: 'First', url, highlights: [' Highlight ', '', 'More'], text: 'Ignored' },
    { title: 'Second', url, highlights: [], text: ' Fallback ' },
  ] }));
  await expect(executeWebSearch({ provider: 'exa', apiKey }, 'page')).resolves.toEqual({
    provider: 'Exa Search', query: 'page', results: [
      { title: 'First', url, snippets: ['Highlight', 'More'] },
      { title: 'Second', url, snippets: ['Fallback'] },
    ],
  });
});

it('returns trimmed Tavily content and respects the requested result count', async () => {
  mockFetch(Response.json({ results: [
    { title: ' Page ', url, content: ' Body ' },
    { title: 'Extra', url, content: 'More' },
  ] }));
  await expect(executeWebSearch({ provider: 'tavily', apiKey }, ' page ', 1)).resolves.toEqual({
    provider: 'Tavily Search', query: 'page', results: [{ title: 'Page', url, snippets: ['Body'] }],
  });
});
