import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { LanguageService } from '@harness/code-intel';
import { MockModelClient } from '@harness/provider';
import { HarnessServerApp } from '../src/app.js';
import { runRealAgentTurn } from '../src/agent-runner.js';
import { inspectRecovery } from '../src/recovery-evidence.js';

afterEach(() => { vi.restoreAllMocks(); });

async function fixture(onFinish: (fn: () => Promise<void>) => void) {
  const dataDir = await mkdtemp(join(tmpdir(), 'hook-test-'));
  const open = async () => {
    const server = new HarnessServerApp({ dataDir, runtimeKind:'local', runtimeId:'local',
      runtimeName:'test', masterSecret:'test-only-secret' });
    await server.init();
    return server;
  };
  let server = await open();
  onFinish(async () => {
    await server.shutdown();
    await rm(dataDir, {recursive:true, force:true});
  });
  const response = await server.app.request('/api/v2/sessions', {
    method:'POST', headers:{'Content-Type':'application/json'}, body:'{}',
  });
  const {session:{id}} = await response.json() as {session:{id:string}};
  const session = server.store.getSession(id)!;
  return {server, session, ctx:{sessionId:id, runId:'run', stepIndex:1, workspaceDir:session.workspaceDir},
    failures:() => server.kernel.events.getTaskEvents(id).filter(e => e.kind === 'run.hook_failed'),
    restart:async () => { await server.shutdown(); server = await open(); return server; }};
}

it('replays sanitized hook failures and reloads the cause from ops_error_logs', async ({onTestFinished}) => {
  const {server, ctx, restart, failures} = await fixture(onTestFinished);
  server.runtimeHooks.register({id:'broken-observer', onRunStart() {
    throw Object.assign(new TypeError('Cannot inspect sk-hidden pt_live_hidden Bearer hidden apiKey="hidden value"'), {code:'EINSPECT'});
  }});
  await server.runtimeHooks.emit('onRunStart', {...ctx, userPrompt:'private prompt'});
  const reopened = await restart();
  expect(failures()).toHaveLength(1);
  expect(failures()[0].payload).toMatchObject({hookId:'broken-observer', stage:'onRunStart',
    errorName:'TypeError', errorCode:'EINSPECT', errorMessage:expect.stringContaining('Cannot inspect'),
    errorFingerprint:expect.stringMatching(/^sha256:[a-f0-9]{64}$/)});
  const logs = reopened.store.ops.logs();
  expect(logs.some(l => l.message.includes('broken-observer | onRunStart | Cannot inspect'))).toBe(true);
  expect(JSON.stringify([failures(),logs])).not.toMatch(/hidden|private prompt|sk-|pt_live_/);
});

it('only inspects written sources and keeps tool results on abort or missing server', async ({onTestFinished}) => {
  const {server, ctx, failures} = await fixture(onTestFinished);
  const inspect = vi.spyOn(LanguageService.prototype, 'inspect');
  await writeFile(join(ctx.workspaceDir,'main.ts'), 'const x: number = "wrong";');
  const lease = server.kernel.acquireLease();
  let sequence = 0;
  const run = (output: unknown, name = 'write_file') => server.runtimeHooks.runAroundToolExecution({
    ...ctx, lease, access:{}, isWorkspaceLocal:true, toolCall:{name,id:String(++sequence),arguments:{}},
  }, async () => ({output}));
  try {
    for (const output of [undefined, null, 'failed', {error:'failed', path:'bad.ts'}, {ok:false,path:'bad.ts'},
      ...['md','ps1','json','txt','log'].map(ext => ({path:'notes.'+ext}))]) {
      expect((await run(output)).output).toEqual(output);
    }
    expect(inspect).not.toHaveBeenCalled();
    const patch = {files:[null, 42, {relPath:'gone.ts',status:'deleted'}, {relPath:42},
      {relPath:'main.ts',status:'modified'}, 'main.ts', 'notes.md']};
    const result = await run(patch,'apply_patch');
    expect(inspect.mock.calls.map(c => c[1])).toEqual([['main.ts']]);
    expect(result.output).toMatchObject({lsp:{available:expect.any(Boolean), diagnostics:expect.any(Array)}});
    if (process.env.TRACK2_REAL_LSP) {
      expect(result.output).toMatchObject({lsp:{available:true, diagnostics:expect.arrayContaining([
        expect.objectContaining({code:'2322',severity:'error'}),
      ])}});
    }
    inspect.mockRejectedValueOnce(new DOMException('Cancelled','AbortError'));
    const edit = {mutatedPath:'main.ts'};
    expect((await run(edit,'edit_file')).output).toEqual(edit);
    inspect.mockRejectedValueOnce(Error('missing server'));
    expect((await run({path:'main.ts'})).output).toMatchObject({path:'main.ts',lsp:{status:'unavailable'}});
    expect(failures()).toEqual([]);
  } finally { await lease.release(); }
});

it('retains irreversible evidence across update_plan and advises review even for a retired target', async ({onTestFinished}) => {
  const {server, session, ctx, failures} = await fixture(onTestFinished);
  session.planSteps = [{id:'old',title:'publish',status:'in_progress'}];
  server.store.saveSession(session);
  server.store.runtime.saveToolInvocation({id:'publish', sessionId:session.id, runId:'prior', stepId:'old',
    toolName:'publish',toolCallId:'publish',argsDigest:'digest',argsJson:'{}',effectClass:'irreversible',
    status:'done',startedAt:new Date().toISOString(),evidence:{epoch:1,knowledge:[],outcome:'accepted'}});
  const usage = {promptTokens:1, completionTokens:1, totalTokens:2, cachedPromptTokens:0};
  const steps = [{id:'new',title:'write',status:'in_progress'}, {id:'check',title:'verify',status:'pending',dependsOn:['new']}];
  await runRealAgentTurn({session, userContent:'Replace plan', kernel:server.kernel, store:server.store,
    bootstrap:server.bootstrap, approvalBroker:server.approvalBroker, hooks:server.runtimeHooks,
    signal:new AbortController().signal, emit() {},
    modelClient:new MockModelClient((_,i) => ({content:i?'done':'', model:'mock', latencyMs:1, usage,
      finishReason:i?'stop':'tool_calls',toolCalls:i?[]:[{id:'replace',name:'update_plan',arguments:{steps}}]}))});
  const current = server.store.getSession(session.id)!;
  expect(current.planSteps.map(s => s.id)).toEqual(['new','check']);
  expect(inspectRecovery(server.store,current,{kind:'step',id:'new'})).toMatchObject({
    invalidatedIds:['new','check'],historicalStepIds:expect.arrayContaining(['old']),blockedInvocationIds:['publish'],certainty:'partial'});
  expect(inspectRecovery(server.store,current,{kind:'step',id:'old'})).toMatchObject({
    invalidatedIds:[],blockedInvocationIds:['publish'],certainty:'missing'});
  for (const stepId of ['new','old',undefined]) {
    await server.runtimeHooks.emit('afterToolBatch',{...ctx,stepId, identicalBatches:1,allToolsFailed:true,
      usage:{...usage,steps:1,modelRequests:1,elapsedMs:1,consecutiveFailures:1,noProgressSteps:1},
      recovery:{budget:{},failures:[{id:'read',kind:'timeout',effect:'read_only',chars:0}],shortenFailedOutputs() {}}, advise() {}});
    const last = server.store.getSetting<{stepId?:string;action?:string}>('recovery:last:'+session.id,{});
    expect(last.stepId).toBe(stepId);
    expect(last.action).toBe('review');
  }
  expect(failures()).toEqual([]);
});
