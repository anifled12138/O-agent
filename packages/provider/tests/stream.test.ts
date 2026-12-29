it('prioritizes length over unfinished OpenAI calls in stream and JSON responses', async () => {
  const api = new HttpModelClient({ ...client.config, kind: 'openai' });
  const calls = [{ index: 0, id: 'tc', type: 'function', function: { name: 'foo', arguments: '{' } }];
  const data = {
    choices: [{ finish_reason: 'length', message: { tool_calls: calls }, delta: { tool_calls: calls } }],
  };
  vi.stubGlobal('fetch', async () => Response.json(data));
  expect(await api.complete(input)).toMatchObject({ finishReason: 'length', toolCalls: [] });
  vi.stubGlobal(
    'fetch',
    async () =>
      new Response('data: ' + JSON.stringify(data) + '\n\ndata: [DONE]\n\n', {
        headers: { 'content-type': 'text/event-stream' },
      }),
  );
  expect(await api.streamComplete(input, {})).toMatchObject({ finishReason: 'length', toolCalls: [] });
});
import { it, expect, vi, afterEach } from 'vitest';
import { HttpModelClient } from '../src/client.js';
afterEach(() => {
  vi.unstubAllGlobals();
});
const client = new HttpModelClient({
  id: 'a',
  name: 'a',
  kind: 'anthropic',
  baseUrl: 'https://example.org',
  model: 'model',
  contextWindow: 2048,
});
const input = { messages: [{ role: 'user' as const, content: 'hello' }] };
function stream() {
  let control!: ReadableStreamDefaultController<Uint8Array>;
  const body = new ReadableStream<Uint8Array>({
    start(c) {
      control = c;
    },
  });
  const send = (e: unknown) => {
    const bytes = new TextEncoder().encode('data: ' + JSON.stringify(e) + '\r\n\r\n');
    for (let i = 0; i < bytes.length; i += 3) control.enqueue(bytes.slice(i, i + 3));
  };
  vi.stubGlobal(
    'fetch',
    async () => new Response(body, { headers: { 'content-type': 'text/event-stream' } }),
  );
  send({ type: 'message_start', message: { model: 'model', usage: { input_tokens: 10 } } });
  return send;
}
it('emits thinking before message_stop and joins JSON arguments', async () => {
  const send = stream();
  let thoughts = '';
  const pending = client.streamComplete(input, { onReasoningDelta: (d) => (thoughts += d) });
  send({ type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } });
  send({ type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: '思考' } });
  await vi.waitFor(() => expect(thoughts).toBe('思考'));
  send({ type: 'content_block_start', index: 1, content_block: { type: 'tool_use', name: 'sum', id: 'tc' } });
  for (const part of ['{"x":', '1}'])
    send({ type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: part } });
  send({ type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 3 } });
  send({ type: 'message_stop' });
  expect(await pending).toMatchObject({
    reasoning: '思考',
    finishReason: 'tool_calls',
    toolCalls: [{ arguments: { x: 1 } }],
    usage: { totalTokens: 13 },
  });
});
it('does not dispatch truncated tools or silently use an incompatible Gemini API', async () => {
  const send = stream();
  send({ type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'tc', name: 'sum' } });
  send({ type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{' } });
  send({ type: 'message_delta', delta: { stop_reason: 'max_tokens' } });
  send({ type: 'message_stop' });
  expect(await client.streamComplete(input, {})).toMatchObject({ finishReason: 'length', toolCalls: [] });
  const gemini = new HttpModelClient({ ...client.config, kind: 'gemini' });
  vi.stubGlobal('fetch', async () => Response.json({ choices: [{ message: { content: 'wrong protocol' } }] }));
  await expect(gemini.complete(input)).rejects.toThrow(/Gemini/);
});
