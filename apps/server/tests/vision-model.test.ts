import { it, expect, vi } from 'vitest';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HarnessServerApp } from '../src/app.js';
import { hydrateMessageForModel } from '../src/agent-runner.js';
import type { VisionTurn } from '../src/plugins/vision-model.js';
import type { MessageAttachment } from '@harness/protocol';

it('persists the image provider, sends only an image and fixed instructions, caches per turn and fails closed on provider change',async()=>{
  const dataDir = await mkdtemp(join(tmpdir(),'o-vision-'));
  const make = ()=> new HarnessServerApp({dataDir,runtimeId:'vision',runtimeKind:'local',runtimeName:'test',masterSecret:'test'});
  let app = make();
  await app.init();
  const send = (path:string,data:unknown,method='POST')=>app.app.request('/api/v2/'+path,{
    method,headers:{'content-type':'application/json'},body:JSON.stringify(data),
  });
  const path = 'plugins/vision-model/settings';
  const config = {id:'eyes',kind:'openai-compatible',name:'Vision',model:'images',baseUrl:'http://localhost:1234/v1',
    models:[{id:'images',enabled:true,supportsVision:true,contextWindow:8192},{id:'text',enabled:true,supportsVision:false,contextWindow:8192}]};
  try {
    expect((await send('providers',config)).status).toBe(200);
    expect((await send(path,{providerId:'eyes',model:'text'},'PUT')).status).toBe(400);
    expect((await send(path,{providerId:'eyes',model:'images'},'PUT')).status).toBe(200);
    expect(app.kernel.getService('vision.model')).toBeUndefined();
    await app.pluginCenter.togglePlugin('core:vision-model',true);
    await app.shutdown();
    app=make();
    await app.init();
    const start = app.kernel.getService<()=>VisionTurn>('vision.model')!;
    const turn = start()!;
    expect(turn.selected.model).toBe('images');
    const {session} = await (await send('sessions',{})).json() as {session:{id:string;workspaceDir:string}};
    const {attachment} = await (await send('sessions/'+session.id+'/attachments',{
      name:'private-name.png',mimeType:'image/png',
      base64:'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jR7kAAAAASUVORK5CYII=',
    })).json() as {attachment:MessageAttachment};
    const msg = {id:'a',sessionId:session.id,role:'user' as const,content:'private chat',createdAt:'',attachments:[attachment],toolCalls:[]};
    const spy = vi.spyOn(globalThis,'fetch').mockImplementation(async()=>Response.json({
      choices:[{message:{content:'A black dot'},finish_reason:'stop'}],
    }));
    const hydrate = (vision:boolean)=>hydrateMessageForModel(msg,session.workspaceDir,vision,undefined,undefined,turn);
    expect((await hydrate(true)).attachments).toHaveLength(1);
    expect(spy).not.toHaveBeenCalled();
    for (let i=0;i<2;i++) expect((await hydrate(false)).content).toContain('A black dot');
    expect(spy).toHaveBeenCalledTimes(1);
    const [url,init] = spy.mock.calls[0];
    expect(String(url)).toBe(config.baseUrl+'/chat/completions');
    const body = String(init!.body);
    expect(body).toContain('data:image/png;base64');
    expect(body).not.toContain('private chat');
    expect(body).not.toContain('private-name');
    expect(JSON.parse(body)).toMatchObject({model:'images',max_tokens:1024});
    spy.mockResolvedValueOnce(Response.json({error:'failed'},{status:400}));
    const fallback = await hydrateMessageForModel(msg,session.workspaceDir,false,async()=>'local fallback',undefined,start());
    expect(fallback.content).toContain('local fallback');
    spy.mockRestore();
    expect((await send('providers/eyes',{...config,baseUrl:'http://localhost:8000/v1'},'PUT')).status).toBe(200);
    expect(start()).toBeUndefined();
    await expect(turn.read(session.workspaceDir,attachment.relPath)).rejects.toThrow(/改变/);
    await app.pluginCenter.togglePlugin('core:vision-model',false);
    expect(app.kernel.getService('vision.model')).toBeUndefined();
  } finally {vi.restoreAllMocks();await app.shutdown();}
});
