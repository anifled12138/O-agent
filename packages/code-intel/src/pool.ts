import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import type { WorktreeInfo } from '@harness/protocol';
import type { WorktreePoolService } from './index.js';
import { exclusive } from './paths.js';
import { git, gitDiff, gitStatus, head, repository } from './git.js';

export interface TrackedTree extends WorktreeInfo {
  workspaceDir: string;
  baseSha: string;
}

export interface TreeRegistry {
  save(tree: TrackedTree): void;
  find(dir: string): TrackedTree | undefined;
  all(root: string): TrackedTree[];
  forget(id: string): void;
}

async function registered(root: string, dir: string) {
  const list = await git(root,['worktree','list','--porcelain','-z']);
  return list.split('\0').some(line=>line.startsWith('worktree ') && !path.relative(dir,line.slice(9)));
}

async function present(dir: string) {
  const stat = await fs.lstat(dir).catch(e=>{if (e.code!=='ENOENT') throw e;});
  if (stat && (!stat.isDirectory() || stat.isSymbolicLink())) throw Error('工作树路径已被替换');
  return !!stat;
}

function info(t: TrackedTree): WorktreeInfo {
  const {workspaceDir,baseSha,...result} = t;
  return result;
}

export class WorktreePool implements WorktreePoolService {
  constructor(private readonly registry: TreeRegistry) {}

  async create(params: {workspaceDir:string;label:string;baseRef?:string;ownerTaskId?:string}) {
    const root = await repository(params.workspaceDir);
    return exclusive(root,async()=>{
      if (typeof params.label !== 'string' || !params.label.trim()) throw Error('需要任务名称');
      const id = randomUUID();
      const baseSha = await head(root,params.baseRef);
      // Siblings keep worktree files out of the main workspace CAS and status.
      const dir = path.join(path.dirname(root),'o-wt-'+id);
      const tree: TrackedTree = {id,label:params.label,workspaceDir:root,baseSha,path:dir,
        branch:'o-agent/'+id,headSha:baseSha,ownerTaskId:params.ownerTaskId,
        status:'active',createdAt:new Date().toISOString()};
      if (await present(dir)) throw Error('工作树路径已占用');
      // Persist intent before Git changes anything. A restart can reconcile this row.
      this.registry.save(tree);
      try {
        await git(root,['worktree','add','-b',tree.branch,dir,baseSha]);
        const actual = await this.refresh(tree);
        if (!actual || actual.headSha !== baseSha || actual.branch !== tree.branch) throw Error('工作树创建校验失败');
        return actual;
      } catch (error) {
        try { await this.cleanup(tree,false); }
        catch (cleanup) { throw new AggregateError([error,cleanup],'工作树创建失败，已保留记录以便恢复 '+dir); }
        throw error;
      }
    });
  }

  private async refresh(tree: TrackedTree) {
    if (!await present(tree.path)) {
      await this.cleanup(tree,false);
      return;
    }
    if (!await registered(tree.workspaceDir,tree.path)) throw Error('工作树未注册，保留现场 '+tree.path);
    const state = await gitStatus(tree.path);
    if (!state.isGitRepo || !state.headSha) throw Error('无法读取工作树 '+tree.path);
    const current:TrackedTree = {...tree,headSha:state.headSha,status:state.clean?'clean':'dirty'};
    this.registry.save(current);
    return {...info(current),branch:state.branch};
  }

  async list(workspaceDir: string) {
    const root = await repository(workspaceDir);
    return exclusive(root,async()=>{
      const trees: WorktreeInfo[] = [];
      for (const row of this.registry.all(root)) {
        const current = await this.refresh(row);
        if (current) trees.push(current);
      }
      return trees;
    });
  }

  private get(dir:string) {
    const tree = this.registry.find(path.resolve(dir));
    if (!tree || path.relative(tree.path, path.join(path.dirname(tree.workspaceDir),'o-wt-'+tree.id)) || path.relative(tree.path, path.resolve(dir))) throw Error('未知工作树');
    return tree;
  }

  async diff(dir: string) {
    const tree = this.get(dir);
    return exclusive(tree.workspaceDir,async()=>{
      if (!await registered(tree.workspaceDir,tree.path)) throw Error('工作树已失效');
      return gitDiff(tree.path,undefined,tree.baseSha);
    });
  }

  private async cleanup(tree: TrackedTree, force:boolean) {
    const root = tree.workspaceDir;
    const exists = await present(tree.path);
    const tracked = await registered(root,tree.path);
    if (exists && !tracked) throw Error('拒绝删除未注册的目录');
    if (tracked) {
      if (exists && !force && !(await gitStatus(tree.path)).clean) throw Error('工作树存在未提交更改');
      await git(root,['worktree','remove',...(force || !exists ? ['--force'] : []),tree.path]);
    }
    if (await present(tree.path) || await registered(root,tree.path)) throw Error('工作树清理未完成');
    // Never discard commits: retain the task branch if it moved away from its starting commit.
    const ref = 'refs/heads/'+tree.branch;
    const sha = (await git(root,['rev-parse','--verify','--quiet',ref],[1])).trim();
    if (sha === tree.baseSha) await git(root,['update-ref','-d',ref,tree.baseSha]);
    this.registry.forget(tree.id);
    return {ok:true,retainedBranch:sha && sha !== tree.baseSha ? tree.branch : undefined};
  }

  async remove(dir: string, force=false) {
    const tree = this.get(dir);
    return exclusive(tree.workspaceDir,()=>this.cleanup(this.get(dir),force===true));
  }
}
