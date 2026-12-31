import type { Hono, Context } from 'hono';
import { gitBranch, gitCommit, gitDiff, gitStatus, repoMap, revertFile, type LanguageService, type WorktreePool } from '@harness/code-intel';
import type { GitCommitRequest } from '@harness/protocol';
import type { ServerRouteContext } from './context.js';

export function registerGitRoutes(app: Hono, ctx: ServerRouteContext) {
  const prefix = '/api/v2/sessions/:id/';
  type Body = Record<string,unknown>;
  function endpoint(method:'get'|'post'|'delete', route:string,
    execute:(root:string,body:Body,c:Context)=>Promise<unknown>) {
    app[method](prefix+route,async c=>{
      const session = ctx.store.getSession(c.req.param('id')!);
      if (!session) return c.json({error:'会话不存在'},404);
      if (session.executionNodeId !== ctx.config.runtimeId) return c.json({error:'请在工作区所在节点执行'},409);
      const lsp = route.startsWith('lsp/');
      if (!ctx.pluginCenter.isEnabled(lsp?'core:lsp':'core:git')) return c.json({error:'插件未启用'},409);
      if (!lsp && method !== 'get') {
        // These mutations are explicit user actions. Agent Git tools go through the approval gate.
        if (ctx.store.runtime.getActiveLease(session.id)) return c.json({error:'任务正在执行'},409);
        const origin = c.req.header('origin');
        if (origin && origin !== new URL(c.req.url).origin && !ctx.extraOrigins.includes(origin) &&
            (!ctx.config.authToken || !ctx.isValidAuthToken(c.req.header('authorization')?.replace(/^Bearer\s+/i,''))))
          return c.json({error:'不允许跨来源修改工作区'},403);
      }
      if (method==='post' && !c.req.header('content-type')?.toLowerCase().includes('application/json'))
        return c.json({error:'请使用 JSON 请求'},415);
      try {
        const body = method==='post' ? await c.req.json<unknown>() : c.req.query();
        if (!body || typeof body !== 'object' || Array.isArray(body))
          return c.json({error:'需要 JSON 对象'},400);
        const result = await execute(session.workspaceDir,body as Body,c);
        c.header('Cache-Control','no-store');
        return c.json(result as object);
      } catch (e) {
        return c.json({error:e instanceof Error?e.message:'工作区操作失败'},400);
      }
    });
  }

  endpoint('get','git/status',gitStatus);
  endpoint('get','git/diff',async(root,b)=>({diffs:await gitDiff(root,(b.path ?? b.relPath) as string|undefined)}));
  endpoint('post','git/commit',async(root,b)=>{
    const req:GitCommitRequest = {message:b.message as string,paths:b.paths as string[]|undefined};
    // The review pane submits just a message. Preserve any explicit staging selection.
    if (req.paths === undefined) {
      const {files} = await gitStatus(root);
      if (!files.some(f=>f.staged)) req.paths = files.map(f=>f.relPath);
    }
    return gitCommit(root,req);
  });
  for (const route of ['git/revert','git/revert-file'])
    endpoint('post',route,(root,b)=>revertFile(root,b.path ?? b.relPath));
  endpoint('get','git/branch',root=>gitBranch(root));
  endpoint('post','git/branch',(root,b)=>gitBranch(root,String(b.action ?? 'create'),b.name as string));
  const pool = ()=>ctx.kernel.getService<WorktreePool>('git.worktrees')!;
  endpoint('get','worktrees',async root=>({worktrees:await pool().list(root)}));
  endpoint('post','worktrees',async(root,b,c)=>({worktree:await pool().create({
    workspaceDir:root,label:b.label as string,baseRef:b.baseRef as string|undefined,ownerTaskId:c.req.param('id'),
  })}));
  const tree = async(root:string,c:Context)=>{
    const match = (await pool().list(root)).find(t=>t.id===c.req.param('treeId'));
    if (!match) throw Error('当前工作区无此工作树');
    return match.path;
  };
  endpoint('get','worktrees/:treeId/diff',async(root,_,c)=>({files:await pool().diff(await tree(root,c))}));
  endpoint('delete','worktrees/:treeId',async(root,b,c)=>pool().remove(await tree(root,c),b.force==='true'));

  const service = ()=>ctx.kernel.getService<LanguageService>('lsp')!;
  function coordinate(value:unknown) {
    const n = typeof value === 'string' ? Number(value) : value;
    // LanguageService accepts one-based positions and converts them to LSP offsets.
    if (typeof n !== 'number' || !Number.isSafeInteger(n) || n < 1) throw Error('行列从 1 开始');
    return n;
  }
  for (const method of ['get','post'] as const) {
    endpoint(method,'lsp/diagnostics',(root,b,c)=>service().inspect(root,b.path?[String(b.path)]:b.paths as string[]|undefined,c.req.raw.signal));
    for (const kind of ['definition','references'] as const) {
      endpoint(method,'lsp/'+kind,(root,b,c)=>{
        if (typeof b.path !== 'string' || !b.path.trim()) throw Error('需要非空文件路径');
        return service().query(root,b.path,kind,coordinate(b.line),coordinate(b.column),c.req.raw.signal);
      });
    }
  }
  endpoint('get','lsp/repo-map',root=>repoMap(root));
}
