import { it, expect, vi, afterEach } from 'vitest';
import os from 'node:os';
import path from 'node:path';
import { promises as fs } from 'node:fs';
import { MockModelClient } from '@harness/provider';
import { planRecovery, WorkspaceCAS } from '@harness/dag';
import { HarnessServerApp } from '../src/app.js';
import { runAgentRuntime } from '@harness/runtime';
import { runRealAgentTurn } from '../src/agent-runner.js';
import { computeCrystallizationRoi } from '../src/plugins/trace-crystallizer.js';

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  while (cleanups.length) await cleanups.pop()!();
});

async function fixture() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(),'product-test-'));
  const open = async () => {
    const srv = new HarnessServerApp({ dataDir: dir, runtimeId: 'local', runtimeKind: 'local',
      masterSecret: 'local-test-secret', runtimeName: 'test' });
    await srv.init();
    return srv;
  };
  let server = await open();
  cleanups.push(async () => {
    await server.shutdown();
    await fs.rm(dir,{recursive:true,force:true});
  });
  const result = await server.app.request('/api/v2/sessions',{method:'POST',body:'{}',headers:{'Content-Type':'application/json'}});
  const {session} = await result.json() as { session: {id:string; workspaceDir:string} };
  return {server,session,dir,restart:async () => { await server.shutdown(); server=await open(); return server; }};
}

it.each(['before','after','conflict'])('resumes abort across restart %s without overwriting user edits',async mode => {
  const { server, session, restart } = await fixture();
  const root = session.workspaceDir;
  const file = path.join(root,'state.txt');
  await fs.writeFile(file,'base');
  const manager = server.branchManager;
  const b = await manager.openBranch(session.id,'test');
  manager.stageNote({branchId:b.id,sessionId:session.id,title:'draft',content:'staged only'});
  const ws = server.store.workspace;
  ws.begin(session.id,'edit','a',await ws.cas.capture(root,true),root);
  await fs.writeFile(file,'changed');
  ws.finish(session.id,'edit',await ws.cas.capture(root,true),[]);
  if (mode === 'after') vi.spyOn(server.store.evolution,'saveBranch').mockImplementationOnce(()=>{throw Error('power loss');});
  else vi.spyOn(ws.cas,'apply').mockRejectedValueOnce(Error('power loss'));
  await expect(manager.abortBranch(session.id,b.id)).rejects.toThrow('power loss');
  expect(server.store.evolution.abortIntent(b.id)).toBeDefined();
  expect(server.store.evolution.listStagedNotes(b.id)[0].status).toBe('staged');
  if (mode === 'conflict') await fs.writeFile(file,'user');
  const resumed = await restart();
  if (mode === 'conflict') {
    expect(await fs.readFile(file,'utf8')).toBe('user');
    expect(resumed.store.evolution.abortIntent(b.id)?.issue).toMatch(/conflict/);
    await expect(resumed.branchManager.commitBranch(session.id,b.id)).rejects.toThrow('撤销');
    await fs.writeFile(file,'changed');
    await resumed.branchManager.abortBranch(session.id,b.id);
  }
  expect(await fs.readFile(file,'utf8')).toBe('base');
  expect(resumed.store.evolution.abortIntent(b.id)).toBeUndefined();
  expect(resumed.store.getSession(session.id)?.activeBranchId).toBeFalsy();
  expect(resumed.store.evolution.listStagedNotes(b.id)[0].status).toBe('aborted');
  expect(resumed.store.workspace.history(session.id).at(-1)?.state).toBe('recorded');
});

it('filters knowledge in actual model requests and retains run configuration and revisions across restart',async () => {
  const {server,session,restart} = await fixture();
  const post = async (suffix:string, body:object) => server.app.request('/api/v2/notes'+suffix,{
    method:'POST',body:JSON.stringify(body),headers:{'Content-Type':'application/json'},
  });
  const note = {id:'rules',title:'部署项目',tags:['部署'],content:'approved SOP'};
  await post('', note);
  await post('', {...note,content:'revision 2'});
  await post('/rules/restore/1',{});
  await post('', {...note,id:'blocked',content:'wrong OS',envConstraints:{os:['other']}});
  await post('', {...note,id:'missing',content:'missing tool',envConstraints:{requiredCapabilities:['unknown']}});
  await post('', {...note,id:'off',content:'candidate',enabled:false});
  let prompt = '';
  const msg = await runRealAgentTurn({
    session: server.store.getSession(session.id)!, userContent:'请帮我部署项目', kernel:server.kernel,
    bootstrap:server.bootstrap, approvalBroker:server.approvalBroker,store:server.store,
    hooks:server.runtimeHooks, signal:new AbortController().signal, emit:()=>{},
    modelClient:new MockModelClient(({messages})=>{
      expect(messages[0].content).not.toContain('approved SOP');
      prompt = messages.at(-1)!.content;
      return { content:'ok', model:'mock', latencyMs:0, finishReason:'stop', toolCalls:[],
        usage:{promptTokens:10,completionTokens:1,totalTokens:11,cachedPromptTokens:0} };
    }),
  });
  expect(prompt).toContain('approved SOP');
  expect(prompt).not.toMatch(/wrong OS|missing tool|candidate|revision 2/);
  const resumed = await restart();
  const generation = resumed.store.runtime.getRun(msg.run!.id)?.generation;
  expect(generation?.knowledge).toMatchObject([{id:'rules',kind:'wiki',version:'3'}]);
  expect(generation?.id).toBe(msg.run!.generation!.id);
  expect(resumed.store.noteHistory('rules')).toHaveLength(2);
});

it('shortens only failed tool messages and retains the complete evidence',async()=>{
  const { server,session } = await fixture();
  let next = '';
  const result = await runAgentRuntime({
    kernel:server.kernel, sessionId:session.id, workspaceDir:session.workspaceDir, hooks:server.runtimeHooks,
    persistence:server.store.runtime, userPrompt:'read',systemPrompt:'test',
    modelClient:new MockModelClient(({messages},index)=>{
      if (index) next = messages.find(m=>m.role==='tool')?.content ?? '';
      return {content:index?'stop':'',model:'mock',latencyMs:0,finishReason:index?'stop':'tool_calls',
        toolCalls:index?[]:[{name:'read_file',arguments:{path:'x'},id:'c'}],
        usage:{totalTokens:100,promptTokens:80,completionTokens:20,cachedPromptTokens:0}};
    }),
    toolExecutor:async()=>{throw Error('failure '+ 'x'.repeat(3000));},
  });
  expect(next).toContain('[完整输出 .o-artifacts/');
  const stored = server.store.runtime.listTurnsByRun(result.run.id).find(t=>t.role==='tool')?.content ?? '';
  expect(stored).toBe(next);
  expect(result.artifacts[0]?.bytes).toBeGreaterThan(3000);
  expect(server.store.getSetting('recovery:last:'+session.id,null)).toMatchObject({action:'trim'});
});

it('suspends a failing pure version after distinct runs and supports explicit reactivation',async()=>{
  const {server,session}=await fixture();
  const {tool}=await server.toolManager.createTool({name:'health_check',description:'health',sourceCode:'input=>({x:1})'});
  for(const runId of ['a','a','b','c']){
    server.store.runtime.saveToolInvocation({id:'inv-'+runId,runId,sessionId:session.id,toolCallId:'call-'+runId,
      toolName:tool.name,effectClass:'read_only',startedAt:new Date().toISOString(),status:'error',
      failureClass:'execution_error',argsJson:'{}',argsDigest:'args',evidence:{epoch:1,knowledge:[],outcome:'unknown',
        capability:{id:tool.id,digest:tool.digest,version:tool.version}}});
    await server.toolManager.reviewToolHealth(runId);
    expect(server.toolManager.listPublishedTools().find(t => t.id === tool.id || t.name === tool.id)?.enabled).toBe(runId!=='c');
  }
  expect(server.kernel.listActiveCapabilities().some(c=>c.id===tool.id)).toBe(false);
  await server.toolManager.setEnabled(tool.id,true);
  expect(server.kernel.listActiveCapabilities().some(c=>c.id===tool.id)).toBe(true);
});

it('keeps estimated recovery and preset costs separate from hard limits',()=>{
  const ctx = { kind:'timeout' as const,effects:['read_only' as const],logChars:20,impactedSteps:2,
    tokensPerRound:1000,cycle:false,repeated:false,samples:{} };
  expect(planRecovery(ctx).action).toBe('retry');
  expect(planRecovery({...ctx,remainingTokens:10}).action).toBe('review');
  expect(planRecovery({...ctx,effects:['irreversible']}).action).toBe('review');
  expect(planRecovery({...ctx,logChars:6000,repeated:true}).action).toBe('trim');
  expect(planRecovery({...ctx,samples:{retry:{attempts:2,failed:2,tokens:8000}}}).action).toBe('repair');
  const roi = computeCrystallizationRoi({form:'preset_script',stepCount:1,occurrences:6,baseline:[2200],preset:[600]});
  expect(roi.baselineTokensPerUse).toBe(1800);
  expect(roi.crystallizedTokensPerUse).toBe(390);
});

it('drains sibling writes before compensating a failed file creation',async()=>{
  const {dir,session} = await fixture();
  const cas = new WorkspaceCAS(path.join(dir,'objects'));
  const dest = session.workspaceDir;
  const source = path.join(dir,'source');
  await fs.mkdir(source);
  for (const f of ['x','y','z']) await fs.writeFile(path.join(source,f),'same');
  const target = await cas.capture(source);
  const before = await cas.capture(dest);
  const get = cas.get.bind(cas);
  let n = 0;
  vi.spyOn(cas,'get').mockImplementation(async hash=>{
    if (++n === 3) throw Error('read failure');
    return get(hash);
  });
  await expect(cas.apply(dest,before,target)).rejects.toThrow('read failure');
  expect((await cas.capture(dest,true)).workspaceTreeHash).toBe(before.workspaceTreeHash);
});

it.each([1, 2])('rejects rewrite without changing workspace or locking future writes (%i steps)', async count => {
  const { server, session, restart } = await fixture();
  const { id, workspaceDir: root } = session;
  const ws = server.store.workspace;
  server.store.saveSession({ ...server.store.getSession(id)!, planSteps:
    ['a','b'].slice(0,count).map(id => ({ id, title: id, status: 'done' })) });
  ws.begin(id,'edit','a',await ws.cas.capture(root,true),root);
  await fs.writeFile(path.join(root,'file.txt'),'original');
  ws.finish(id,'edit',await ws.cas.capture(root,true),[]);
  if (count === 2) vi.spyOn(server as any,'resolveModelClient').mockReturnValue(new MockModelClient(() => { throw Error('unexpected call'); }));
  const response = await server.app.request('/api/v2/sessions/'+id+'/steps/a/rewrite',
    { method:'POST', body:JSON.stringify({ instruction:'redo' }) });
  expect(response.status).toBe(count === 1 ? 400 : 409);
  const resumed = await restart();
  expect(await fs.readFile(path.join(root,'file.txt'),'utf8')).toBe('original');
  expect(resumed.store.getSession(id)!.planSteps[0].status).toBe('done');
  const journal = resumed.store.workspace;
  expect(journal.retainedHistory(id)).toHaveLength(1);
  const head = await journal.cas.capture(root,true);
  journal.begin(id,'next','a',head,root);
  journal.finish(id,'next',head,[]);
});

it('reports idle stop and imports only consistent workspace copies', async () => {
  const {server,session} = await fixture();
  const r = await server.app.request('/api/v2/sessions/'+session.id+'/stop',{method:'POST'});
  expect(await r.json()).toMatchObject({status:'idle'});
  const source = server.store.getSession(session.id)!;
  server.store.saveSession({...source,planSteps:[{id:'a',title:'a',status:'done',checkpointId:'old'}]});
  const bundle = await server.exportSessionBundle(session.id);
  expect(bundle.session.planSteps[0].checkpointId).toBeUndefined();
  await expect(server.importSessionBundle({...bundle,bundleVersion:2} as any)).rejects.toThrow('旧版');
  const copy = await server.importSessionBundle(bundle);
  expect(copy).toMatchObject({workspaceVerified:true,transferMode:'workspace_copy'});
  expect(server.store.getSession(copy.session.id)?.planSteps[0].checkpointId).toBeUndefined();
});

it('recovers an applied rewrite after a failed plan commit without reapplying files',async () => {
  const {server,session,restart} = await fixture();
  const {id,workspaceDir:root} = session;
  const ws = server.store.workspace;
  const steps = [{id:'a',title:'A',status:'done' as const}];
  server.store.saveSession({...server.store.getSession(id)!,planSteps:steps});
  ws.begin(id,'edit','a',await ws.cas.capture(root,true),root);
  await fs.writeFile(path.join(root,'a.txt'),'changed');
  ws.finish(id,'edit',await ws.cas.capture(root,true),[]);
  vi.spyOn(server.store,'updateSessionPlanSteps').mockImplementationOnce(() => { throw Error('power loss'); });
  await expect(ws.rewrite(id,'op',root,steps,'a','redo')).rejects.toThrow('power loss');
  expect(await fs.readdir(root)).not.toContain('a.txt');
  expect(() => ws.assertNoRewrite(id)).toThrow(/pending/);
  const resumed = await restart();
  const recovered = resumed.store.getSession(id)!;
  expect(recovered.planSteps[0]).toMatchObject({goal:'redo',revision:2});
  expect(recovered.lastWorkspaceManifest?.workspaceTreeHash).toBe((await resumed.store.workspace.cas.capture(root,true)).workspaceTreeHash);
  expect(resumed.store.workspace.retainedHistory(id)).toEqual([]);
  expect(() => resumed.store.workspace.assertNoRewrite(id)).not.toThrow();
});
