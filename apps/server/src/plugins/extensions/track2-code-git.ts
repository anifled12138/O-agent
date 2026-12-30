import { createGitPlugin, createLspPlugin, createPatchPlugin } from '@harness/code-intel';
import { withSessionLock } from '../workspace-attribution.js';
import type { Scope } from '@harness/kernel';
import type { TrackPluginExtensionContext } from './types.js';

export function registerTrack2CodeGitPlugins(ctx: TrackPluginExtensionContext) {
  const {pluginCenter,store,runtimeHooks} = ctx;
  // Extend the frozen attribution hook's file allowlist through its existing CAS recorder.
  const evidence = (name:string) => (scope:Scope) => {
    runtimeHooks?.register({
      id:'file-evidence:'+name,priority:30,failClosed:true,
      async aroundToolExecution(call,next) {
        if (!call.isWorkspaceLocal || call.toolCall.name!==name || !pluginCenter.isEnabled('core:workspace-attribution')) return next();
        const toolCallId = call.invocationId ?? [call.runId,call.stepIndex,call.toolCall.id].join(':');
        return withSessionLock(call.sessionId, () => store.workspace.trackFile({sessionId:call.sessionId,workspaceDir:call.workspaceDir,toolCallId},
          call.stepId || 'turn_'+call.runId,record=>{
            if (!call.access) throw Error('缺少文件归因记录器');
            call.access.onAccess = record;
            return next();
          },call.recordChanges,call.hookSignal));
      },
    },scope);
  };

  pluginCenter.registerSpec({id:'core:patch',name:'多文件补丁',category:'workspace',defaultEnabled:true,
    description:'使用统一 diff 修改多个文件，支持行号漂移、回滚和文件归因。',tools:['apply_patch'],
    factory:()=>createPatchPlugin(evidence('apply_patch'))});
  pluginCenter.registerSpec({id:'core:git',name:'Git 与独立工作树',category:'workspace',defaultEnabled:true,
    description:'检查代码变更、还原文件、提交、新建分支，为任务分配独立工作树。',
    tools:['git_status','git_diff','git_revert_file','git_commit','git_branch'],
    factory:()=>createGitPlugin(store.git,evidence('git_revert_file'))});
  pluginCenter.registerSpec({id:'core:lsp',name:'代码感知',category:'workspace',defaultEnabled:true,
    description:'按需启动本机 TypeScript、Pyright 或 gopls，文件写入后自动诊断。无需语言服务也可查看符号大纲。',
    tools:['lsp_diagnostics','lsp_references','lsp_definition','repo_map'],
    factory:()=>createLspPlugin((scope,lsp)=>{
      runtimeHooks?.register({
        id:'post-write-lsp',priority:20,
        async aroundToolExecution(call,next) {
          const result = await next();
          if (!call.isWorkspaceLocal || !['apply_patch','write_file','edit_file','fs_write'].includes(call.toolCall.name)) return result;
          const out = result.output as {path?:string;files?:{relPath:string;status:string}[]};
          const paths = out.path ? [out.path] : out.files?.filter(f=>f.status!=='deleted').map(f=>f.relPath);
          if (!paths?.length) return result;
          const report = await lsp.inspect(call.workspaceDir,paths,call.hookSignal);
          return {...result,output:{...out,lsp:report}};
        },
      },scope);
    })});
}
