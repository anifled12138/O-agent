import { it, expect, vi } from 'vitest';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Microkernel } from '@harness/kernel';
import { applyGeneration, constrain, MockModelClient, type ModelOption } from '@harness/provider';
import { runAgentRuntime } from '@harness/runtime';
import { HarnessServerApp } from '../src/app.js';
import { hydrateMessageForModel } from '../src/agent-runner.js';
import { visionBridgePlugin, type VisionBridge } from '../src/plugins/vision-bridge.js';

it('retains Ollama deployment limits across restart and ignores submitted ceilings', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'o-model-'));
  const make = () => new HarnessServerApp({ dataDir: dir, runtimeId: 'policy', runtimeName: 'test', runtimeKind: 'local', masterSecret:'test' });
  const app = make();
  await app.init();
  const baseUrl = 'http://localhost:11434/v1';
  const cfg = { id:'local', kind:'ollama' as const, name:'Local', baseUrl, model:'q:latest', contextWindow: 999999 };
  const spy = vi.spyOn(globalThis, 'fetch').mockImplementation(async url => String(url).endsWith('/api/ps')
    ? Response.json({ models:[{name:cfg.model, context_length:4096}] })
    : String(url).endsWith('/api/show')
      ? Response.json({ capabilities:['completion','tools'], model_info:{'general.architecture':'q','q.context_length':32768} })
      : Response.json({ data:[{id:cfg.model}] }));
  let models: ModelOption[];
  try {
    const res = await app.app.request('/api/v2/providers/fetch-models', {
      method:'POST', body: JSON.stringify(cfg), headers:{'Content-Type':'application/json'},
    });
    models = (await res.json() as {modelOptions:ModelOption[]}).modelOptions;
    expect(models[0].contextWindow).toBe(4096);
    expect(models[0].limits).toMatchObject({ native:32768, deployed:4096, tools:true, vision:false });
  } finally { spy.mockRestore(); }
  const model = { ...models[0], enabled:true, contextWindow:1000000,
    limits:{deployed:1000000, vision:true}, supportsVision:true, maxTokens:1024, taskTokens:40000, compressAt:65,
    rates: { input: 2, cached: 1, output: 4, budget: 1 } };
  const saved = await app.app.request('/api/v2/providers', {
    method:'POST', body:JSON.stringify({ ...cfg, models:[model] }), headers:{'Content-Type':'application/json'},
  });
  expect((await saved.json() as { provider: { models: ModelOption[] } }).provider.models[0]).not.toHaveProperty('rates');
  const stored = app.store.ops.db.prepare('SELECT models_json FROM providers WHERE id=?').get(cfg.id);
  expect(JSON.parse(String(stored?.models_json))[0]).not.toHaveProperty('rates');
  // Simulate an existing installation with a legacy model option.
  app.store.ops.db.prepare("UPDATE providers SET models_json=json_set(models_json,'$[0].rates',json(?)) WHERE id=?")
    .run(JSON.stringify(model.rates), cfg.id);
  expect((await app.app.request('/api/v2/providers/prices')).status).toBe(404);
  expect((await app.app.request('/api/v2/providers/prices/refresh', { method:'POST' })).status).toBe(404);
  expect(app.kernel.getService('vision.ocr')).toBeUndefined();
  await app.pluginCenter.togglePlugin('core:vision-bridge', true);
  await app.shutdown();
  const second = make();
  await second.init();
  expect(second.store.getProvider(cfg.id)?.models[0]).not.toHaveProperty('rates');
  const config = second.resolveModelClientForCli('local').config;
  expect(config).not.toHaveProperty('rates');
  expect(config).toMatchObject({
    supportsVision:false, contextWindow:4096, maxTokens:1024, taskTokens:40000, compressAt:65,
  });
  expect(second.kernel.getService('vision.ocr')).toBeTypeOf('function');
  await second.pluginCenter.togglePlugin('core:vision-bridge',false);
  expect(second.kernel.getService('vision.ocr')).toBeUndefined();
  await second.shutdown();
});

it('applies only supported effort parameters, respects user window override over catalog, and clamps per-request output', () => {
  const m = {id:'gpt-5', enabled:true, contextWindow:1000000, supportsReasoning:true, supportsVision:true, effort:'high', maxTokens:2000};
  const option = constrain(m,'openai','');
  expect(option.contextWindow).toBe(1000000);
  expect(option.limits?.native).toBe(400000);
  expect(constrain({...m, contextWindow: 0},'openai','').contextWindow).toBe(400000);
  const body = {temperature:0.2};
  applyGeneration(body,{...option,kind:'openai',name:'test',baseUrl:'',model:m.id},5000);
  expect(body).toEqual({max_completion_tokens:2000,reasoning_effort:'high'});
  const ds = constrain({...m,id:'deepseek-v4-pro',effort:'off'},'deepseek','');
  const d = {};
  applyGeneration(d,{...ds,kind:'deepseek',name:'test',baseUrl:'',model:ds.id},500);
  expect(d).toEqual({thinking:{type:'disabled'},max_tokens:500});
  expect(constrain({...m,id:'unknown',supportsReasoning:false},'openai-compatible','').effort).toBeUndefined();
  expect(constrain({...m,id:'unknown',supportsReasoning:true,effort:'xhigh'},'openai-compatible','').effort).toBeUndefined();
  expect(constrain({...m,id:'unknown',supportsReasoning:true,effort:'high'},'openai-compatible','').effort).toBe('high');
});

it('hydrates openai-compatible relay models and lookup endpoint from models.dev catalog', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'o-lookup-'));
  const app = new HarnessServerApp({ dataDir: dir, runtimeId: 'lookup', runtimeName: 'test', runtimeKind: 'local', masterSecret: 'test' });
  await app.init();
  try {
    const lookupRes = await app.app.request('/api/v2/models/lookup?id=MiniMax%2FMiniMax-M1&kind=openai-compatible');
    expect(lookupRes.status).toBe(200);
    const lookupBody = await lookupRes.json() as { defaults: { contextWindow: number }; limits: { output?: number }; catalog: { modelCount: number } };
    expect(lookupBody.defaults.contextWindow).toBe(1000000);
    expect(lookupBody.limits.output).toBe(128000);
    expect(lookupBody.catalog.modelCount).toBeGreaterThan(1000);

    const spy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(Response.json({
      data: [{ id: 'MiniMax/MiniMax-M1' }, { id: 'ZHIPU/glm-4.5' }],
    }));
    try {
      const fetchRes = await app.app.request('/api/v2/providers/fetch-models', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ kind: 'openai-compatible', baseUrl: 'https://relay.example/v1', apiKey: 'sk-test' }),
      });
      const fetched = await fetchRes.json() as { ok: boolean; modelOptions: ModelOption[] };
      expect(fetched.ok).toBe(true);
      const mm = fetched.modelOptions.find((x) => x.id === 'MiniMax/MiniMax-M1');
      const glm = fetched.modelOptions.find((x) => x.id === 'ZHIPU/glm-4.5');
      expect(mm?.contextWindow).toBe(1000000);
      expect(glm?.contextWindow).toBe(131072);
      expect(glm?.supportsReasoning).toBe(true);
    } finally {
      spy.mockRestore();
    }
  } finally {
    await app.shutdown();
  }
});

it('enforces task tokens before and after requests and counts cache hits within the input', async () => {
  const usage = {promptTokens:100, cachedPromptTokens:80, completionTokens:10, totalTokens:110};
  const model = new MockModelClient(() => ({ content:'done', model:'test', latencyMs:1, finishReason:'stop',
    toolCalls:[], usage }));
  const run = () => runAgentRuntime({ modelClient:model,kernel:new Microkernel('test'),sessionId:'test',
    userPrompt:'hello',systemPrompt:'test',workspaceDir:tmpdir() });
  model.config.taskTokens = 1;
  expect((await run()).run).toMatchObject({status:'budget_exhausted', budgetExhaustionReason:'max_total_tokens',
    usage:{modelRequests:0, totalTokens:0}});
  model.config.taskTokens = 109;
  expect((await run()).run).toMatchObject({status:'budget_exhausted', budgetExhaustionReason:'max_total_tokens',
    usage:{...usage, modelRequests:1}});
  model.config.taskTokens = 110;
  const result = await run();
  expect(result.run).toMatchObject({status:'completed', usage:{...usage, modelRequests:1}});
  expect(result.usage).toEqual(usage);
});

it('uses cached OCR only for text models and retains paths on failure', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'o-ocr-'));
  await writeFile(join(dir,'a.png'), 'fixture');
  const msg = {id:'1',sessionId:'s',role:'user' as const,content:'read',createdAt:'',toolCalls:[],
    attachments:[{id:'p',kind:'image' as const,relPath:'a.png',name:'a.png',size:7,mimeType:'image/png'}]};
  const kernel = new Microkernel('ocr');
  const read = vi.fn(async () => 'EXAMPLE');
  await kernel.mountPlugin(visionBridgePlugin(read));
  const ocr = kernel.getService<VisionBridge>('vision.ocr');
  expect((await hydrateMessageForModel(msg,dir,true,ocr)).attachments?.[0].dataUrl).toContain('base64');
  expect(read).not.toHaveBeenCalled();
  for (let i=0;i<2;i++) expect((await hydrateMessageForModel(msg,dir,false,ocr)).content).toContain('EXAMPLE');
  expect(read).toHaveBeenCalledTimes(1);
  expect((await hydrateMessageForModel(msg,dir,false,async()=>{throw Error()})).content).toMatch(/OCR 失败.*a.png/);
});
