import { inlineBudget, makeCoreContract, type CapabilityExecutionContext, type KernelPlugin, type Microkernel, type Scope } from '@harness/kernel';
import type { JsonSchema } from '@harness/protocol';
import { gitBranch, gitCommit, gitDiff, gitStatus, revertFile } from './git.js';
import { applyPatch } from './patch.js';
import { LanguageService, repoMap } from './lsp.js';
import { WorktreePool, type TreeRegistry } from './pool.js';
import type { CodeIntelService } from './index.js';

type Setup = (scope: Scope)=>void;
type Args = Record<string,unknown>;
const text: JsonSchema = {type:'string'};
const paths: JsonSchema = {type:'array',items:text};

function register(kernel:Microkernel, scope:Scope, pluginId:string) {
  return (name:string, description:string, properties:Record<string,JsonSchema>, required:string[],
    run:(args:Args,ctx:CapabilityExecutionContext)=>Promise<object>, write=false)=>{
    const contract = makeCoreContract({id:'core.'+name,name,pluginId,description,
      exposure:pluginId==='core:lsp' ? 'deferred' : undefined,
      effectClass:write?'irreversible':'read_only',inputSchema:{type:'object',properties,required,additionalProperties:false}});
    kernel.registerScopedCapability(scope,contract,async(args,ctx)=>{
      ctx.signal?.throwIfAborted();
      const result: Record<string,unknown> = {...await run(args,ctx)};
      const { artifactOutput, ...output } = result;
      const budget = inlineBudget(ctx);
      const full = typeof artifactOutput === 'string' ? artifactOutput : undefined;
      const json = JSON.stringify(output);
      if (write || json.length <= budget) return {output,artifactOutput:full};
      // Keep large single-file hunks and symbol lists in the artifact too.
      // The tool preview retains the result shape and explicit counts.
      const preview: Record<string,unknown> = {...output,truncated:true};
      let remaining = budget;
      for (const [key,value] of Object.entries(output)) {
        if (Array.isArray(value)) {
          const rows:unknown[] = [];
          for (const item of value) {
            remaining -= JSON.stringify(item).length + 1;
            if (remaining < 0) break;
            rows.push(item);
          }
          preview[key] = rows;
          preview[key+'Count'] = value.length;
        } else if (typeof value === 'string' && value.length > budget) preview[key] = value.slice(0,budget);
      }
      return {output:preview,artifactOutput:full ?? JSON.stringify(output,null,2)};
    });
  };
}

export function createPatchPlugin(setup?:Setup):KernelPlugin {
  return {id:'core:patch',name:'多文件补丁',setup(kernel,scope) {
    setup?.(scope);
    register(kernel,scope,'core:patch')('apply_patch',
      '应用 UTF-8 统一 diff，使用 --- a/path、+++ b/path、@@ 行号区块，新增或删除用 /dev/null。精确优先，漂移或 LF/CRLF 等价匹配须唯一。保留 BOM 和换行风格，失配提示候选行，失败回滚。支持空文件、Git 引号路径及重命名和复制头，忽略模式变更。',
      {patch:text},['patch'],(a,c)=>applyPatch(c.workspaceDir,a.patch as string,c),true);
  }};
}

export function createGitPlugin(registry: TreeRegistry, setup?:Setup):KernelPlugin {
  return {id:'core:git',name:'Git 工作区',provides:['git.worktrees','code.intel'],setup(kernel,scope) {
    setup?.(scope);
    const pool = new WorktreePool(registry);
    kernel.provideService(scope,'git.worktrees',pool);
    kernel.provideService<CodeIntelService>(scope,'code.intel',{
      status:gitStatus,diff:gitDiff,commit:gitCommit,
      diagnostics:(root,paths)=>kernel.getService<LanguageService>('lsp')?.diagnostics(root,paths) ?? Promise.resolve([]),
    });
    const tool = register(kernel,scope,'core:git');
    tool('git_status','读取 Git 分支、领先落后数以及暂存、未暂存和未跟踪文件。',{},[],
      (_,c)=>gitStatus(c.workspaceDir));
    tool('git_diff','工作区相对 HEAD 的差异和行号，含未跟踪文件。truncated 时另存完整差异。',
      {path:text},[],async(a,c)=>{
        const files = await gitDiff(c.workspaceDir,a.path as string|undefined);
        for (const f of files) c.onAccess?.('read',f.relPath);
        return {files};
      });
    tool('git_revert_file','将单个受跟踪文件及其暂存区恢复至 HEAD，会丢弃本地修改。首次提交前仅取消暂存并保留工作区内容。',{path:text},['path'],
      async(a,c)=>{
        const result = await revertFile(c.workspaceDir,a.path);
        for (const rel of result.paths) c.onAccess?.('write',rel);
        return result;
      },true);
    tool('git_commit','提交指定路径的当前内容。省略 paths 时只提交已暂存内容。',{message:text,paths},['message'],
      (a,c)=>gitCommit(c.workspaceDir,{message:a.message as string,paths:a.paths as string[]|undefined}),true);
    tool('git_branch','列出分支或从 HEAD 创建本地分支，不切换工作区。',{action:{type:'string',enum:['list','create']},name:text},[],
      (a,c)=>gitBranch(c.workspaceDir,a.action as string|undefined,a.name as string|undefined),true);
  }};
}

export function createLspPlugin(setup?:(scope:Scope,service:LanguageService)=>void):KernelPlugin {
  return {id:'core:lsp',name:'代码感知',provides:['lsp'],setup(kernel,scope) {
    const service = new LanguageService();
    kernel.provideService(scope,'lsp',service);
    scope.effect('stop language servers',()=>service.dispose());
    setup?.(scope,service);
    const tool = register(kernel,scope,'core:lsp');
    tool('repo_map','按引用排名列出 TS/JS、Python、Go、Rust 符号。超出预览另存全图。',
      {path:text,maxFiles:{type:'integer'},maxSymbolsPerFile:{type:'integer'}},[],
      (a,c)=>repoMap(c.workspaceDir,rel=>c.onAccess?.('read',rel),{
        path:a.path as string|undefined,maxFiles:a.maxFiles as number|undefined,
        maxSymbolsPerFile:a.maxSymbolsPerFile as number|undefined,signal:c.signal,
      }));
    tool('lsp_diagnostics','文件诊断，区分 unavailable 和 error。超长另存。',
      {path:text,paths},[],(a,c)=>{
        const list = a.path ? [a.path as string] : a.paths as string[]|undefined;
        return service.inspect(c.workspaceDir,list,c.signal);
      });
    tool('lsp_workspace_symbols','按名称搜索工作区符号。根据项目清单和源文件识别语言，limit 控制预览。行列从 1 开始，unavailable 列出不可用的服务。',
      {query:text,limit:{type:'integer'}},['query'],
      (a,c)=>service.workspaceSymbols(c.workspaceDir,a.query as string,a.limit as number|undefined,c.signal));
    const cursor = {path:text,line:{type:'integer'},column:{type:'integer'}} satisfies Record<string,JsonSchema>;
    tool('lsp_hover','获取指定位置的签名和文档（Markdown 或纯文本）。行列从 1 开始，无内容时 text 为空，未安装服务时返回原因。',
      cursor,['path','line','column'],
      (a,c)=>service.hover(c.workspaceDir,a.path as string,Number(a.line),Number(a.column),c.signal));
    for (const kind of ['definition','references'] as const) {
      tool('lsp_'+kind,'查工作区'+(kind==='definition'?'定义':'引用')+'，行列从 1 起。超长另存。',
        cursor,['path','line','column'],
        (a,c)=>service.query(c.workspaceDir,a.path as string,kind,Number(a.line),Number(a.column),c.signal));
    }
  }};
}
