import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { it,expect,vi } from 'vitest';
import { fetchProviderModels, type ModelLimits, applyGeneration, constrain, catalog } from '@harness/provider';
import { HarnessServerApp } from '../src/app.js';

it('reads native and active LM Studio limits and uses explicit effort support from compatible endpoints', async () => {
  const observed = new Map<string,ModelLimits>();
  const spy = vi.spyOn(globalThis,'fetch').mockImplementation(async url =>
    String(url).endsWith('/api/v1/models') ? Response.json({models:[{
      key:'local-model',max_context_length:65536,loaded_instances:[{id:'local-model',config:{context_length:4096}}],
      capabilities:{vision:false,trained_for_tool_use:true},
    }]}) : Response.json({data:[{id:'local-model',supported_reasoning_efforts:['low','high','invented']},
      {id:'vllm-model',max_model_len:24576}]}));
  try {
    await fetchProviderModels({kind:'openai-compatible',baseUrl:'http://localhost:1234/v1',discovered:observed});
    expect(observed.get('local-model')).toMatchObject({native:65536,deployed:4096,vision:false,tools:true,efforts:['low','high']});
    expect(observed.get('vllm-model')).toMatchObject({deployed:24576});
  } finally { spy.mockRestore(); }
});

it('constrains explicitly reported effort levels and adapts Anthropic requests', async () => {
  const limits = new Map<string,ModelLimits>();
  const spy = vi.spyOn(globalThis,'fetch').mockResolvedValue(Response.json({data:[{
    id:'claude-test',max_input_tokens:100000,max_tokens:4096,capabilities:{
      image_input:{supported:true},thinking:{supported:true,types:{adaptive:{supported:true}}},
      effort:{low:{supported:true},medium:{supported:false},high:{supported:true}},
    },
  }]}));
  try {
    await fetchProviderModels({kind:'anthropic',baseUrl:'https://example.org',discovered:limits});
    const config = constrain({id:'claude-test',enabled:true,contextWindow:200000,supportsReasoning:true,
      supportsVision:true,maxTokens:8192,effort:'high'},'anthropic','',limits.get('claude-test'));
    expect(config.limits?.efforts).toEqual(['low','high']);
    const body = {};
    applyGeneration(body,{...config,kind:'anthropic',model:config.id,name:'claude',baseUrl:''});
    expect(body).toEqual({max_tokens:4096,thinking:{type:'adaptive'},output_config:{effort:'high'}});
    expect(catalog('openai','gpt-5.4').efforts).toContain('xhigh');
    expect(catalog('deepseek','deepseek-v4-pro').vision).toBe(false);
  } finally {spy.mockRestore();}
});

it('validates chat effort, sends it upstream and restores the saved model default on the next turn',async()=>{
  const dataDir = await mkdtemp(join(tmpdir(), 'o-effort-'));
  const create = () => new HarnessServerApp({dataDir,runtimeId:'effort-test',runtimeName:'Test',runtimeKind:'local',masterSecret:'test'});
  const app = create();
  let sessionId: string;
  await app.init();
  const post = (path:string,body:unknown)=>app.app.request('/api/v2/'+path,{
    method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body),
  });
  const calls:Record<string,unknown>[] = [];
  const spy = vi.spyOn(globalThis,'fetch').mockImplementation(async (_url,init)=>{
    const body = JSON.parse(String(init?.body));
    if (body.tools?.[0]?.function?.name === 'probe_echo') {
      expect(body.max_completion_tokens).toBeUndefined();
      return Response.json({model:'gpt-5.2',choices:[{finish_reason:'tool_calls',message:{
        content:null,reasoning_content:'private test value',
        tool_calls:[{id:'probe',function:{name:'probe_echo',arguments:'{"code":"OK42"}'}}],
      }}]});
    }
    calls.push(body);
    return Response.json({model:'gpt-5.2',choices:[{finish_reason:'stop',message:{role:'assistant',content:'OK'}}],
      usage:{prompt_tokens:4,completion_tokens:1,total_tokens:5}});
  });
  try {
    const local = await post('providers',{id:'local',kind:'openai-compatible',name:'Local',baseUrl:'http://127.0.0.1:8000/v1',model:'q'});
    expect(local.status).toBe(200);
    expect(app.resolveModelClientForCli('local').config.contextWindow).toBe(128000);
    const saved = await post('providers',{id:'cloud',kind:'openai',name:'OpenAI',apiKey:'fake',model:'gpt-5.2',baseUrl:'https://example.org/v1',
      models:[{id:'gpt-5.2',enabled:true,contextWindow:1000000,supportsVision:true,supportsReasoning:true,effort:'auto'}]});
    expect(saved.status).toBe(200);
    expect(app.resolveModelClientForCli('cloud').config.contextWindow).toBe(400000);
    const probe = await post('providers/test',{providerId:'cloud',probe:true});
    const info = await probe.json();
    expect(info).toMatchObject({probe:{toolCall:true,reasoningReturned:true}});
    expect(JSON.stringify(info)).not.toContain('private test value');
    const {session} = await (await post('sessions',{providerId:'cloud',model:'gpt-5.2'})).json() as {session:{id:string}};
    sessionId = session.id;
    const chat = (effort?:string) => post('sessions/'+session.id+'/chat',{content:effort === 'auto' ? '请排查根因' : 'test',effort});
    expect((await chat('invented')).status).toBe(400);
    expect(calls).toHaveLength(0);
    for (const effort of ['high',undefined,'auto']) {
      const response = await chat(effort);
      expect(response.status).toBe(200);
      await response.text();
    }
    expect(calls.map(c=>c.reasoning_effort)).toEqual(['high','low','high']);
  } finally {spy.mockRestore();await app.shutdown();}
  const fresh = create();
  await fresh.init();
  try {
    const history = await fresh.app.request('/api/v2/sessions/'+sessionId+'/runs');
    expect(await history.json()).toMatchObject({runs:expect.arrayContaining([
      expect.objectContaining({usage:expect.objectContaining({reasoningDecision:{effort:'high',reason:'复杂任务'}})}),
    ])});
    expect(fresh.resolveModelClientForCli('cloud').config.effort).toBe('auto');
  } finally {await fresh.shutdown();}
});
