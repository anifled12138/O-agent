import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { expect, it, vi } from 'vitest';
import { MockModelClient } from '@harness/provider';
import { HarnessServerApp } from '../src/app.js';
import { runRealAgentTurn } from '../src/agent-runner.js';
import { allowedSocket, type BrowserSessions } from '../src/plugins/browser.js';
import { recognizeLocal } from '../src/plugins/vision-bridge.js';

it('matches only the corresponding authorized HTTP(S) origins for sockets',()=>{
  const origins = new Set(['https://example.org','http://localhost:3000']);
  expect(allowedSocket('wss://example.org/sync',origins)).toBe(true);
  expect(allowedSocket('ws://localhost:3000/hmr?token=x',origins)).toBe(true);
  for (const blocked of ['ws://example.org','wss://example.org.invalid','ws://localhost:3001',
    'wss://name@example.org','https://example.org','garbage']) expect(allowedSocket(blocked,origins)).toBe(false);
});

it('rejects unapproved lease opens, off-list proposals and weakening an existing check',async()=>{
  vi.stubEnv('HARNESS_BROWSER_ORIGINS','https://example.org');
  const app = new HarnessServerApp({dataDir:':memory:',runtimeKind:'cloud',runtimeName:'test',runtimeId:'gold',masterSecret:'test'});
  await app.init();
  try {
    await app.pluginCenter.togglePlugin('core:browser',true);
    const lease = app.kernel.acquireLease();
    try {
      const ctx = {sessionId:'s',taskId:'s',toolCallId:'call',nodeId:'gold',runtimeId:'gold',workspaceDir:'.'};
      const url = 'https://example.org/';
      for (const action of ['open','request_open']) {
        await expect(lease.invoke('browser_control',{action,url,approved:true},ctx)).rejects.toThrow(/审批/);
      }
      const propose = (url:string,expected:string[]) => lease.invoke('set_acceptance_contract',{
        goal:'demo',browserCheck:{url,expected},
      },ctx);
      await expect(propose('http://localhost:3000',['Ready'])).rejects.toThrow(/未授权/);
      await propose(url,['Ready']);
      await expect(propose(url,['Other'])).rejects.toThrow(/放宽/);
      expect(app.acceptanceContract.getContract('s')?.browserCheck?.expected).toEqual(['Ready']);
    } finally { await lease.release(); }
  } finally { await app.shutdown(); vi.unstubAllEnvs(); }
});

it('keeps a denied cloud open closed even with workspace_auto and an allowlisted URL',async()=>{
  const dataDir=await mkdtemp(join(tmpdir(),'browser-denied-'));
  const app=new HarnessServerApp({dataDir,runtimeKind:'cloud',runtimeName:'test',runtimeId:'cloud',
    masterSecret:'test',authToken:'test'});
  await app.init();
  const url='http://127.0.0.1:3222';
  vi.stubEnv('HARNESS_BROWSER_ORIGINS',url);
  try {
    const {session:{id}}=await (await app.app.request('/api/v2/sessions',{
      method:'POST',headers:{authorization:'Bearer test'},
    })).json() as {session:{id:string}};
    const session=app.store.getSession(id)!;
    expect(session.permissionProfile).toBe('workspace_auto');
    await app.pluginCenter.togglePlugin('core:browser',true);
    const browser=app.kernel.getService<BrowserSessions>('browser.sessions')!;
    const run=vi.spyOn(browser,'run');
    const model=new MockModelClient((_req,i)=>({
      content:'test',model:'mock',latencyMs:1,finishReason:i?'stop':'tool_calls',
      toolCalls:i?[]:[{id:'denied',name:'browser_control',arguments:{action:'open',url,shareImage:true}}],
      usage:{promptTokens:20,cachedPromptTokens:0,completionTokens:3,totalTokens:23},
    }));
    const approvals:string[]=[];
    await runRealAgentTurn({
      session,userContent:'Check page',modelClient:model,kernel:app.kernel,bootstrap:app.bootstrap,
      store:app.store,toolManager:app.toolManager,branchManager:app.branchManager,asyncCoordinator:app.asyncCoordinator,
      scheduler:app.scheduler,approvalBroker:app.approvalBroker,hooks:app.runtimeHooks,signal:AbortSignal.timeout(8000),
      emit(ev) {
        if (ev.type==='approval_required') {
          approvals.push(String(ev.approval.args.url));
          app.approvalBroker.resolve(ev.approval.id,'deny',id);
        }
      },
    });
    expect(approvals).toEqual([url]);
    expect(run).not.toHaveBeenCalled();
    expect(await browser.run(id,{action:'status'})).toMatchObject({open:false});
  } finally {
    await app.shutdown();
    vi.unstubAllEnvs();
    await rm(dataDir,{recursive:true,force:true});
  }
});

it.runIf(process.env.HARNESS_BROWSER_E2E==='1').each(['local','cloud'] as const)(
  'runs the approved %s dev server, repair, screenshot and VerificationGate loop',async runtimeKind=>{
    const dir = await mkdtemp(join(tmpdir(),'browser-gate-'));
    const authToken='fixture-only';
    const app = new HarnessServerApp({dataDir:dir,runtimeKind,runtimeName:'test',runtimeId:'gold',masterSecret:'test',authToken});
    await app.init();
    try {
      const {session:{id}} = await (await app.app.request('/api/v2/sessions',{
        method:'POST',headers:{authorization:'Bearer '+authToken},
      })).json() as {session:{id:string}};
      const session = app.store.getSession(id)!;
      const workspace = session.workspaceDir;
      await writeFile(join(workspace,'fixture.cjs'),`
        const fs=require('node:fs');
        const server=require('node:http').createServer((req,res)=>{
          res.setHeader('Content-Type','text/html');
          res.end(fs.readFileSync('index.html'));
        });
        server.listen(0,'127.0.0.1',()=>fs.writeFileSync('port',String(server.address().port)));
        setTimeout(()=>server.close(),45000);
      `);
      await writeFile(join(workspace,'index.html'),'<h1>Broken</h1>');
      await app.pluginCenter.togglePlugin('core:browser',true);
      const checks:string[] = [], approvals:string[] = [], failures:string[]=[];
      const frames = new Map<number,string>();
      let url = '';
      const openAction = runtimeKind==='local'?'request_open':'open';
      app.runtimeHooks.register({id:'fixture-ready',failClosed:true,async afterToolCall({toolCall}) {
        if (toolCall.name==='start_background_command') {
          await vi.waitFor(async()=>{ url = 'http://127.0.0.1:'+await readFile(join(workspace,'port'),'utf8'); },{timeout:8000});
          vi.stubEnv('HARNESS_BROWSER_ORIGINS',runtimeKind==='cloud'?url:'');
        }
      }},app.kernel.rootScope);
      const model = new MockModelClient((req,i)=>{
        const frame = req.messages.at(-1)?.attachments?.[0]?.dataUrl;
        if (frame) frames.set(i,frame);
        const call = (name:string,args:Record<string,unknown>)=>[{id:'tool'+i,name,arguments:args}];
        const control = (action:string,data={})=>call('browser_control',{action,...data});
        const toolCalls = i===0 ? call('start_background_command',{command:'node fixture.cjs'})
          : i===1 ? call('set_acceptance_contract',{goal:'Fix heading',browserCheck:{url,expected:['Delivered']}})
          : i===2 ? control(openAction,{url,shareImage:true,reason:'Verify heading'})
          : i===4 && req.messages.some(m=>m.content.includes('Broken'))
            ? call('write_file',{path:'index.html',content:'<h1 style="font:60px Arial">Delivered</h1>'})
          : i===5 ? control('reload') : i===6 ? control('wait_for_text',{text:'Delivered'})
          : i===7 ? control('assert_visible',{text:'Delivered'}) : [];
        return {content:'Check',toolCalls,model:'mock',latencyMs:1,finishReason:toolCalls.length?'tool_calls':'stop',
          usage:{promptTokens:20,cachedPromptTokens:0,completionTokens:3,totalTokens:23}};
      });
      model.config.supportsVision=true;
      const result = await runRealAgentTurn({
        session,userContent:'Fix heading',modelClient:model,kernel:app.kernel,bootstrap:app.bootstrap,
        store:app.store,toolManager:app.toolManager,branchManager:app.branchManager,asyncCoordinator:app.asyncCoordinator,
        scheduler:app.scheduler,approvalBroker:app.approvalBroker,interactionBroker:app.interactionBroker,
        hooks:app.runtimeHooks,signal:AbortSignal.timeout(35000),
        emit(ev) {
          if (ev.type==='approval_required') {
            approvals.push(String(ev.approval.args.action || ev.approval.toolName));
            app.approvalBroker.resolve(ev.approval.id,'allow',id);
          }
          if (ev.type==='verification_completed') checks.push(ev.report.status);
          if (ev.type==='tool_result' && ev.tool.error) failures.push(ev.tool.error);
        },
      });
      expect(failures).toEqual([]);
      expect(approvals).toContain(openAction);
      expect(checks).toEqual(['failed','passed']);
      expect(result.run?.status).toBe('completed');
      expect(app.acceptanceContract.getContract(id)?.status).toBe('satisfied');
      expect(frames.get(3)).toMatch(/^data:image\/jpeg;base64,/);
      expect(frames.get(6)).toMatch(/^data:image\/jpeg;base64,/);
      expect(frames.get(6)).not.toBe(frames.get(3));
      if (process.env.HARNESS_OCR_E2E==='1') {
        const bytes = Buffer.from(frames.get(6)!.split(',')[1],'base64');
        expect((await recognizeLocal(bytes)).replace(/\s/g,'')).toContain('Delivered');
      }
      const service=app.kernel.getService<BrowserSessions>('browser.sessions')!;
      await service.run(id,{action:'take'});
      expect((await service.verify(id,url+'/', ['Delivered'])).passed).toBe(false);
    } finally {
      await app.shutdown();
      vi.unstubAllEnvs();
      await rm(dir,{recursive:true,force:true,maxRetries:4});
    }
  },60000);
