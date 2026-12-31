import { it, expect, vi, afterEach } from 'vitest';
import { HttpModelClient } from '../src/client.js';

afterEach(() => { vi.unstubAllGlobals(); });
function stream(delta: object, finish_reason: string | null) {
  vi.stubGlobal('fetch', async () => new Response('data: '+JSON.stringify({choices:[{delta,finish_reason}]})+'\n\n',
    {headers:{'Content-Type':'text/event-stream'}}));
  return new HttpModelClient({baseUrl:'https://example.invalid',model:'test',kind:'openai'} as any)
    .streamComplete({messages:[]}, {});
}
it('rejects EOF without a terminal frame for text and tool calls',async () => {
  await expect(stream({content:'partial'},null)).rejects.toThrow(/Interrupted/);
  await expect(stream({tool_calls:[{index:0,id:'t',function:{name:'demo',arguments:'{}'}}]},null)).rejects.toThrow(/Interrupted/);
  await expect(stream({content:'complete'},'stop')).resolves.toMatchObject({content:'complete',finishReason:'stop'});
});

it.each([
  'data: {"secret":"opaque-private-value"',
  'data: []\n\n',
  'data: null\n\n',
])('marks malformed SSE as retryable without a parser excerpt (%#)', async wire => {
  vi.stubGlobal('fetch', async () => new Response(wire, { headers: { 'content-type': 'text/event-stream' } }));
  const client = new HttpModelClient({ id: 'test', name: 'test', kind: 'openai', contextWindow: 128000,
    baseUrl: 'https://example.invalid', model: 'test', apiKey: 'opaque-private-value' });
  const pending = client.streamComplete({ messages: [] }, {});
  await expect(pending).rejects.toMatchObject({ name: 'StreamInterruptedError', retryable: true });
  await expect(pending).rejects.not.toThrow(/opaque-private-value/);
  await expect(pending).rejects.not.toHaveProperty('cause');
});

it.each(['gemini', 'ollama'] as const)('keeps native %s stream credentials out of diagnostics', async kind => {
  const apiKey = 'opaque-private-value';
  const client = new HttpModelClient({ id: 'test', name: 'test', kind, contextWindow: 128000,
    baseUrl: 'https://example.invalid', model: 'test', apiKey });
  vi.stubGlobal('fetch', async () => new Response(JSON.stringify({ error: apiKey }) + '\n',
    { headers: { 'content-type': 'application/x-ndjson' } }));
  await expect(client.streamComplete({ messages: [{ role: 'user', content: 'hello' }] }, {}))
    .rejects.toThrow('[redacted]');
});
