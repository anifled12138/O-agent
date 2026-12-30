import { it, expect, vi } from 'vitest';
import { chromium } from 'playwright-core';
import { type OcrEngineSettings } from '@harness/protocol';
import { OcrSettings, visionBridgePlugin } from '../src/plugins/vision-bridge.js';
import { mkdtemp, rm } from 'node:fs/promises';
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
      choices:[{message:{content:'A black dot'},finish_reason:'length'}],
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
    expect(JSON.parse(body).model).toBe('images');
    expect(JSON.parse(body).max_tokens).not.toBe(1024);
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

it('persists OCR choices, separates caches on hot changes and rejects command overrides',async()=>{
  const dataDir = await mkdtemp(join(tmpdir(),'ocr-settings-'));
  const make = ()=>new HarnessServerApp({dataDir,runtimeKind:'local',runtimeId:'test',runtimeName:'test',masterSecret:'test'});
  let app = make();
  await app.init();
  const path='/api/v2/plugins/vision-bridge/settings';
  const put = (body:unknown)=>app.app.request(path,{method:'PUT',headers:{'content-type':'application/json'},body:JSON.stringify(body)});
  const get = async()=>await (await app.app.request(path)).json() as OcrEngineSettings;
  try {
    const engines=(await get()).availableEngines;
    expect(engines).toContain('auto');
    const config = {engine:engines[1] ?? 'auto',language:'en-US'};
    expect((await put(config)).status).toBe(200);
    await app.shutdown();
    app=make();
    await app.init();
    expect(await get()).toMatchObject(config);
    expect((await put({...config,paddleCommand:'untrusted.exe'})).status).toBe(400);
    expect((await put({...config,language:'bad;arg'})).status).toBe(400);
    expect(await get()).toMatchObject(config);
    const spy = vi.fn(async (_b:Buffer,_signal?:AbortSignal,c?:{language:string})=>c!.language);
    await app.kernel.mountPlugin(visionBridgePlugin(spy));
    const recognize = app.kernel.getService<(b:Buffer)=>Promise<string>>('vision.bytes')!;
    const bytes=Buffer.from('fixture');
    expect(await recognize(bytes)).toBe('en-US');
    expect(await recognize(bytes)).toBe('en-US');
    expect((await put({engine:'auto',language:'chi_sim+eng'})).status).toBe(200);
    expect(app.kernel.getService<OcrSettings>('vision.settings')?.current().language).toBe('chi_sim+eng');
    expect(await recognize(bytes)).toBe('chi_sim+eng');
    expect(spy).toHaveBeenCalledTimes(2);
  } finally { await app.shutdown(); await rm(dataDir,{recursive:true,force:true}); }
});

it.runIf(!!process.env.O_AGENT_PDF_PYTHON && process.env.HARNESS_BROWSER_E2E==='1')(
  'reads text and ruled tables, renders one real PDF page and confines workspace reads',async()=>{
    const dataDir = await mkdtemp(join(tmpdir(),'pdf-test-'));
    const app = new HarnessServerApp({dataDir,runtimeKind:'local',runtimeId:'pdf',runtimeName:'test',masterSecret:'test'});
    await app.init();
    const browser = await chromium.launch({executablePath:process.env.HARNESS_BROWSER_PATH,chromiumSandbox:true});
    try {
      const {session:{id,workspaceDir}} = await (await app.app.request('/api/v2/sessions',{method:'POST'})).json() as
        {session:{id:string;workspaceDir:string}};
      const page = await browser.newPage();
      await page.setContent('<style>td{border:1px solid;padding:10px}table{border-collapse:collapse}</style>'+
        '<h1>Invoice</h1><table><tr><td>Item</td><td>Cost</td></tr><tr><td>Apple</td><td>15</td></tr></table>');
      await page.pdf({path:join(workspaceDir,'sample.pdf')});
      const post = (path:string,page=1)=>app.app.request('/api/v2/sessions/'+id+'/vision/pdf',{
        method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({path,page,render:true}),
      });
      expect((await post('sample.pdf')).status).toBe(409);
      await app.pluginCenter.togglePlugin('core:vision-bridge',true);
      expect(await (await post('sample.pdf')).json()).toMatchObject({
        text:expect.stringContaining('Invoice'),tables:[[['Item','Cost'],['Apple','15']]],
        image:expect.stringMatching(/^iVBOR/),mimeType:'image/png',pages:1,page:1,
      });
      expect((await post('sample.pdf',2)).status).toBe(400);
      expect((await post('../sample.pdf')).status).toBe(400);
      const lease = app.kernel.acquireLease();
      try {
        const result=await lease.invoke('read_pdf',{path:'sample.pdf'},{sessionId:id,taskId:id,toolCallId:'read',
          nodeId:'pdf',runtimeId:'pdf',workspaceDir});
        expect(result.output.text).toContain('Apple');
        expect(result.output.image).toBeUndefined();
        if (process.env.HARNESS_OCR_E2E==='1') {
          const engine = process.platform==='win32'?'windows_ocr':'tesseract';
          app.kernel.getService<OcrSettings>('vision.settings')!.save({engine,language:'auto'});
          const scan=await lease.invoke('read_pdf',{path:'sample.pdf',ocr:true,render:true},{sessionId:id,
            taskId:id,toolCallId:'scan',nodeId:'pdf',runtimeId:'pdf',workspaceDir});
          expect(scan.output.image).toMatch(/^iVBOR/);
          // Check actual cell content independently from the PDF text layer and grid parser.
          expect(String(scan.output.ocr).replace(/\s/g,'')).toMatch(/Apple.*15/i);
        }
      } finally { await lease.release(); }
    } finally {
      await browser.close();
      await app.shutdown();
      await rm(dataDir,{recursive:true,force:true});
    }
  },30000);
