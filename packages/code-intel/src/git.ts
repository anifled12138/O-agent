import { spawn } from 'node:child_process';
import { createReadStream, promises as fs } from 'node:fs';
import path from 'node:path';
import type { GitChangedFile, GitCommitRequest, GitDiffHunk, GitFileDiff, GitStatusSummary } from '@harness/protocol';
import { exclusive, filePath, relativeFile } from './paths.js';


export async function git(root: string, args: string[], allowed: number[] = []) {
  const env = { ...process.env, GIT_TERMINAL_PROMPT:'0', GIT_OPTIONAL_LOCKS:'0' };
  for (const name of ['GIT_DIR','GIT_WORK_TREE','GIT_COMMON_DIR','GIT_INDEX_FILE','GIT_OBJECT_DIRECTORY'])
    delete (env as NodeJS.ProcessEnv)[name];
  return new Promise<string>((resolve, reject) => {
    const child = spawn('git', ['--literal-pathspecs','-c','core.quotepath=false','-c','core.fsmonitor=false',...args],
      {cwd:root, env, windowsHide:true, stdio:['ignore','pipe','pipe']});
    const stdout: string[] = [], stderr: string[] = [];
    child.once('error', reject);
    child.stdout.setEncoding('utf8').on('data', s => stdout.push(s)).once('error', reject);
    child.stderr.setEncoding('utf8').on('data', s => stderr.push(s)).once('error', reject);
    child.once('close', (code, signal) => {
      if (code === 0 || (code !== null && allowed.includes(code))) resolve(stdout.join(''));
      else reject(Error(stderr.join('').trim() || 'Git exited: ' + (signal ?? code)));
    });
  });
}

export async function repository(root: string) {
  const dir = await fs.realpath(root);
  const top = (await git(dir,['rev-parse','--show-toplevel'])).trimEnd();
  if (path.relative(dir,await fs.realpath(top))) throw Error('工作区必须是 Git 仓库根目录');
  return dir;
}

export async function head(root: string, ref = 'HEAD') {
  if (!ref || typeof ref !== 'string' || ref.startsWith('-') || /[\s\0:]/.test(ref)) throw Error('无效 Git 引用');
  const sha = (await git(root,['rev-parse','--verify','--end-of-options',ref+'^{commit}'])).trim();
  if (!/^[0-9a-f]{40,64}$/.test(sha)) throw Error('无法确认提交');
  return sha;
}

function statusKind(xy: string): GitChangedFile['status'] {
  if (/U|AA|DD/.test(xy)) return 'conflicted';
  if (xy === '??') return 'untracked';
  if (xy.includes('R')) return 'renamed';
  if (xy.includes('D')) return 'deleted';
  return xy.includes('A') ? 'added' : 'modified';
}

function parseStatus(raw: string) {
  const fields = raw.split('\0');
  const files: GitChangedFile[] = [];
  for (let i=0; i<fields.length && fields[i]; i++) {
    const xy = fields[i].slice(0,2);
    const relPath = fields[i].slice(3);
    const oldPath = /[RC]/.test(xy) ? fields[++i] : undefined;
    files.push({relPath, oldPath, status:statusKind(xy), staged:![' ','?'].includes(xy[0]), additions:0,deletions:0});
  }
  return files;
}

const diffArgs = ['diff','--no-ext-diff','--no-textconv','--no-color','--no-renames'];
async function state(root: string, base?: string, filter?: string, collectDiff = false) {
  const files = parseStatus(await git(root,['status','--porcelain=v1','-z','-uall','--renames']));
  const sha = (await git(root,['rev-parse','--verify','--quiet','HEAD'],[1])).trim();
  const ref = base ? await head(root,base) : sha;
  const args = [...diffArgs,...(ref ? [ref] : [])];
  // In an unborn repository combine index and worktree by comparing to the empty tree.
  if (!ref) {
    const empty = (await git(root,['hash-object','-t','tree','--stdin'])).trim();
    args.push(empty);
  }
  const nums = (await git(root,[...args,'--numstat','-z'])).split('\0');
  const byName = new Map(files.map(f=>[f.relPath,f]));
  for (const f of files) if (f.oldPath) byName.set(f.oldPath,f);
  for (const entry of nums) {
    if (!entry) continue;
    const [adds,dels,...parts] = entry.split('\t');
    const relPath = parts.join('\t');
    let file = byName.get(relPath);
    if (!file && base) {
      file = {relPath,status:'modified',staged:false,additions:0,deletions:0};
      files.push(file);
    }
    if (file) {
      file.additions += Number(adds) || 0;
      file.deletions += Number(dels) || 0;
    }
  }
  const untracked = new Map<string, Buffer>();
  const vanished = new Set<string>();
  for (const file of files) {
    if (file.status !== 'untracked' || (filter && file.relPath !== filter)) continue;
    const name = path.join(root,file.relPath);
    try {
      if (!(await fs.lstat(name)).isFile()) continue;
      const chunks: Buffer[] = [];
      let last: number | undefined;
      for await (const chunk of createReadStream(await filePath(root,file.relPath))) {
        if (chunk.includes(0)) {
          file.additions = 0;
          last = undefined;
          // Only the binary marker is needed. Never retain arbitrary binary payloads.
          chunks.length = 0;
          chunks.push(Buffer.from([0]));
          break;
        }
        for (const byte of chunk) if (byte === 10) file.additions++;
        last = chunk.at(-1);
        if (collectDiff) chunks.push(chunk);
      }
      if (last !== undefined && last !== 10) file.additions++;
      if (collectDiff) untracked.set(file.relPath, Buffer.concat(chunks));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      vanished.add(file.relPath);
      continue;
    }
  }
  return {files:files.filter(f => !vanished.has(f.relPath)),sha,args,untracked};
}

export async function gitStatus(root: string): Promise<GitStatusSummary> {
  try { await repository(root); }
  catch (e) {
    if (!(e instanceof Error && /not a git repository|工作区必须/.test(e.message))) throw e;
    return {isGitRepo:false,branch:'',ahead:0,behind:0,clean:true,files:[]};
  }
  const [{files,sha},symbol] = await Promise.all([state(root),git(root,['symbolic-ref','--short','-q','HEAD'],[1])]);
  const branch = symbol.trim() || 'HEAD';
  let ahead = 0, behind = 0;
  if (sha && branch !== 'HEAD' && (await git(root,['rev-parse','--quiet','--verify','@{u}'],[1,128])).trim()) {
    [ahead,behind] = (await git(root,['rev-list','--left-right','--count','HEAD...@{u}'])).trim().split(/\s+/).map(Number);
  }
  return {isGitRepo:true,branch,headSha:sha || undefined,ahead,behind,clean:files.length===0,files};
}

export function hunks(raw: string, rel: string) {
  const result: GitDiffHunk[] = [];
  let h: GitDiffHunk | undefined;
  let a = 0, b = 0;
  for (const line of raw.split(/\r?\n/)) {
    if (line.startsWith('diff --git ')) h = undefined;
    const m = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (m) {
      a = Number(m[1]); b = Number(m[3]);
      h = {id:rel+'#'+result.length, header:line,oldStart:a,oldLines:Number(m[2] ?? 1),
        newStart:b,newLines:Number(m[4] ?? 1),lines:[]};
      result.push(h);
    } else if (h && /^[ +\-]/.test(line)) {
      const kind = line[0] === '+' ? 'add' : line[0] === '-' ? 'delete' : 'context';
      h.lines.push({kind,oldLine:kind==='add'?undefined:a++,newLine:kind==='delete'?undefined:b++,content:line.slice(1)});
    }
  }
  return result;
}

export async function gitDiff(root: string, relPath?: string, base?: string): Promise<GitFileDiff[]> {
  await repository(root);
  const rel = relPath === undefined ? undefined : relativeFile(relPath);
  const {files,args,untracked} = await state(root,base,rel,true);
  const result: GitFileDiff[] = [];
  for (const file of files) {
    if (rel && file.relPath !== rel && file.oldPath !== rel) continue;
    const item: GitFileDiff = {...file,binary:false,hunks:[]};
    result.push(item);
    let raw: string;
    if (file.status === 'untracked') {
      // Avoid spawning one Git process per new file. Untracked files are a single addition hunk.
      const bytes = untracked.get(file.relPath);
      if (!bytes) { item.truncated = true; continue; }
      item.binary = bytes.includes(0);
      if (item.binary || !bytes.length) continue;
      const count = file.additions;
      const lines = bytes.toString('utf8').replace(/\r?\n$/,'').split(/\r?\n/);
      item.hunks = [{id:file.relPath+'#0',header:'@@ -0,0 +1'+(count===1?'':','+count)+' @@',
        oldStart:0,oldLines:0,newStart:1,newLines:count,
        lines:lines.map((content,k)=>({kind:'add',newLine:k+1,content}))}];
      continue;
    } else {
      raw = await git(root,[...args,'--',...(file.oldPath?[file.oldPath]:[]),file.relPath]);
    }
    item.binary = /^Binary files /m.test(raw);
    if (base && !file.oldPath) {
      if (/^new file mode /m.test(raw)) item.status = 'added';
      if (/^deleted file mode /m.test(raw)) item.status = 'deleted';
    }
    item.hunks = hunks(raw,file.relPath);
  }
  return result;
}

export async function gitCommit(root:string, req:GitCommitRequest) {
  return exclusive(root,async()=>{
    await repository(root);
    if (typeof req.message !== 'string' || !req.message.trim()) throw Error('请填写提交信息');
    if (req.paths !== undefined && (!Array.isArray(req.paths) || !req.paths.length)) throw Error('提交路径不能为空');
    const paths = [...new Set((req.paths ?? []).map(relativeFile))];
    const status = await state(root);
    const fresh: string[] = [];
    for (const p of paths) {
      await filePath(root,p);
      const f = status.files.find(row=>row.relPath===p);
      if (!f) throw Error('路径无变更 ' + p);
      if (f.status === 'untracked') fresh.push(p);
      if (f.oldPath && !paths.includes(f.oldPath)) await filePath(root,f.oldPath);
    }
    const old = status.files.filter(f=>f.oldPath && paths.includes(f.relPath)).map(f=>f.oldPath!);
    if (fresh.length) await git(root,['add','-N','--',...fresh]);
    try {
      await git(root,['commit','-m',req.message,...(paths.length?['--only','--',...paths,...old]:[])]);
    } catch (err) {
      if (fresh.length) {
        try {
          await git(root, status.sha ? ['reset','--',...fresh] : ['rm','--cached','-f','--',...fresh]);
          if ((await git(root,['ls-files','-z','--',...fresh])).length) throw Error('Index rollback failed');
        } catch (rollback) {
          throw new AggregateError([err,rollback], 'Commit and index rollback failed');
        }
      }
      throw err;
    }
    const commitSha = await head(root);
    if (commitSha === status.sha) throw Error('提交未生效');
    return {ok:true,commitSha};
  });
}

export async function revertFile(root:string, value:unknown) {
  return exclusive(root, async()=>{
    await repository(root);
    const rel = relativeFile(value);
    await filePath(root,rel);
    const {files, sha} = await state(root,undefined,rel);
    const file = files.find(f=>f.relPath===rel);
    if (!file || file.status === 'untracked' || file.status === 'conflicted') throw Error('仅可还原有变更的受跟踪文件');
    const paths = [rel];
    if (file.oldPath) { await filePath(root,file.oldPath); paths.push(file.oldPath); }
    if (!sha) {
      // There is no baseline to restore. Undo staging without destroying the only copy.
      await git(root,['rm','--cached','-f','--',...paths]);
      if ((await git(root,['ls-files','-z','--',...paths])).length) throw Error('Unstage failed');
      return {ok:true,paths,unborn:true,worktreePreserved:true};
    }
    await git(root,['restore','--source=HEAD','--staged','--worktree','--',...paths]);
    if ((await git(root,['status','--porcelain=v1','--',...paths])).trim()) throw Error('文件还原未生效');
    return {ok:true,paths};
  });
}

export async function gitBranch(root:string, action = 'list', name?:string) {
  await repository(root);
  const list = async()=>({
    current:(await git(root,['symbolic-ref','--short','-q','HEAD'],[1])).trim() || 'HEAD',
    branches:(await git(root,['for-each-ref','--format=%(refname:short)','refs/heads/'])).trim().split('\n').filter(Boolean),
  });
  if (action === 'list') return list();
  if (action !== 'create' || !name || typeof name !== 'string' || name.startsWith('-')) throw Error('仅支持列出或新建分支');
  return exclusive(root,async()=>{
    await git(root,['check-ref-format','refs/heads/'+name]);
    await git(root,['branch',name,'HEAD']);
    const state = await list();
    if (!state.branches.includes(name)) throw Error('分支创建未生效');
    return state;
  });
}
