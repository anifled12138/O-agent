import { afterEach, it, expect, vi } from 'vitest';
import { HttpModelClient, applyGeneration, catalog, constrain, fetchProviderModels, requestBudget,
  type ModelLimits, type ProviderConfig } from '../src/index.js';
import { BudgetTracker } from '@harness/runtime';

function cfg(kind: ProviderConfig['kind'], model: string, effort = 'high'): ProviderConfig {
  return { kind, model, effort, baseUrl: 'https://example.test', name: 'test', id: 'test',
    contextWindow: 10000, maxTokens: 4096, limits: catalog(kind, model) };
}
const body = (config: ProviderConfig, max = 2048) => {
  const result = {};
  applyGeneration(result, config, max);
  return result;
};

afterEach(() => { vi.restoreAllMocks(); });

it('maps advertised levels for OpenAI, DeepSeek, adaptive and budget-based Claude', () => {
  expect(body(cfg('openai','gpt-5'))).toEqual({ max_completion_tokens: 2048, reasoning_effort: 'high' });
  expect(body(cfg('deepseek','deepseek-v4-pro'))).toMatchObject({ thinking: {type:'enabled'}, reasoning_effort:'high' });
  expect(body(cfg('deepseek','deepseek-v4-pro','off'))).toEqual({ max_tokens:2048, thinking:{type:'disabled'} });
  expect(body(cfg('anthropic','claude-sonnet-4-6'))).toEqual({ max_tokens:2048, thinking:{type:'adaptive'}, output_config:{effort:'high'} });
  const old = cfg('anthropic','claude-3-7-sonnet-20250219');
  expect(body(old)).toEqual({ max_tokens:2048, thinking:{ type:'enabled', budget_tokens:1536 } });
  expect(body(old,1024)).toEqual({ max_tokens:1024 });
  expect(body({ ...old, effort:'off' })).toMatchObject({ thinking: { type: 'disabled' } });
  expect(body(cfg('openai','proxy-gpt-5'))).toEqual({ max_tokens:2048 });

  // OpenAI-compatible reasoning models enabled by the user get standard effort tiers.
  const compat = constrain(
    { id: 'glm-5.2', enabled: true, contextWindow: 786432, supportsVision: true, supportsReasoning: true },
    'openai-compatible',
    'https://proxy.example/v1',
    { deployed: 786432, output: 786432 },
  );
  expect(compat.limits?.efforts).toEqual(['off', 'low', 'medium', 'high']);
  expect(body({ ...cfg('openai-compatible', 'glm-5.2', 'medium'), limits: compat.limits })).toEqual({
    max_tokens: 2048,
    reasoning_effort: 'medium',
  });
  expect(body({ ...cfg('openai-compatible', 'glm-5.2', 'off'), limits: compat.limits })).toEqual({
    max_tokens: 2048,
  });
});

it('maps Gemini budgets, levels and compatibility endpoints separately', () => {
  const g = cfg('gemini','gemini-2.5-flash','low');
  expect(body(g)).toEqual({ generationConfig: { maxOutputTokens:2048, thinkingConfig: { thinkingBudget:512 } } });
  expect(body({ ...g, effort:'off' })).toMatchObject({ generationConfig: { thinkingConfig: { thinkingBudget:0 } } });
  expect(body(cfg('gemini','gemini-3-pro-preview'))).toEqual({ generationConfig: { maxOutputTokens:2048, thinkingConfig: { thinkingLevel:'HIGH' } } });
  expect(body({ ...g, baseUrl: 'https://example.test/v1beta/openai' })).toEqual({ max_tokens:2048, reasoning_effort:'low' });
});

it('uses actual native Gemini transport, stream usage and thought signatures across tool turns', async () => {
  const frames = [{ candidates:[{content:{parts:[{text:'checking',thought:true}]}}] },
    { candidates:[{ finishReason:'STOP', content:{ parts:[{functionCall:{name:'read_file',args:{path:'x'}},thoughtSignature:'signature'}] }}],
      usageMetadata:{promptTokenCount:60, candidatesTokenCount:10, thoughtsTokenCount:20} }];
  const send = vi.spyOn(globalThis,'fetch').mockImplementation(async () =>
    new Response(frames.map(f => 'data: ' + JSON.stringify(f) + '\n\n').join(''), { headers: { 'Content-Type':'text/event-stream' } }));
  const client = new HttpModelClient(cfg('gemini','gemini-3-flash-preview'));
  const res = await client.streamComplete({ messages:[{role:'user',content:'check'}] }, {});
  expect(send.mock.calls[0][0]).toBe('https://example.test/v1beta/models/gemini-3-flash-preview:streamGenerateContent?alt=sse');
  expect(res.usage.totalTokens).toBe(90);
  expect(res.reasoning).toBe('checking');
  await client.complete({ messages:[{role:'assistant',content:'',toolCalls:res.toolCalls},{role:'tool',toolName:'read_file',content:'ok'}] });
  expect(JSON.parse(String(send.mock.calls[1][1]?.body))).toMatchObject({
    contents:[{parts:[{thoughtSignature:'signature'}]},{parts:[{functionResponse:{name:'read_file'}}]}],
    generationConfig:{thinkingConfig:{thinkingLevel:'HIGH'}},
  });
});

it('discovers Ollama boolean and level controls, and emits native think with a bounded num_predict', async () => {
  const discovered = new Map<string, ModelLimits>();
  const send = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
    if (String(url).endsWith('/api/chat')) return Response.json({ done:true, message:{content:'ok',thinking:'reason'} });
    if (String(url).endsWith('/api/show')) return Response.json({ capabilities:['thinking'], thinking:{
      values: JSON.parse(String(init?.body)).model === 'q' ? [false,true] : ['low','medium','high'] } });
    if (String(url).endsWith('/api/ps')) return Response.json({models:[{name:'q'},{name:'g'}]});
    return Response.json({data:[{id:'q'},{id:'g'}]});
  });
  await fetchProviderModels({kind:'ollama',baseUrl:'http://localhost:11434/v1',discovered});
  const q = { ...cfg('ollama','q','on'), limits:discovered.get('q') };
  expect(body(q)).toEqual({ options:{num_predict:2048}, think:true });
  expect(body({ ...q, effort:'off' })).toMatchObject({think:false});
  expect(body({ ...cfg('ollama','g'), limits:discovered.get('g') })).toMatchObject({think:'high'});
  const res = await new HttpModelClient(q).complete({messages:[{role:'user',content:'hello'}]});
  expect(send.mock.calls.at(-1)?.[0]).toBe('https://example.test/api/chat');
  expect(res.reasoning).toBe('reason');
});

it('records stage, model and selection rationale and lets tight budgets override retries', () => {
  const config = cfg('openai','gpt-5','auto');
  const usage = new BudgetTracker().usage;
  const decide = (prompt: string, retry = false, input = 100) => requestBudget(config, usage, input, 20000, {prompt,retry}).decision;
  expect(decide('规划')).toMatchObject({stage:'plan', effort:'high', modelId:'gpt-5', autoSelected:true});
  expect(decide('实现')).toMatchObject({stage:'implement', effort:'medium'});
  expect(decide('排障')).toMatchObject({stage:'debug', effort:'high'});
  expect(decide('读取')).toMatchObject({stage:'trivial', effort:'low'});
  expect(decide('读取', true)).toMatchObject({stage:'verify', effort:'high'});
  expect(decide('读取', true, 9200)).toMatchObject({stage:'verify', effort:'low', reason:'预算余量较少'});
});

it('lowers automatic effort at 20% remaining or below 1024 output tokens, even on retry', () => {
  const config = cfg('openai','gpt-5-mini','auto');
  const usage = new BudgetTracker().usage;
  const task = { prompt: '重构', retry: true };
  const effort = (input: number, maxTokens = 4096, limit?: number) =>
    requestBudget({ ...config, maxTokens }, usage, input, limit, task).decision?.effort;
  expect(effort(7999)).toBe('high');
  expect(effort(8000)).toBe('low');
  expect(effort(100, 1024)).toBe('high');
  expect(effort(100, 1023)).toBe('low');
  usage.totalTokens = 7000;
  expect(effort(999, 4096, 10000)).toBe('high');
  expect(effort(1000, 4096, 10000)).toBe('low');
});

it('discovers native Gemini and legacy Claude thinking controls from server metadata', async () => {
  const gemini = new Map<string, ModelLimits>();
  const claude = new Map<string, ModelLimits>();
  vi.spyOn(globalThis, 'fetch').mockImplementation(async url => String(url).includes('/v1beta/')
    ? Response.json({ models:[{ name:'models/gemini-2.5-pro', thinking:true, inputTokenLimit:10000 }] })
    : Response.json({ data:[{ id:'custom-claude', capabilities:{thinking:{supported:true}} }] }));
  await fetchProviderModels({kind:'gemini',baseUrl:'https://example.test',discovered:gemini});
  await fetchProviderModels({kind:'anthropic',baseUrl:'https://example.test',apiKey:'test',discovered:claude});
  expect(gemini.get('gemini-2.5-pro')).toMatchObject({reasoning:true,thinkingMode:'budget',efforts:['low','medium','high']});
  expect(claude.get('custom-claude')).toMatchObject({reasoning:true,thinkingMode:'budget'});
});

it('retains per-step stage decisions in serializable run usage with a compact last decision', async () => {
  const { requestBudget: runtimeBudget } = await import('../../runtime/src/request-budget.js');
  const usage = new BudgetTracker().usage;
  const model = cfg('openai','gpt-5','auto');
  runtimeBudget(model,usage,100,20000,{prompt:'规划',retry:false});
  usage.modelRequests++;
  usage.steps++;
  const retry = runtimeBudget(model,usage,100,20000,{prompt:'规划',retry:true});
  expect(retry.decision).toEqual({effort:'high',reason:'验收失败后重跑'});
  expect(JSON.parse(JSON.stringify(usage))).toMatchObject({reasoningSteps:[
    {step:1, stage:'plan', effort:'high'}, {step:2, stage:'verify', effort:'high'},
  ]});
});
