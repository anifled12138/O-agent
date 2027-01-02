import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer, type RequestListener, type Server, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inflateSync } from 'node:zlib';
import { getRequestListener } from '@hono/node-server';
import { afterEach, expect, it } from 'vitest';
import {
  applyGeneration, catalog, createModelClient, fetchProviderModels, probeCapabilities,
  recommendReasoningEffort, requestBudget, type ModelLimits, type ProviderConfig,
} from '@harness/provider';
import { BudgetTracker } from '@harness/runtime';
import { HarnessServerApp } from '../src/app.js';

const servers: Server[] = [];
let app: HarnessServerApp | undefined;
let dir: string | undefined;
let api: string;

async function serve(handler: RequestListener) {
  const server = createServer(handler);
  servers.push(server);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing HTTP port');
  return 'http://127.0.0.1:' + address.port;
}

async function openApp() {
  if (app) await app.shutdown();
  dir ??= await mkdtemp(join(tmpdir(), 'm3-probe-'));
  app = new HarnessServerApp({
    dataDir: dir, runtimeId: 'm3', runtimeName: 'test', runtimeKind: 'local', masterSecret: 'test',
  });
  await app.init({ readOnly: true });
  api = await serve(getRequestListener(app.app.fetch)) + '/api/v2/';
  return app;
}

afterEach(async () => {
  await Promise.all(servers.splice(0).map(server => new Promise<void>((resolve, reject) => {
    server.close(error => error ? reject(error) : resolve());
    server.closeAllConnections();
  })));
  await app?.shutdown();
  app = undefined;
  if (dir) await rm(dir, { recursive: true, force: true, maxRetries: 5 });
  dir = undefined;
});

async function request<T = unknown>(path: string, body?: unknown, method = body ? 'POST' : 'GET', status = 200) {
  const response = await fetch(api + path, {
    method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  const result = await response.json() as T;
  expect(response.status, JSON.stringify(result)).toBe(status);
  return result;
}

function json(res: ServerResponse, body: unknown, status = 200) {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(body));
}

function config(baseUrl: string): ProviderConfig {
  return { id: 'local', name: 'Local', kind: 'openai-compatible', baseUrl, model: 'test', contextWindow: 8192 };
}

it('combines Ollama tags, live context and show metadata without loading an idle model', async () => {
  const shown: string[] = [];
  const baseUrl = await serve(async (req, res) => {
    if (req.url === '/api/tags') return json(res, { models: [{ name: 'q' }, { name: 'idle' }] });
    if (req.url === '/api/ps') return json(res, { models: [{ name: 'q', context_length: 16384 }] });
    if (req.url === '/api/show' && req.method === 'POST') {
      let text = '';
      for await (const chunk of req) text += chunk;
      shown.push(JSON.parse(text).model);
      return json(res, { capabilities: ['tools', 'vision', 'thinking'], model_info: { context_length: 65536 } });
    }
    json(res, {}, 404);
  });
  const discovered = new Map<string, ModelLimits>();
  expect(await fetchProviderModels({ kind: 'ollama', baseUrl, discovered })).toEqual(['idle', 'q']);
  expect(shown.slice().sort()).toEqual(['idle', 'q']);
  expect(discovered.get('q')).toMatchObject({
    native: 65536, deployed: 16384, tools: true, vision: true, reasoning: true, efforts: ['off', 'on'],
  });
});

it.each(['v1', 'v0'])('discovers LM Studio %s on a dynamic loopback port', async version => {
  const paths: string[] = [];
  const baseUrl = await serve((req, res) => {
    paths.push(req.url!);
    if (req.url === '/v1/models') return json(res, { data: [{ id: 'q' }, { id: 'second' }] });
    if (req.url === '/api/v1/models' && version === 'v1') return json(res, { models: [{
      key: 'q', max_context_length: 65536,
      loaded_instances: [{ id: 'first', config: { context_length: 16384 } }, { id: 'second', config: { context_length: 32768 } }],
      capabilities: { vision: true, trained_for_tool_use: true, reasoning: true },
    }] });
    if (req.url === '/api/v0/models') return json(res, { data: [{
      id: 'q', type: 'vlm', max_context_length: 65536, loaded_context_length: 16384, capabilities: ['tool_use'],
    }] });
    json(res, {}, 404);
  }) + '/v1';
  const discovered = new Map<string, ModelLimits>();
  await fetchProviderModels({ ...config(baseUrl), discovered });
  expect(paths).toEqual(['/v1/models', '/api/v1/models', ...(version === 'v0' ? ['/api/v0/models'] : [])]);
  expect(discovered.get('q')).toMatchObject({ native: 65536, deployed: 16384, vision: true, tools: true });
  if (version === 'v1') expect(discovered.get('second')).toMatchObject({ deployed: 32768, reasoning: true });
  expect(discovered.has('first')).toBe(false);
});

it('initializes new vLLM windows from max_model_len and preserves an existing smaller choice', async () => {
  const baseUrl = await serve((req, res) => {
    if (req.url === '/v1/models') return json(res, { data: [
      { id: 'test', owned_by: 'vllm', max_model_len: 131072 },
      { id: 'new', owned_by: 'vllm', max_model_len: 131072 },
      { id: 'alias', max_model_len: 98304 },
    ] });
    json(res, {}, 404);
  }) + '/v1';
  const server = await openApp();
  await request('providers', config(baseUrl));
  const result = await request('providers/fetch-models', { providerId: 'local' });
  expect(result).toMatchObject({ persisted: true, modelOptions: expect.arrayContaining([
    expect.objectContaining({ id: 'new', contextWindow: 131072, limits: { deployed: 131072 } }),
  ]) });
  expect(server.resolveModelClientForCli('local', 'test').config.contextWindow).toBe(8192);
  expect(server.resolveModelClientForCli('local', 'new').config.contextWindow).toBe(131072);
  expect(server.resolveModelClientForCli('local', 'alias').config.contextWindow).toBe(98304);
});

it.each([{ prompt_tokens_details: { cached_tokens: 21 } }, { prompt_cache_hit_tokens: 21 }])(
  'preserves cache usage %j in JSON and split SSE usage frames', async cache => {
    const base = await serve(async (req, res) => {
      let text = '';
      for await (const chunk of req) text += chunk;
      const usage = { prompt_tokens: 32, completion_tokens: 4, ...cache };
      if (!JSON.parse(text).stream) {
        return json(res, { choices: [{ message: { content: 'OK' }, finish_reason: 'stop' }], usage });
      }
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write('data: ' + JSON.stringify({ choices: [{ delta: { content: 'OK' }, finish_reason: 'stop' }], usage }) + '\n\n');
      res.end('data: {"choices":[],"usage":{"total_tokens":36}}\n\ndata: [DONE]\n\n');
    });
    const client = createModelClient(config(base + '/v1'));
    const input = { messages: [{ role: 'user' as const, content: 'test' }] };
    for (const response of [await client.complete(input), await client.streamComplete!(input, {})]) {
      expect(response.usage).toEqual({ promptTokens: 32, completionTokens: 4, cachedPromptTokens: 21, totalTokens: 36 });
    }
  },
);

async function probeServer(onTool?: () => void) {
  const images: string[] = [];
  const auth: Array<string | undefined> = [];
  const settings = { imageStatus: 200, truncated: false, emptyImageReply: false, textOnly: false };
  const baseUrl = await serve(async (req, res) => {
    if (req.url !== '/v1/chat/completions') return json(res, {}, 404);
    auth.push(req.headers.authorization);
    let text = '';
    for await (const chunk of req) text += chunk;
    const body = JSON.parse(text);
    if (body.tools?.[0]?.function.name === 'probe_echo') {
      onTool?.();
      if (settings.textOnly) return json(res, { choices: [{ finish_reason: 'stop', message: { content: 'OK42' } }] });
      return json(res, {
        choices: [{ finish_reason: settings.truncated ? 'length' : 'tool_calls', message: {
          reasoning_content: 'private reasoning',
          tool_calls: [{ id: 'echo', function: { name: 'probe_echo', arguments: '{"code":"OK42"}' } }],
        } }],
        usage: { prompt_tokens: 100, prompt_tokens_details: { cached_tokens: 64 } },
      });
    }
    const image = body.messages[0].content[1]?.image_url?.url;
    if (!image) return json(res, { error: 'missing image input' }, 400);
    images.push(image);
    if (settings.imageStatus !== 200) return json(res, { error: 'image rejected' }, settings.imageStatus);
    if (settings.emptyImageReply) return json(res, { error: 'upstream failure' });
    json(res, { choices: [{ finish_reason: 'stop', message: { content: 'OK' } }] });
  }) + '/v1';
  return { baseUrl, images, auth, settings };
}

const apply = { providerId: 'local', probe: true, probeVision: true, apply: true };

it('sends a real transparent PNG only on opt-in and restores verified runtime capabilities after restart', async () => {
  const { baseUrl, images } = await probeServer();
  const client = createModelClient({ ...config(baseUrl), supportsVision: false });
  const probe = await probeCapabilities(client);
  expect(probe).not.toHaveProperty('visionSupported');
  expect(images).toHaveLength(0);
  const expected = {
    toolCall: true, reasoningReturned: true, truncated: false, promptCacheObserved: true,
    cachedPromptTokens: 64, latencyMs: expect.any(Number), visionSupported: true,
  };
  expect(await probeCapabilities(client, { probeVision: true })).toMatchObject(expected);
  expect(client.config.supportsVision).toBe(false);
  expect(images[0]).toMatch(/^data:image\/png;base64,/);
  const png = Buffer.from(images[0].split(',')[1], 'base64');
  expect([png.readUInt32BE(16), png.readUInt32BE(20), png[25]]).toEqual([1, 1, 6]);
  expect(inflateSync(png.subarray(41, 41 + png.readUInt32BE(33))).at(-1)).toBe(0);

  const server = await openApp();
  await request('providers', { ...config(baseUrl), apiKey: 'test-credential' });
  await request('providers/test', { ...apply, apply: false });
  expect(server.store.getProvider('local')?.models[0].supportsVision).toBe(false);
  const result = await request('providers/test', { ...apply, baseUrl: baseUrl + '/' });
  const model = { id: 'test', supportsReasoning: true, supportsVision: true, limits: { tools: true, vision: true } };
  expect(result).toMatchObject({ probe: expected, applied: true, provider: { models: [model] } });
  expect(JSON.stringify(result)).not.toMatch(/encryptedApiKey|test-credential|private reasoning/);
  expect(server.store.getProvider('local')?.models[0]).toMatchObject(model);
  const fresh = await openApp();
  expect(fresh.store.getProvider('local')?.models[0]).toMatchObject(model);
  expect(fresh.resolveModelClientForCli('local').config).toMatchObject({
    supportsVision: true, limits: { tools: true, vision: true }, apiKey: 'test-credential',
  });
});

it('preserves untested vision and prior reasoning when the tool probe only returns text', async () => {
  const { baseUrl, settings } = await probeServer();
  const server = await openApp();
  await request('providers', config(baseUrl));
  await request('providers/test', apply);
  settings.textOnly = true;
  expect(await request('providers/test', { ...apply, probeVision: false })).toMatchObject({
    applied: true, probe: { toolCall: false, reasoningReturned: false, promptCacheObserved: false, cachedPromptTokens: 0 },
  });
  expect(server.store.getProvider('local')?.models[0]).toMatchObject({
    supportsReasoning: true, supportsVision: true, limits: { tools: false, vision: true },
  });
});

it('does not overwrite a provider edited during a probe', async () => {
  const server = await openApp();
  const other = await probeServer();
  const { baseUrl } = await probeServer(() => {
    server.store.saveProvider(config(other.baseUrl), null);
  });
  await request('providers', config(baseUrl));
  expect(await request('providers/test', apply)).toMatchObject({ applied: false });
  expect(server.resolveModelClientForCli('local').config).toMatchObject({
    baseUrl: other.baseUrl, supportsVision: false,
  });
});

it('distinguishes image rejection from inconclusive probes and never applies to another endpoint or model', async () => {
  const { baseUrl, settings } = await probeServer();
  const other = await probeServer();
  const server = await openApp();
  await request('providers', { ...config(baseUrl), apiKey: 'test-credential' });
  const read = () => server.store.getProvider('local')!.models[0];
  const prior = read();
  expect(await request('providers/test', { ...apply, baseUrl: other.baseUrl })).toMatchObject({ applied: false });
  expect(other.auth).toEqual([undefined, undefined]);
  expect(await request('providers/test', { ...apply, model: 'unknown' })).toMatchObject({ applied: false });
  settings.truncated = true;
  expect(await request('providers/test', apply)).toMatchObject({ applied: false, probe: { truncated: true } });
  expect(read()).toEqual(prior);
  settings.truncated = false;
  await request('providers/test', apply);
  settings.emptyImageReply = true;
  expect(await request('providers/test', apply, 'POST', 400)).toMatchObject({ ok: false });
  settings.emptyImageReply = false;
  settings.imageStatus = 403;
  expect(await request('providers/test', apply, 'POST', 400)).toMatchObject({ ok: false });
  expect(read().supportsVision).toBe(true);
  for (const status of [400, 422]) {
    settings.imageStatus = status;
    expect(await request('providers/test', apply)).toMatchObject({ applied: true, probe: { visionSupported: false } });
    expect(read()).toMatchObject({ supportsVision: false, limits: { vision: false, tools: true } });
  }
});

it('rolls back a failed provider readback including the policy used on subsequent saves', async () => {
  const { baseUrl } = await probeServer();
  const server = await openApp();
  await request('providers', {
    ...config(baseUrl), models: [{ id: 'test', enabled: true, contextWindow: 8192, supportsVision: false }],
  });
  const prior = server.store.getProvider('local')!;
  const db = server.store.getRawDb();
  db.exec(`CREATE TRIGGER reject_probe AFTER UPDATE OF models_json ON providers
    BEGIN UPDATE providers SET models_json = OLD.models_json WHERE id = NEW.id; END`);
  expect(await request('providers/test', apply, 'POST', 400)).toMatchObject({ ok: false });
  db.exec('DROP TRIGGER reject_probe');
  expect(server.store.getProvider('local')).toEqual(prior);
  await request('providers/local', { name: 'Renamed', models: prior.models }, 'PUT');
  expect(server.store.getProvider('local')?.models).toEqual(prior.models);
});

it('keeps vendor ceilings and thinking modes scoped to catalog models', () => {
  for (const id of ['deepseek-chat', 'deepseek-reasoner']) {
    expect(catalog('deepseek', id)).toMatchObject({
      native: 128000, output: id === 'deepseek-chat' ? 8192 : 65536,
      reasoning: id === 'deepseek-reasoner', tools: true, vision: false,
    });
  }
  for (const id of ['claude-sonnet-4-6', 'claude-opus-4-6']) {
    expect(catalog('anthropic', id)).toMatchObject({ native: 200000, output: 64000, vision: true, thinkingMode: 'adaptive' });
  }
  for (const id of ['gemini-2.5-flash', 'gemini-2.5-pro-preview-05-06', 'gemini-3-pro-preview', 'gemini-3.1-flash-lite-preview']) {
    expect(catalog('gemini', id)).toMatchObject({
      native: 1048576, output: 65536, vision: true, thinkingMode: id.includes('2.5') ? 'budget' : 'level',
    });
  }
  expect(catalog('openai-compatible', 'deepseek-reasoner')).toMatchObject({
    native: 128000, output: 65536, reasoning: true, tools: true,
  });
  expect(catalog('openai-compatible', 'claude-sonnet-4-6').thinkingMode).toBeUndefined();
  expect(catalog('openai-compatible', 'proxy-deepseek-reasoner')).toEqual({});
});

it('shares stage recommendations with auto budgeting and retains explicit effort on the wire', () => {
  const limits = catalog('openai', 'gpt-5');
  const advise = (prompt: string) => recommendReasoningEffort({ prompt, limits });
  expect(advise('read')).toMatchObject({ stage: 'trivial', level: 'low', effort: 'low' });
  expect(advise('plan')).toMatchObject({ stage: 'plan', level: 'high' });
  expect(advise('implement')).toMatchObject({ stage: 'implement', effort: 'medium' });
  expect(recommendReasoningEffort({ prompt: 'read', consecutiveFailures: 1, limits })).toMatchObject({ stage: 'debug', effort: 'high' });
  expect(recommendReasoningEffort({ prompt: 'read', retry: true, tight: true, limits })).toMatchObject({ stage: 'verify', effort: 'low' });
  expect(recommendReasoningEffort({ prompt: 'refactor', limits: { efforts: ['low', 'medium'] } }))
    .toMatchObject({ level: 'high', effort: 'medium' });
  expect(recommendReasoningEffort({ prompt: 'debug' })).toBeUndefined();
  const usage = new BudgetTracker().usage;
  const task = { prompt: 'debug', retry: false };
  const auto = { ...config('http://localhost/v1'), effort: 'auto', limits };
  const { stage, effort, reason } = advise(task.prompt)!;
  expect(requestBudget(auto, usage, 100, undefined, task).decision).toMatchObject({ stage, effort, reason });
  for (const [explicit, input] of [['low', 100], ['high', 8000]] as const) {
    const model = { ...auto, effort: explicit };
    const budget = requestBudget(model, usage, input, undefined, task);
    expect(budget.decision).toBeUndefined();
    const body = {};
    applyGeneration(body, model, budget.maxTokens, budget.decision?.effort);
    expect(body).toMatchObject({ reasoning_effort: explicit });
  }
});

it('persists all three session presets and reads back compaction savings and summary across restart', async () => {
  const summary = 'Preserve the deployment settings and verification steps.';
  const baseUrl = await serve((req, res) => {
    req.resume();
    json(res, { choices: [{ finish_reason: 'stop', message: { content: summary } }] });
  }) + '/v1';
  const server = await openApp();
  await request('providers', config(baseUrl));
  const { session } = await request<{ session: { id: string } }>('sessions', { providerId: 'local' });
  const path = 'sessions/' + session.id;
  for (const compressAt of [65, 75, 85]) {
    await request(path, { compressAt }, 'PATCH');
    expect(server.store.getSession(session.id)?.compressAt).toBe(compressAt);
    expect(await request(path)).toMatchObject({ contextStats: { compressAt } });
  }
  expect(await request(path + '/compact', {})).toMatchObject({ compacted: false, savedPercent: 0, savedTokens: 0 });
  for (let i = 0; i < 8; i++) {
    server.store.saveMessage({
      id: 'm' + i, sessionId: session.id, role: i % 2 ? 'assistant' : 'user',
      content: 'history '.repeat(300), toolCalls: [], createdAt: new Date(1000 * i).toISOString(),
    });
  }
  const result = await request<{ beforeTokens: number; afterTokens: number; summary: string }>(
    path + '/compact', { keepRecentCount: 2 },
  );
  const savedTokens = result.beforeTokens - result.afterTokens;
  expect(savedTokens).toBeGreaterThan(0);
  expect(result).toMatchObject({
    ok: true, compacted: true, savedTokens, savedPercent: Math.round(100 * savedTokens / result.beforeTokens),
    summary, method: 'model',
  });
  expect(server.store.getSession(session.id)?.compactedSummary).toBe(result.summary);
  await openApp();
  expect(await request(path)).toMatchObject({
    session: { compressAt: 85, compactedSummary: result.summary, compactedUpToMessageId: 'm5' },
    contextStats: { estimatedTokens: result.afterTokens, activeMessageCount: 2, compressAt: 85 },
  });
});
