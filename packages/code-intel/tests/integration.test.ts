import { it,expect } from 'vitest';
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HarnessServerApp } from '../../../apps/server/src/app.js';
import { git, type WorktreePoolService } from '../src/index.js';
import type { CapabilityExecutionContext } from '@harness/kernel';

it('mounts live tools, connects patch to CAS, and exposes session-scoped Git and LSP APIs',async()=>{
  const dataDir = await mkdtemp(join(tmpdir(),'track2-http-'));
  const root = join(dataDir,'root');
  await mkdir(root);
  const app = new HarnessServerApp({runtimeKind:'local',runtimeId:'node',runtimeName:'test',masterSecret:'test',dataDir});
  try {
    await app.init();
    await git(root,['init','-b','main']);
    await git(root,['config','user.name','Test']);
    await git(root,['config','user.email','test@example.invalid']);
    await git(root,['config','commit.gpgsign','false']);
    await git(root,['config','core.autocrlf','false']);
    await writeFile(join(root,'file.txt'),'before\n');
    const post = (path:string,body:object)=>app.app.request('/api/v2/'+path,{
      method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body),
    });
    const {session} = await (await post('sessions',{workspaceDir:root})).json() as {session:{id:string}};
    const id = session.id;
    const base = 'sessions/'+id+'/';
    const get = (route:string)=>app.app.request('/api/v2/'+base+route);
    expect(await (await post(base+'git/commit',{message:'first'})).json()).toMatchObject({ok:true});
    const lease = app.kernel.acquireLease();
    try {
      for (const name of ['git_status','git_diff','git_commit','git_branch','git_revert_file','apply_patch',
        'lsp_definition','lsp_references','lsp_diagnostics','repo_map']) expect(lease.getCapability(name),name).toBeDefined();
      const access:Pick<CapabilityExecutionContext,'onAccess'> = {};
      const args = {patch:'--- a/file.txt\n+++ b/file.txt\n@@ -1 +1 @@\n-before\n+after\n'};
      const run = (patch:string,invocationId:string)=>app.runtimeHooks.runAroundToolExecution({
        runId:'run',stepIndex:1,stepId:'s1',sessionId:id,workspaceDir:root,lease,access,isWorkspaceLocal:true,invocationId,
        toolCall:{id:invocationId,name:'apply_patch',arguments:{patch}},
      },()=>lease.invoke('apply_patch',{patch},{
        taskId:id,sessionId:id,workspaceDir:root,runtimeId:'node',nodeId:'node',toolCallId:invocationId,...access,
      }));
      const result = await run(args.patch,'patch-1');
      expect(result.output).toMatchObject({lsp:{available:false}});
      expect(await readFile(join(root,'file.txt'),'utf8')).toBe('after\n');
      expect(app.store.workspace.retainedHistory(id)[0]).toMatchObject({reads:['file.txt'],writes:['file.txt']});
      await expect(run(args.patch,'patch-2')).rejects.toThrow();
      expect(app.store.workspace.history(id).at(-1)?.state).toBe('recorded');
    } finally { await lease.release(); }
    expect(await (await get('git/status')).json()).toMatchObject({isGitRepo:true,clean:false});
    expect(await (await get('git/diff?path=file.txt')).json()).toMatchObject({diffs:[{additions:1,deletions:1}]});
    expect(await (await get('lsp/diagnostics?path=file.txt')).json()).toMatchObject({available:false});
    expect(await (await post(base+'git/revert',{relPath:'file.txt'})).json()).toMatchObject({ok:true});
    expect(await readFile(join(root,'file.txt'),'utf8')).toBe('before\n');
    const {worktree} = await (await post(base+'worktrees',{label:'session'})).json() as {worktree:{id:string;path:string}};
    const pool = app.kernel.getService<WorktreePoolService>('git.worktrees')!;
    expect(await pool.list(root)).toMatchObject([{id:worktree.id,ownerTaskId:id}]);
    await writeFile(join(worktree.path,'extra'),'change\n');
    expect(await (await get('worktrees/'+worktree.id+'/diff')).json()).toMatchObject({files:[{relPath:'extra'}]});
    const remove = (force:boolean)=>app.app.request('/api/v2/'+base+'worktrees/'+worktree.id+'?force='+force,{method:'DELETE'});
    expect((await remove(false)).status).toBe(400);
    expect((await remove(true)).status).toBe(200);
    expect(await pool.list(root)).toEqual([]);
    app.store.saveSession({...app.store.getSession(id)!,permissionProfile:'full_auto'});
    await writeFile(join(root,'file.txt'),'approved\n');
    expect(await (await post(base+'git/commit',{message:'approved'})).json()).toMatchObject({ok:true});
    expect(await (await get('git/status')).json()).toMatchObject({clean:true});
    expect((await post(base+'git/revert',{relPath:'../outside'})).status).toBe(400);
    await app.pluginCenter.togglePlugin('core:git',false);
    expect(app.kernel.getService('git.worktrees')).toBeUndefined();
    expect((await get('git/status')).status).toBe(409);
  } finally {
    await app.shutdown();
    await rm(dataDir,{recursive:true,force:true,maxRetries:4});
  }
},60000);
