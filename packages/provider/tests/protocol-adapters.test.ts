import { once } from 'node:events';
import { createServer, type IncomingHttpHeaders, type ServerResponse } from 'node:http';
import { setTimeout as sleep } from 'node:timers/promises';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CapabilityContract } from '@harness/protocol';
import {
  HttpModelClient, fetchProviderModels, probeCapabilities,
  type CompletionRequest, type ModelLimits, type ProviderConfig,
} from '../src/index.js';
import { postCompletion } from '../src/adapters/optional-fields.js';
import { fetchWithRetry, retryDelayMs } from '../src/adapters/retry-policy.js';

vi.mock('node:timers/promises', { spy: true });

interface RequestLog {
  path: string;
  method: string;
  headers: IncomingHttpHeaders;
  body: Record<string, unknown>;
  time: number;
}

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  vi.mocked(sleep).mockReset();
  await Promise.all(cleanup.splice(0).map(close => close()));
});

async function serve(reply: (res: ServerResponse, request: RequestLog, count: number) => void | Promise<void>) {
  const requests: RequestLog[] = [];
  const errors: unknown[] = [];
  const server = createServer(async (req, res) => {
    try {
      let text = '';
      req.setEncoding('utf8');
      for await (const part of req) text += part;
      const entry = {
        path: req.url!, method: req.method!, headers: req.headers,
        body: text ? JSON.parse(text) : {}, time: Date.now(),
      };
      requests.push(entry);
      await reply(res, entry, requests.length);
    } catch (error) {
      errors.push(error);
      res.destroy();
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  cleanup.push(async () => {
    const closed = once(server, 'close');
    server.close();
    server.closeAllConnections();
    await closed;
    if (errors.length) throw new AggregateError(errors, 'HTTP fixture failed');
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Expected loopback port');
  const baseUrl = 'http://127.0.0.1:' + address.port;
  const client = (options: Partial<ProviderConfig> = {}) => new HttpModelClient({
    id: 'local', name: 'Local', model: 'example', kind: 'openai', contextWindow: 8192,
    baseUrl: baseUrl + '/v1', ...options,
  });
  return { baseUrl, requests, client, responses: client({ baseUrl: baseUrl + '/v1/responses' }) };
}

function json(res: ServerResponse, value: unknown, status = 200, retryAfter?: string) {
  res.writeHead(status, { 'content-type': 'application/json', ...(retryAfter && { 'retry-after': retryAfter }) });
  res.end(JSON.stringify(value));
}

function frame(value: unknown) {
  return 'data: ' + (typeof value === 'string' ? value : JSON.stringify(value)) + '\r\n\r\n';
}

function sse(res: ServerResponse, ...values: unknown[]) {
  res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
  res.end(values.map(frame).join(''));
}

const input: CompletionRequest = { messages: [{ role: 'user', content: 'hello' }] };
const imageInput: CompletionRequest = { messages: [{ role: 'user', content: 'describe', attachments: [{
  kind: 'image', id: 'img', name: 'example.png', relPath: 'example.png', mimeType: 'image/png',
  size: 3, dataUrl: 'data:image/png;base64,YWJj',
}] }] };
const tool: CapabilityContract = {
  id: 'echo', name: 'echo', description: 'Echo a value', version: '1', digest: 'test', tier: 'BUILTIN',
  runtimeScope: 'portable', effectClass: 'read_only', status: 'active', tags: [], evidenceCount: 0,
  inputSchema: { type: 'object' }, outputSchema: { type: 'object' }, createdAt: '', updatedAt: '',
  permissions: { fsReadPaths: [], fsWritePaths: [], netHttpsHosts: [], secretNames: [], trustedCommands: [],
    timeoutMs: 1000, maxMemoryMb: 16 },
};
const chat = { choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }] };
const chunk = (delta: object, finish_reason?: string) => ({ choices: [{ delta, finish_reason }] });
const call = (index: number, args: string, name?: string) => ({
  index, id: name ? 'call-' + index : undefined, function: { name, arguments: args },
});

describe('OpenAI Chat Completions', () => {
  it('reassembles tool names and JSON arguments across frames and split UTF-8 writes', async () => {
    const { client, requests } = await serve(async res => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const bytes = Buffer.from(frame(chunk({ tool_calls: [call(0, '{"x":"茶', 'ec')] })));
      const split = bytes.indexOf('茶') + 1;
      res.write(bytes.subarray(0, split));
      await sleep(5);
      res.write(bytes.subarray(split));
      res.end(frame(chunk({ tool_calls: [call(0, '"}', 'ho')] }, 'tool_calls')) + frame('[DONE]'));
    });
    const result = await client().streamComplete({ ...input, tools: [tool] }, {});
    expect(requests[0]).toMatchObject({ method: 'POST', path: '/v1/chat/completions',
      body: { tools: [{ type: 'function', function: { name: 'echo' } }], stream_options: { include_usage: true } } });
    expect(result.toolCalls).toEqual([{ id: 'call-0', name: 'echo', arguments: { x: '茶' } }]);
  });

  it('preserves malformed argument diagnostics without truncating raw arguments', async () => {
    const raw = '{' + 'x'.repeat(3000);
    const { client } = await serve(res => sse(res, chunk({ tool_calls: [call(0, raw, 'echo')] }, 'tool_calls')));
    expect((await client().streamComplete(input, {})).toolCalls[0].arguments)
      .toEqual({ _parseError: expect.any(String), _raw: raw });
  });

  it('orders interleaved calls by index and keeps arguments independent', async () => {
    const { client } = await serve(res => sse(res,
      chunk({ tool_calls: [call(1, '{"b":', 'second'), call(0, '{"a":', 'first')] }),
      chunk({ tool_calls: [call(0, '1}'), call(1, '2}')] }, 'tool_calls')));
    expect((await client().streamComplete(input, {})).toolCalls).toEqual([
      { id: 'call-0', name: 'first', arguments: { a: 1 } }, { id: 'call-1', name: 'second', arguments: { b: 2 } },
    ]);
  });

  it('emits both reasoning dialects and reads cache usage after finish_reason', async () => {
    const { client } = await serve(res => sse(res, chunk({ reasoning_content: 'A' }), chunk({ reasoning: 'B' }),
      chunk({ content: 'C' }, 'stop'), { choices: [], usage: { prompt_tokens: 15, completion_tokens: 2,
        prompt_tokens_details: { cached_tokens: 12 } } }, '[DONE]'));
    const deltas: string[] = [];
    expect(await client().streamComplete(input, {
      onReasoningDelta: d => deltas.push('think ' + d), onTextDelta: d => deltas.push('say ' + d),
    })).toMatchObject({ reasoning: 'AB', content: 'C', usage: { totalTokens: 17, cachedPromptTokens: 12 } });
    expect(deltas).toEqual(['think A', 'think B', 'say C']);
  });

  it('sends an explicit text fallback without image bytes for a non-vision model', async () => {
    const { client, requests } = await serve(res => json(res, chat));
    await client({ supportsVision: false }).complete(imageInput);
    expect(requests[0].body.messages).toEqual([{ role: 'user', content: expect.stringMatching(/describe.*example.png/s) }]);
    expect(JSON.stringify(requests[0].body)).not.toContain('base64');
  });

  it('delivers JSON proxy fallback callbacks and DeepSeek cache hits', async () => {
    const { client } = await serve(res => json(res, { choices: [{ message: { content: 'ok', reasoning: 'thought' }, finish_reason: 'stop' }],
      usage: { prompt_cache_hit_tokens: 8 } }));
    const seen: string[] = [];
    const result = await client().streamComplete(input, { onReasoningDelta: d => seen.push(d), onTextDelta: d => seen.push(d) });
    expect(seen).toEqual(['thought', 'ok']);
    expect(result.usage.cachedPromptTokens).toBe(8);
  });

  it.each([
    ['error object', [chunk({ content: 'start' }), { error: { message: 'overloaded' } }, '[DONE]'], /overloaded/],
    ['missing terminal', [chunk({ content: 'partial' })], /Interrupted/],
    ['empty stream', [], /Interrupted/],
    ['empty terminal', ['[DONE]'], /finish_reason/],
    ['premature DONE', [chunk({ content: 'partial' }), '[DONE]'], /finish_reason/],
    ['invalid frame', ['{oops', '[DONE]'], /Invalid/],
  ] as const)('rejects %s', async (_, frames, reason) => {
    const { client } = await serve(res => sse(res, ...frames));
    await expect(client().streamComplete(input, {})).rejects.toThrow(reason);
  });

  it('requires a finish reason even for JSON fallback', async () => {
    const { client } = await serve(res => json(res, { choices: [{ message: { content: 'partial' } }] }));
    await expect(client().complete(input)).rejects.toThrow(/finish_reason/);
  });

  it.each(['content_filter', 'safety'])('reports %s without dispatching partial calls', async finish => {
    const { client } = await serve(res => sse(res,
      chunk({ content: 'partial', tool_calls: [call(0, '{}', 'echo')] }, finish), '[DONE]'));
    expect(await client().streamComplete(input, {})).toMatchObject({
      finishReason: 'length', providerFinishReason: finish, content: 'partial', toolCalls: [],
    });
  });

  it('rejects an event-only error even after a stop frame', async () => {
    const { client } = await serve(res => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end(frame(chunk({ content: 'partial' }, 'stop')) + 'event: error\ndata: {"message":"lost"}\n\n');
    });
    await expect(client().streamComplete(input, {})).rejects.toThrow(/lost/);
  });

  it('does not retry an HTTP disconnect after text has reached the caller', async () => {
    let disconnect!: () => void;
    const { client, requests } = await serve(res => {
      disconnect = () => res.destroy();
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(frame(chunk({ content: 'start' })));
    });
    let seen = '';
    await expect(client().streamComplete(input, { onTextDelta: d => { seen += d; disconnect(); } })).rejects.toThrow();
    expect(seen).toBe('start');
    expect(requests).toHaveLength(1);
  });

  it('cancels the response body after headers while the server keeps the stream open', async () => {
    const controller = new AbortController();
    const { client } = await serve(res => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(frame(chunk({ content: 'start' })));
    });
    await expect(client().streamComplete({ ...input, signal: controller.signal }, {
      onTextDelta: () => controller.abort(new Error('user cancelled')),
    })).rejects.toThrow(/user cancelled|abort/i);
  }, 3000);
});

describe('OpenAI Responses', () => {
  const done = (response: object = {}) => ({ type: 'response.completed', response: { status: 'completed', ...response } });
  const text = { type: 'response.output_text.delta', delta: 'answer' };
  const item = { id: 'fc1', type: 'function_call', call_id: 'id1', name: 'echo', arguments: '' };
  const added = { type: 'response.output_item.added', output_index: 1, item };
  const args = (delta: string) => ({ type: 'response.function_call_arguments.delta', item_id: 'fc1', delta });

  it('routes matching Chat and Responses prefixes without manufacturing output limits', async () => {
    const { client, responses, requests } = await serve((res, _, count) => count === 1
      ? json(res, chat) : sse(res, text, done()));
    const request = { ...input, promptCacheKey: 'session-prefix' };
    await client().complete(request);
    await responses.streamComplete(request, {});
    for (const { body } of requests) {
      expect(body.prompt_cache_key).toBe(request.promptCacheKey);
      expect(body).not.toHaveProperty('max_output_tokens');
      expect(body).not.toHaveProperty('max_tokens');
      expect(body).not.toHaveProperty('max_completion_tokens');
    }
    await responses.streamComplete(input, {});
    expect(requests.at(-1)?.body).not.toHaveProperty('prompt_cache_key');
  });

  it('learns only the rejected proxy effort after a successful retry', async () => {
    const { client, requests } = await serve((res, req) => {
      if (req.body.reasoning_effort !== 'medium') return json(res, chat);
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { type: 'invalid_request_error', code: 'invalid_request',
        message: 'The model provider rejected the request', param: null } }));
    });
    for (const effort of ['medium', 'medium', 'high'] as const) {
      await client({ kind: 'openai-compatible', model: 'opaque-proxy',
        limits: { reasoning: true, efforts: ['medium', 'high'] }, effort }).complete(input);
    }
    expect(requests.map(r => r.body.reasoning_effort)).toEqual(['medium', undefined, undefined, 'high']);
    const { reasoning_effort, ...rest } = requests[0].body;
    expect(requests[1].body).toEqual(rest);
  });

  it('omits prompt_cache_key on openai-compatible/deepseek and strips rejected optional fields on HTTP 400', async () => {
    const { client, requests } = await serve((res, req) => {
      if ('prompt_cache_key' in req.body) {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          error: { message: 'The request contains an unsupported or invalid field', type: 'invalid_request_error', code: 'invalid_request', param: 'prompt_cache_key' },
        }));
        return;
      }
      if ('reasoning_effort' in req.body) {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          error: { message: 'Unsupported field', type: 'invalid_request_error', param: 'reasoning_effort' },
        }));
        return;
      }
      json(res, chat);
    });

    // Non-openai kinds never send OpenAI-proprietary prompt_cache_key
    await client({ kind: 'openai-compatible', model: 'glm-5.2' }).complete({ ...input, promptCacheKey: 'sess-1' });
    expect(requests).toHaveLength(1);
    expect(requests[0].body).not.toHaveProperty('prompt_cache_key');

    // Even if an openai proxy rejects prompt_cache_key or reasoning_effort with 400, strip & remember cleanly
    const strictClient = client({
      kind: 'openai',
      model: 'strict-proxy-model',
      limits: { reasoning: true, efforts: ['low', 'medium', 'high'] },
      effort: 'medium',
    });
    const res1 = await strictClient.complete({ ...input, promptCacheKey: 'sess-2' });
    expect(res1.content).toBe('ok');
    const beforeSecond = requests.length;
    const res2 = await strictClient.complete({ ...input, promptCacheKey: 'sess-2' });
    expect(res2.content).toBe('ok');
    // Second request remembers unsupported fields and succeeds on the very first attempt
    expect(requests.length - beforeSecond).toBe(1);
    expect(requests.at(-1)?.body).not.toHaveProperty('prompt_cache_key');
    expect(requests.at(-1)?.body).not.toHaveProperty('reasoning_effort');
  });

  it('retains all deltas and malformed arguments on an incomplete stream', async () => {
    const { responses } = await serve(res => sse(res, text,
      { type: 'response.reasoning_summary_text.delta', delta: 'thought' }, added, args('{"x":'),
      { type: 'response.output_item.done', output_index: 1, item: { ...item, status: 'incomplete' } },
      { type: 'response.incomplete', response: { status: 'incomplete',
        incomplete_details: { reason: 'max_output_tokens' }, usage: { output_tokens: 50 } } }));
    await expect(responses.streamComplete(input, {})).resolves.toMatchObject({
      finishReason: 'length', content: 'answer', reasoning: 'thought', usage: { completionTokens: 50 },
      toolCalls: [{ id: 'id1', name: 'echo', arguments: { _raw: '{"x":', _parseError: expect.any(String) } }],
    });
  });

  it('uses an incomplete item snapshot when no text delta or final output array arrives', async () => {
    const { responses } = await serve(res => sse(res, {
      type: 'response.output_item.done', output_index: 0,
      item: { type: 'message', status: 'incomplete', content: [{ type: 'output_text', text: 'draft' }] },
    }, { type: 'response.incomplete', response: { incomplete_details: { reason: 'max_output_tokens' } } }));
    const seen: string[] = [];
    expect(await responses.streamComplete(input, { onTextDelta: d => seen.push(d) }))
      .toMatchObject({ content: 'draft', finishReason: 'length' });
    expect(seen).toEqual(['draft']);
  });

  it('returns incomplete JSON snapshots including reasoning-only output and partial items', async () => {
    const { responses } = await serve((res, _, count) => json(res, {
      status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' },
      output: count === 1 ? [{ type: 'reasoning', summary: [{ text: 'checking' }] }] : [
        { type: 'message', status: 'incomplete', content: [{ type: 'output_text', text: 'start' }] },
        { ...item, arguments: '{"x":1}' },
      ],
    }));
    expect(await responses.complete(input)).toMatchObject({ finishReason: 'length', content: '', reasoning: 'checking' });
    expect(await responses.complete(input)).toMatchObject({ finishReason: 'length', content: 'start',
      toolCalls: [{ name: 'echo', arguments: { x: 1 } }] });
  });

  it('retains malformed JSON in completed function calls for correction', async () => {
    const { responses } = await serve(res => sse(res, added, done({ output: [{ ...item, arguments: '{' }] })));
    expect((await responses.streamComplete(input, {})).toolCalls[0].arguments)
      .toEqual({ _raw: '{', _parseError: expect.any(String) });
  });

  it('streams reasoning and text once and maps final usage and model', async () => {
    const { responses } = await serve(res => sse(res,
      { type: 'response.reasoning_summary_text.delta', delta: 'first' }, text,
      done({ model: 'resolved', usage: { input_tokens: 17, output_tokens: 4, input_tokens_details: { cached_tokens: 9 } },
        output: [{ type: 'reasoning', summary: [{ text: 'first' }] },
          { type: 'message', content: [{ type: 'output_text', text: 'answer' }] }] })));
    const seen: string[] = [];
    expect(await responses.streamComplete(input, {
      onTextDelta: d => seen.push(d), onReasoningDelta: d => seen.push(d),
    })).toMatchObject({ model: 'resolved', reasoning: 'first', content: 'answer',
      usage: { promptTokens: 17, completionTokens: 4, cachedPromptTokens: 9, totalTokens: 21 } });
    expect(seen).toEqual(['first', 'answer']);
  });

  it('assembles arguments by item ID and sends call_id back on the next turn', async () => {
    const { responses, requests } = await serve((res, _, count) => {
      if (count === 1) sse(res, added, args('{"x":'), args('1}'), done());
      else json(res, { status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text: 'ok' }] }] });
    });
    const result = await responses.streamComplete({ ...input, tools: [tool], maxTokens: 77 }, {});
    expect(result.toolCalls).toEqual([{ id: 'id1', name: 'echo', arguments: { x: 1 } }]);
    expect(requests[0]).toMatchObject({ path: '/v1/responses', body: {
      stream: true, tools: [{ type: 'function', name: 'echo' }], max_output_tokens: 77,
    } });
    expect((await responses.complete({ messages: [
      { role: 'assistant', content: '', toolCalls: result.toolCalls }, { role: 'tool', toolCallId: 'id1', content: '1' },
    ] })).content).toBe('ok');
    expect(requests[1].body.input).toEqual([
      { type: 'function_call', call_id: 'id1', name: 'echo', arguments: '{"x":1}' },
      { type: 'function_call_output', call_id: 'id1', output: '1' },
    ]);
  });

  it('reconciles argument and item snapshots without duplicating a call', async () => {
    const complete = { ...item, arguments: '{"n":5}' };
    const { responses } = await serve(res => sse(res, added, args('{"n":'),
      { type: 'response.function_call_arguments.done', output_index: 1, arguments: complete.arguments },
      { type: 'response.output_item.done', output_index: 1, item: complete }, done({ output: [complete] })));
    expect((await responses.streamComplete(input, {})).toolCalls).toEqual([{ id: 'id1', name: 'echo', arguments: { n: 5 } }]);
  });

  it('uses native image parts, configured effort and bounded output for an explicit Responses URL', async () => {
    const { client, baseUrl, requests } = await serve(res => sse(res, text, done()));
    await client({ baseUrl: baseUrl + '/responses/', supportsVision: true, maxTokens: 10,
      effort: 'low', limits: { efforts: ['low'] } }).streamComplete({ ...imageInput, maxTokens: 99 }, {});
    expect(requests[0]).toMatchObject({ path: '/responses', body: { max_output_tokens: 10, reasoning: { effort: 'low' },
      input: [{ role: 'user', content: [{ type: 'input_text' }, { type: 'input_image', image_url: 'data:image/png;base64,YWJj' }] }] } });
    expect(requests[0].body).not.toHaveProperty('messages');
  });

  it.each([
    ['failed', { type: 'response.failed', response: { error: { message: 'broken' } } }, /broken/],
    ['bad final status', done({ status: 'incomplete' }), /incomplete/],
    ['SSE error', { type: 'error', message: 'backend unavailable' }, /unavailable/],
    ['premature DONE', '[DONE]', /Interrupted/],
    ['EOF', args('{"x":'), /Interrupted/],
    ['missing arguments', done(), /Incomplete OpenAI function_call/],
    ['conflicting final output', done({ output: [{ type: 'message', content: [{ type: 'output_text', text: 'other' }] }] }), /conflicts/],
  ] as const)('rejects %s even after output', async (_, terminal, reason) => {
    const { responses } = await serve(res => sse(res, text, added, terminal));
    await expect(responses.streamComplete(input, {})).rejects.toThrow(reason);
  });
});

describe('Anthropic Messages', () => {
  const config = { kind: 'anthropic' } as const;
  const answer = { stop_reason: 'end_turn', content: [{ type: 'text', text: 'ok' }] };
  const start = { type: 'message_start', message: { usage: { input_tokens: 3, cache_read_input_tokens: 8,
    cache_creation_input_tokens: 4 } } };
  const block = (index: number, content_block: object) => ({ type: 'content_block_start', index, content_block });
  const delta = (index: number, delta: object) => ({ type: 'content_block_delta', index, delta });
  const finish = (stop_reason: string) => ({ type: 'message_delta', delta: { stop_reason }, usage: { output_tokens: 7 } });
  const stop = { type: 'message_stop' };

  it('sets explicit ephemeral breakpoints on system and only the last tool', async () => {
    const { client, requests } = await serve(res => json(res, answer));
    await client({ ...config, apiKey: 'test' }).complete({
      messages: [{ role: 'system', content: 'rules' }, ...input.messages], tools: [tool, { ...tool, name: 'second' }],
    });
    const cache_control = { type: 'ephemeral' };
    expect(requests[0]).toMatchObject({ path: '/v1/messages', headers: { 'x-api-key': 'test' }, body: {
      system: [{ type: 'text', text: 'rules', cache_control }], messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }],
      tools: [{ name: 'echo' }, { name: 'second', cache_control }],
    } });
    expect(requests[0].body).not.toHaveProperty('tools.0.cache_control');
  });

  it('moves the history breakpoint as turns commit and merges adjacent text, results and images', async () => {
    const { client, requests } = await serve(res => json(res, answer));
    const api = client({ ...config, supportsVision: true });
    const messages: CompletionRequest['messages'] = [
      { role: 'system', content: 'rules' }, ...input.messages, { role: 'user', content: 'again' },
      { role: 'assistant', content: 'checking', toolCalls: [{ id: 'a', name: 'echo', arguments: {} }] },
      { role: 'tool', toolCallId: 'a', content: 'ok' }, ...imageInput.messages,
    ];
    const original = structuredClone(messages);
    await api.complete({ messages, tools: [tool] });
    await api.complete({ messages: [...messages, { role: 'assistant', content: 'done' }, ...input.messages], tools: [tool] });
    const cache_control = { type: 'ephemeral' };
    expect(requests[0].body.messages).toMatchObject([
      { role: 'user', content: [{ text: 'hello' }, { text: 'again' }] },
      { role: 'assistant', content: [{ text: 'checking' }, { type: 'tool_use', cache_control }] },
      { role: 'user', content: [{ type: 'tool_result' }, { type: 'image' }, { text: 'describe' }] },
    ]);
    expect(requests[1].body).not.toHaveProperty('messages.1.content.1.cache_control');
    expect(requests[1].body).toHaveProperty('messages.3.content.0.cache_control', cache_control);
    for (const req of requests) expect(JSON.stringify(req.body).match(/cache_control/g)).toHaveLength(3);
    expect(messages).toEqual(original);
  });

  it('uses the required Anthropic output ceiling in request, config, metadata and catalog order', async () => {
    const { client, requests } = await serve(res => json(res, answer));
    const limits = { output: 32000 };
    await client({ ...config, maxTokens: 12000, limits }).complete({ ...input, maxTokens: 10000 });
    await client({ ...config, maxTokens: 12000, limits }).complete(input);
    await client({ ...config, limits }).complete(input);
    await client({ ...config, model: 'claude-sonnet-4-5' }).complete(input);
    await client(config).complete(input);
    expect(requests.map(r => r.body.max_tokens)).toEqual([10000, 12000, 32000, 64000, 64000]);
  });

  it('retains malformed streamed Anthropic input when the tool use finished', async () => {
    const { client } = await serve(res => sse(res, start, block(0, { type: 'tool_use', name: 'x', id: 'tc' }),
      delta(0, { type: 'input_json_delta', partial_json: '{"broken"' }), finish('tool_use'), stop));
    expect((await client(config).streamComplete(input, {})).toolCalls[0].arguments)
      .toEqual({ _raw: '{"broken"', _parseError: expect.any(String) });
  });

  it('joins thinking, signed blocks, text and tool JSON and replays the signature', async () => {
    const { client, requests } = await serve((res, _, count) => {
      if (count > 1) return json(res, answer);
      sse(res, start, block(0, { type: 'thinking' }), delta(0, { type: 'thinking_delta', thinking: 'thought' }),
        delta(0, { type: 'signature_delta', signature: 'sig' }), block(1, { type: 'text' }),
        delta(1, { type: 'text_delta', text: 'check' }), block(2, { type: 'tool_use', id: 'tc', name: 'echo' }),
        delta(2, { type: 'input_json_delta', partial_json: '{"x":' }),
        delta(2, { type: 'input_json_delta', partial_json: '1}' }), finish('tool_use'), stop);
    });
    const api = client(config);
    const seen: string[] = [];
    const result = await api.streamComplete(input, { onReasoningDelta: d => seen.push(d), onTextDelta: d => seen.push(d) });
    expect(seen).toEqual(['thought', 'check']);
    expect(result).toMatchObject({ content: 'check', reasoning: 'thought', finishReason: 'tool_calls',
      toolCalls: [{ id: 'tc', name: 'echo', arguments: { x: 1 } }],
      usage: { promptTokens: 15, completionTokens: 7, cachedPromptTokens: 8, cacheCreationPromptTokens: 4, totalTokens: 22 } });
    await api.complete({ messages: [{ role: 'assistant', content: result.content, toolCalls: result.toolCalls },
      { role: 'tool', toolCallId: 'tc', content: 'ok' }] });
    expect(requests[1].body).toHaveProperty('messages.0.content.0.signature', 'sig');
    expect(requests[1].body).toHaveProperty('messages.1.content.0.tool_use_id', 'tc');
  });

  it('counts cache creation separately from read hits for JSON', async () => {
    const { client } = await serve(res => json(res, { ...answer, usage: start.message.usage }));
    expect((await client(config).complete(input)).usage).toMatchObject({ promptTokens: 15, cachedPromptTokens: 8, cacheCreationPromptTokens: 4 });
  });

  it('accepts JSON text without stop_reason but rejects empty JSON output', async () => {
    const { client } = await serve((res, _, count) => json(res, { content: count === 1 ? answer.content : [] }));
    expect((await client(config).complete(input)).content).toBe('ok');
    await expect(client(config).complete(input)).rejects.toThrow(/Empty Anthropic/);
  });

  it('requires a stop reason even when message_stop arrives after streamed text', async () => {
    const { client } = await serve(res => sse(res, start, block(0, { type: 'text', text: 'partial' }), stop));
    await expect(client(config).streamComplete(input, {})).rejects.toThrow(/stop reason/);
  });

  it('recovers from 529 overloaded before any deltas', async () => {
    vi.mocked(sleep).mockResolvedValue(undefined);
    const { client, requests } = await serve((res, _, count) => count === 1
      ? json(res, { error: 'overloaded' }, 529, '0') : json(res, answer));
    expect((await client(config).complete(input)).content).toBe('ok');
    expect(requests).toHaveLength(2);
    expect(requests[1].body).toEqual(requests[0].body);
  });

  it('rejects EOF after message_delta without message_stop', async () => {
    const { client } = await serve(res => sse(res, start, block(0, { type: 'text', text: 'partial' }), finish('end_turn')));
    await expect(client(config).streamComplete(input, {})).rejects.toThrow(/Interrupted/);
  });

  it('drops incomplete tool JSON on context exhaustion', async () => {
    const { client } = await serve(res => sse(res, start, block(0, { type: 'tool_use', name: 'x', id: 'tc' }),
      delta(0, { type: 'input_json_delta', partial_json: '{' }), finish('model_context_window_exceeded'), stop));
    await expect(client(config).streamComplete(input, {})).resolves.toMatchObject({ finishReason: 'context_overflow', toolCalls: [] });
  });
});

describe('HTTP retry policy', () => {
  it('retries beyond three attempts unless the caller sets a budget', async () => {
    vi.mocked(sleep).mockResolvedValue(undefined);
    const { client, requests } = await serve((res, _, count) => count <= 3 ? json(res, {}, 503, '0') : json(res, chat));
    expect((await client().complete(input)).content).toBe('ok');
    expect(requests).toHaveLength(4);
  });

  it('honors numeric Retry-After on 429', async () => {
    const { client, requests } = await serve((res, _, count) => count === 1
      ? json(res, {}, 429, '1') : json(res, chat));
    expect((await client().complete(input)).content).toBe('ok');
    expect(requests).toHaveLength(2);
    expect(requests[1].time - requests[0].time).toBeGreaterThanOrEqual(980);
    expect(requests[1].body).toEqual(requests[0].body);
  });

  it('waits for the HTTP-date in a 429 Retry-After header', async () => {
    let deadline = 0;
    const { client, requests } = await serve((res, req, count) => {
      if (count > 1) return json(res, chat);
      deadline = Math.ceil((req.time + 1200) / 1000) * 1000;
      json(res, {}, 429, new Date(deadline).toUTCString());
    });
    expect((await client().complete(input)).content).toBe('ok');
    expect(requests[1].time).toBeGreaterThanOrEqual(deadline - 20);
  });

  it('backs off exponentially for 503 without Retry-After and respects long server deadlines', async () => {
    const { client, requests } = await serve((res, _, count) => count < 3 ? json(res, {}, 503) : json(res, chat));
    expect((await client().complete(input)).content).toBe('ok');
    expect(requests[1].time - requests[0].time).toBeGreaterThanOrEqual(4950);
    expect(requests[2].time - requests[1].time).toBeGreaterThanOrEqual(9950);
    expect(retryDelayMs(1, 'invalid')).toBeGreaterThanOrEqual(10_000);
    expect(retryDelayMs(1, 'invalid')).toBeLessThan(10_500);
    expect(retryDelayMs(9, null)).toBeGreaterThanOrEqual(60_000);
    expect(retryDelayMs(9, null)).toBeLessThan(60_500);
    expect(retryDelayMs(0, '86400')).toBe(86_400_000);
  }, 25_000);

  it.each([408, 500, 502, 504])('retries HTTP %i', async status => {
    vi.mocked(sleep).mockResolvedValue(undefined);
    const { client, requests } = await serve((res, _, count) => count === 1
      ? json(res, {}, status, '0') : json(res, chat));
    expect((await client().complete(input)).content).toBe('ok');
    expect(requests).toHaveLength(2);
  });

  it.each([400, 401, 403, 404])('fails immediately on HTTP %i', async status => {
    const { client, requests } = await serve(res => json(res, { message: 'rejected' }, status, '0'));
    await expect(client().streamComplete(input, {})).rejects.toThrow(new RegExp(status + '.*rejected'));
    expect(requests).toHaveLength(1);
  });

  it('retries a socket reset before headers', async () => {
    vi.mocked(sleep).mockResolvedValue(undefined);
    const { client, requests } = await serve((res, _, count) => {
      if (count === 1) res.destroy();
      else json(res, chat);
    });
    expect((await client().complete(input)).content).toBe('ok');
    expect(requests).toHaveLength(2);
  });

  it('interrupts retry sleep immediately and preserves the abort reason', async () => {
    const controller = new AbortController();
    const { client, requests } = await serve(res => {
      json(res, {}, 429, '10');
      setTimeout(() => controller.abort(new Error('cancel retry')), 100);
    });
    await expect(client().complete({ ...input, signal: controller.signal })).rejects.toThrow('cancel retry');
    expect(requests).toHaveLength(1);
  }, 3000);

  it('never opens a request for an already aborted signal', async () => {
    const { client, requests } = await serve(res => json(res, chat));
    await expect(client().complete({ ...input, signal: AbortSignal.abort(new Error('too late')) }))
      .rejects.toThrow('too late');
    expect(requests).toHaveLength(0);
  });

  it('reports the last status, attempt count and upstream detail on exhaustion', async () => {
    vi.mocked(sleep).mockResolvedValue(undefined);
    const { baseUrl, requests } = await serve((res, _, count) => json(res, { message: 'busy-' + count }, 503, '0'));
    await expect(fetchWithRetry(baseUrl, {}, undefined, 3)).rejects.toThrow(/503.*3 attempts.*busy-3/);
    expect(requests).toHaveLength(3);
  });
});

describe('Local model discovery', () => {
  it('merges LM Studio v1 metadata only for listed aliases and takes the smallest active slot', async () => {
    const { baseUrl } = await serve((res, req) => {
      if (req.path === '/v1/models') return json(res, { data: [{ id: 'q', max_output_tokens: 256 }, { id: 'b' }] });
      if (req.path === '/api/v1/models') return json(res, { models: [{ key: 'q', max_context_length: 64000,
        loaded_instances: [{ id: 'a', config: { context_length: 4096 } }, { id: 'b', config: { context_length: 8192 } }],
        capabilities: { vision: false, trained_for_tool_use: true } }] });
      json(res, {}, 404);
    });
    const discovered = new Map<string, ModelLimits>();
    expect(await fetchProviderModels({ kind: 'openai-compatible', baseUrl: baseUrl + '/v1', discovered })).toEqual(['b', 'q']);
    expect(discovered.get('q')).toMatchObject({ native: 64000, deployed: 4096, output: 256, vision: false, tools: true });
    expect(discovered.get('b')?.deployed).toBe(8192);
    expect(discovered.has('a')).toBe(false);
  });

  it('falls back to v0 for LM Studio vision and loaded context', async () => {
    const { baseUrl, requests } = await serve((res, req) => {
      if (req.path === '/models') return json(res, { data: [{ id: 'q' }] });
      if (req.path === '/api/v0/models') return json(res, { data: [{ id: 'q', type: 'vlm',
        max_context_length: 32000, loaded_context_length: 8000, capabilities: ['tool_use'] }] });
      json(res, {}, 404);
    });
    const discovered = new Map<string, ModelLimits>();
    await fetchProviderModels({ kind: 'openai-compatible', baseUrl, discovered });
    expect(requests.map(req => req.path)).toEqual(['/models', '/api/v1/models', '/api/v0/models']);
    expect(discovered.get('q')).toMatchObject({ deployed: 8000, native: 32000, vision: true, tools: true });
  });

  it('tracks vLLM max_model_len independently from other ceilings and ignores malformed optional metadata', async () => {
    const { baseUrl } = await serve((res, req) => req.path === '/v1/models'
      ? json(res, { data: [{ id: 'q', max_model_len: 32768 }, { id: 'a', context_length: 8000 }] })
      : json(res, { models: false }));
    const discovered = new Map<string, ModelLimits>();
    const maxModelLenIds = new Set<string>();
    await fetchProviderModels({ kind: 'openai-compatible', baseUrl: baseUrl + '/v1/responses', discovered, maxModelLenIds });
    expect([...maxModelLenIds]).toEqual(['q']);
    expect(discovered.get('q')?.deployed).toBe(32768);
    expect(discovered.get('a')?.deployed).toBe(8000);
  });

  it('probes every Ollama model once even when only one model is running', async () => {
    const models = Array.from({ length: 9 }, (_, i) => ({ name: 'q' + i }));
    const { baseUrl, requests } = await serve((res, req) => {
      if (req.path === '/api/tags') return json(res, { models });
      if (req.path === '/api/ps') return json(res, { models: [{ name: 'q7', context_length: 12000 }] });
      json(res, { capabilities: ['vision'], model_info: { context_length: 65536 } });
    });
    const discovered = new Map<string, ModelLimits>();
    const listed = await fetchProviderModels({ kind: 'ollama', baseUrl, discovered });
    const probed = requests.filter(req => req.path === '/api/show').map(req => req.body.model);
    expect(probed.sort()).toEqual(listed);
    for (const id of listed) expect(discovered.get(id)).toMatchObject({ native: 65536, vision: true });
    expect(discovered.get('q7')?.deployed).toBe(12000);
  });

  it('uses Ollama tags and show even if ps is unavailable', async () => {
    const { baseUrl, requests } = await serve((res, req) => {
      if (req.path === '/api/tags') return json(res, { models: [{ name: 'q' }] });
      if (req.path === '/api/show') return json(res, { capabilities: ['vision', 'tools', 'thinking'],
        model_info: { 'general.architecture': 'llama', 'llama.context_length': 65536 } });
      json(res, {}, 404);
    });
    const discovered = new Map<string, ModelLimits>();
    expect(await fetchProviderModels({ kind: 'ollama', baseUrl, discovered })).toEqual(['q']);
    expect(requests.at(-1)).toMatchObject({ path: '/api/show', method: 'POST', body: { model: 'q' } });
    expect(discovered.get('q')).toMatchObject({ native: 65536, vision: true, tools: true, reasoning: true });
  });

  it('uses /v1/models on 404, deduplicates IDs and preserves authorization', async () => {
    const { baseUrl, requests } = await serve((res, req) => req.path === '/v1/models'
      ? json(res, { data: [{ id: 'z' }, { id: 'a' }, { id: 'a' }] }) : json(res, {}, 404));
    expect(await fetchProviderModels({ kind: 'openai', baseUrl, apiKey: 'key' })).toEqual(['a', 'z']);
    expect(requests[1].headers.authorization).toBe('Bearer key');
  });

  it.each([{ data: {} }, { error: 'unexpected' }, { data: [{ id: 'q', max_model_len: 4 }, null] }])(
    'rejects invalid primary lists without partially updating observations %j', async payload => {
      const { baseUrl, requests } = await serve(res => json(res, payload));
      const discovered = new Map<string, ModelLimits>([['q', { deployed: 300 }]]);
      const maxModelLenIds = new Set<string>();
      await expect(fetchProviderModels({ kind: 'openai-compatible', baseUrl, discovered, maxModelLenIds }))
        .rejects.toThrow(/Invalid provider model list/);
      expect(discovered.get('q')).toEqual({ deployed: 300 });
      expect(maxModelLenIds.size).toBe(0);
      expect(requests).toHaveLength(1);
    });

  it('rejects malformed JSON instead of falling through to another endpoint', async () => {
    const { baseUrl, requests } = await serve(res => { res.end('{"data":'); });
    await expect(fetchProviderModels({ kind: 'openai', baseUrl })).rejects.toThrow(SyntaxError);
    expect(requests).toHaveLength(1);
  });
});

describe('Capability probes', () => {
  const probeReply = { choices: [{ finish_reason: 'tool_calls', message: {
    reasoning_content: 'thinking', tool_calls: [{ id: 'tc', function: { name: 'probe_echo', arguments: '{"code":"OK42"}' } }],
  } }], usage: { prompt_tokens: 10, prompt_tokens_details: { cached_tokens: 7 } } };

  it('does not send images by default or treat plain text as a tool result', async () => {
    const { client, requests } = await serve(res => json(res, chat));
    const result = await probeCapabilities(client());
    expect(result).toMatchObject({ toolCall: false, promptCacheObserved: false, cachedPromptTokens: 0 });
    expect(result).not.toHaveProperty('visionSupported');
    expect(requests).toHaveLength(1);
    expect(requests[0].body).toHaveProperty('tools.0.function.name', 'probe_echo');
    expect(JSON.stringify(requests[0].body)).not.toContain('image_url');
  });

  it('sends a 1x1 PNG only on opt-in and retains tool-request cache observations', async () => {
    const { client, requests } = await serve((res, _, count) => json(res, count === 1 ? probeReply : chat));
    const api = client({ supportsVision: false });
    expect(await probeCapabilities(api, { probeVision: true })).toMatchObject({
      toolCall: true, promptCacheObserved: true, cachedPromptTokens: 7, visionSupported: true, reasoningReturned: true,
    });
    const messages = requests[1].body.messages as Array<{ content: Array<{ image_url: { url: string } }> }>;
    const url = messages[0].content[1].image_url.url;
    expect(url).toMatch(/^data:image\/png;base64,/);
    const png = Buffer.from(url.split(',')[1], 'base64');
    expect([png.readUInt32BE(16), png.readUInt32BE(20)]).toEqual([1, 1]);
    for (const req of requests) {
      expect(req.body).not.toHaveProperty('max_tokens');
      expect(req.body).not.toHaveProperty('max_completion_tokens');
    }
    expect(api.config.supportsVision).toBe(false);
  });

  it.each([400, 422])('returns unsupported for HTTP %i on the image request', async status => {
    const { client } = await serve((res, _, count) => count === 1 ? json(res, probeReply) : json(res, {}, status));
    expect(await probeCapabilities(client(), { probeVision: true })).toMatchObject({ visionSupported: false, toolCall: true });
  });

  it('propagates image authorization failures as inconclusive', async () => {
    const { client } = await serve((res, _, count) => count === 1 ? json(res, probeReply) : json(res, {}, 403));
    await expect(probeCapabilities(client(), { probeVision: true })).rejects.toThrow(/403/);
  });
});

describe('optional hint negotiation', () => {
  it.each(['prompt_cache_key', 'reasoning_effort', 'reasoning', 'thinking', 'stream_options',
    'parallel_tool_calls', 'verbosity'])('removes only %s and isolates all cache dimensions', async field => {
    const { requests, client } = await serve((res, _req, count) => count === 1
      ? json(res, { error: { message: "Unsupported parameter: '" + field + "'" } }, 400)
      : json(res, chat));
    const config = client().config;
    const body = { messages: input.messages, stream: true, [field]: true };
    const send = (override: Partial<ProviderConfig>) => {
      const target = { ...config, ...override };
      return postCompletion(target, target.baseUrl, body, {}).then(res => res.json());
    };
    await send({});
    await send({});
    await send({ id: 'another' });
    await send({ baseUrl: config.baseUrl + '/other' });
    await send({ model: 'another' });
    const stripped = { messages: input.messages, stream: true };
    expect(requests.map(r => r.body)).toEqual([body, stripped, stripped, body, body, body]);
  });

  it.each([
    { param: 'messages', message: 'Unsupported parameter: prompt_cache_key' },
    { message: 'Unknown field: prompt_cache_key_extra' },
    { message: 'Invalid tool_call format: unsupported field prompt_cache_key' },
    { message: 'Invalid API key', param: 'prompt_cache_key' },
    { message: 'Missing required field', param: 'prompt_cache_key' },
    { message: 'Unknown model', param: 'prompt_cache_key' },
    { type: 'authentication_error', param: 'prompt_cache_key' },
    { message: 'Invalid schema', param: 'tools' },
    { param: 'temperature' },
  ])('does not retry or poison capabilities for %j', async error => {
    const { requests, client } = await serve((res, _req, count) => count === 1
      ? json(res, { error }, 400) : json(res, chat));
    const request = { ...input, promptCacheKey: 'test' };
    await expect(client().complete(request)).rejects.toThrow('HTTP 400');
    await client().complete(request);
    expect(requests.map(r => r.body.prompt_cache_key)).toEqual(['test', 'test']);
  });
});
