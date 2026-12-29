import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { MockModelClient, type CompletionRequest } from '@harness/provider';
import { estimateTextTokens } from '@harness/runtime';
import { runRealAgentTurn } from '../src/agent-runner.js';
import type { ChatSession } from '../src/store.js';
import { HarnessServerApp } from '../src/app.js';

it.each([false,true])('activates hover and symbol schemas after tool_search (remote=%s)', async remote => {
  const dir = await mkdtemp(join(tmpdir(),'code-intel-server-'));
  const app = new HarnessServerApp({
    dataDir:dir, runtimeId:'intel', runtimeName:'test', runtimeKind:'local', masterSecret:'test-only',
  });
  try {
    await app.init();
    const names = ['lsp_hover','lsp_workspace_symbols'];
    const mounted = app.kernel.listActiveCapabilities();
    for (const name of names) {
      expect(mounted.find(t=>t.name===name)).toMatchObject({exposure:'deferred',effectClass:'read_only'});
    }
    const response = await app.app.request('/api/v2/sessions',{
      method:'POST',headers:{'Content-Type':'application/json'},
      body:JSON.stringify({workspaceDir:join(dir,'workspace')}),
    });
    const {session} = await response.json() as {session:ChatSession};
    await writeFile(join(session.workspaceDir,'notes.txt'),'plain text');
    const requests:CompletionRequest[] = [];
    const calls = [
      {id:'discover', name:'tool_search', arguments:{query:'lsp'}},
      {id:'hover', name:'lsp_hover', arguments:{path:'notes.txt',line:1,column:1}},
      {id:'symbols', name:'lsp_workspace_symbols', arguments:{query:'demo',limit:3}},
    ];
    const modelClient = new MockModelClient((req,index)=>{
      requests.push({...req,messages:[...req.messages]});
      const call = calls[index];
      return {
        content:call ? '' : 'done', model:'mock', latencyMs:1,
        finishReason:call ? 'tool_calls' : 'stop', toolCalls:call ? [call] : [],
        usage:{promptTokens:20,completionTokens:10,cachedPromptTokens:0,totalTokens:30},
      };
    });
    const result = await runRealAgentTurn({
      session,userContent:'Inspect symbols',kernel:app.kernel,modelClient,store:app.store,
      bootstrap:app.bootstrap,hooks:app.runtimeHooks,approvalBroker:app.approvalBroker,
      signal:AbortSignal.timeout(15000),emit() {},
      remoteToolExecutor:remote ? async (name,args)=>({output:{available:true,name,args}}) : undefined,
    });
    expect(result.run?.status).toBe('completed');
    const first = requests[0].tools!;
    const core = first.map(t=>t.name);
    const tokens = estimateTextTokens(JSON.stringify(first.map(t=>({
      name:t.name,description:t.description,parameters:t.inputSchema,
    }))));
    expect(core).toContain('tool_search');
    expect(core.length).toBeLessThanOrEqual(12);
    expect(tokens).toBeLessThanOrEqual(2000);
    const output = (i:number)=>JSON.parse(requests[i].messages.findLast(m=>m.role==='tool')!.content);
    for (const name of names) {
      expect(core).not.toContain(name);
      expect(output(1).matches).toContainEqual(expect.objectContaining({name,activated:true}));
      expect(requests[1].tools!.find(t=>t.name===name)?.inputSchema).toEqual(mounted.find(t=>t.name===name)!.inputSchema);
    }
    if (remote) {
      expect(output(2)).toEqual({available:true,name:names[0],args:calls[1].arguments});
      expect(output(3)).toEqual({available:true,name:names[1],args:calls[2].arguments});
    } else {
      expect(output(2)).toMatchObject({available:false,reason:expect.any(String),text:''});
      expect(output(3)).toMatchObject({available:false,reason:expect.any(String),symbols:[]});
    }
  } finally {
    await app.shutdown();
    await rm(dir,{recursive:true,force:true,maxRetries:4});
  }
});
