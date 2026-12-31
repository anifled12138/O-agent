import { expect, it, afterEach } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import { mkdtemp, mkdir, readFile, writeFile, rm, rename, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { applyPatch, git, gitStatus, gitDiff, gitCommit, gitBranch, revertFile, WorktreePool, LanguageService, repoMap } from '../src/index.js';
import { GitStore } from '../../../apps/server/src/store-git.js';

const dirs: string[] = [];
async function fixture() {
  const parent = await mkdtemp(join(tmpdir(),'track2-'));
  dirs.push(parent);
  const root = join(parent,'project');
  await mkdir(root);
  return {root,parent};
}
afterEach(async()=>{
  for (const dir of dirs.splice(0)) await rm(dir,{recursive:true,force:true,maxRetries:3});
});

async function repo() {
  const {root,parent} = await fixture();
  await git(root,['init','-b','main']);
  await git(root,['config','user.name','Test']);
  await git(root,['config','user.email','test@example.invalid']);
  await git(root,['config','core.autocrlf','false']);
  await git(root,['config','commit.gpgsign','false']);
  await writeFile(join(root,'a.txt'),'one\ntwo\n');
  expect((await gitStatus(root)).files[0].status).toBe('untracked');
  await gitCommit(root,{message:'init',paths:['a.txt']});
  return {root,parent};
}

const multi = [
  '--- a/a.txt','+++ b/a.txt','@@ -1,2 +1,2 @@',' one','-two','+changed',
  '--- /dev/null','+++ b/sub/b.txt','@@ -0,0 +1 @@','+new','\\ No newline at end of file',
  '--- a/c.txt','+++ /dev/null','@@ -1 +0,0 @@','-old',
].join('\n');

it('preflights, relocates hunks, preserves EOL, adds and deletes with access records',async()=>{
  const {root} = await fixture();
  const events:string[] = [];
  await writeFile(join(root,'a.txt'),'extra\r\none\r\ntwo\r\n');
  await writeFile(join(root,'c.txt'),'old\n');
  await applyPatch(root,multi,{onAccess:(k,p)=>events.push(k+':'+p)});
  expect(await readFile(join(root,'a.txt'),'utf8')).toBe('extra\r\none\r\nchanged\r\n');
  expect(await readFile(join(root,'sub/b.txt'),'utf8')).toBe('new');
  expect(await readdir(root)).not.toContain('c.txt');
  expect(events).toEqual(['read:a.txt','read:sub/b.txt','read:c.txt','write:a.txt','write:sub/b.txt','write:c.txt']);
  await expect(applyPatch(root,multi.replaceAll('a.txt','../outside'))).rejects.toThrow();
});

it('rolls back published bytes and created directories on a late failure, refuses ambiguous matches',async()=>{
  const {root} = await fixture();
  await writeFile(join(root,'a.txt'),'one\ntwo\n');
  await writeFile(join(root,'c.txt'),'old\n');
  await expect(applyPatch(root,multi,{onAccess:(k,p)=>{
    if (k==='write' && p==='c.txt') throw Error('injected');
  }})).rejects.toThrow('injected');
  expect(await readFile(join(root,'a.txt'),'utf8')).toBe('one\ntwo\n');
  expect(await readFile(join(root,'c.txt'),'utf8')).toBe('old\n');
  expect((await readdir(root)).sort()).toEqual(['a.txt','c.txt']);
  await writeFile(join(root,'a.txt'),'x\none\ntwo\none\ntwo\n');
  await expect(applyPatch(root,multi)).rejects.toThrow(/不唯一/);
});

it('reads hunks and binary changes, commits only selected paths, restores a tracked file',async()=>{
  const {root} = await repo();
  await writeFile(join(root,'a.txt'),'one\nthree\n');
  await writeFile(join(root,'中文 space.txt'),'hi\n');
  await writeFile(join(root,'binary'),Buffer.from([0,1,2]));
  await git(root,['add','a.txt']);
  expect((await gitDiff(root,'a.txt'))[0].hunks[0].lines).toEqual([
    {kind:'context',oldLine:1,newLine:1,content:'one'},
    {kind:'delete',oldLine:2,content:'two'},{kind:'add',newLine:2,content:'three'},
  ]);
  expect((await gitDiff(root,'binary'))[0].binary).toBe(true);
  expect((await gitDiff(root,'中文 space.txt'))[0].hunks[0].lines[0].content).toBe('hi');
  await gitCommit(root,{message:'one path',paths:['中文 space.txt']});
  expect(await git(root,['show','HEAD:a.txt'])).toBe('one\ntwo\n');
  expect((await gitStatus(root)).files.find(f=>f.relPath==='a.txt')?.staged).toBe(true);
  await revertFile(root,'a.txt');
  expect(await readFile(join(root,'a.txt'),'utf8')).toBe('one\ntwo\n');
  expect((await gitBranch(root,'create','topic')).branches).toContain('topic');
  await expect(revertFile(root,'../a.txt')).rejects.toThrow();
});

it('isolates changes, reloads ownership after SQLite restart, includes committed edits and cleans missing trees',async()=>{
  const {root,parent} = await repo();
  const file = join(parent,'test.db');
  let db = new DatabaseSync(file);
  try {
    const first = new WorktreePool(new GitStore(db));
    const tree = await first.create({workspaceDir:root,label:'parallel',ownerTaskId:'t'});
    await writeFile(join(tree.path,'a.txt'),'changed\n');
    expect(await readFile(join(root,'a.txt'),'utf8')).toBe('one\ntwo\n');
    db.close();
    db = new DatabaseSync(file);
    const pool = new WorktreePool(new GitStore(db));
    expect(await pool.list(root)).toMatchObject([{id:tree.id,status:'dirty',ownerTaskId:'t'}]);
    await expect(pool.remove(tree.path)).rejects.toThrow(/未提交/);
    await gitCommit(tree.path,{message:'task',paths:['a.txt']});
    expect((await pool.diff(tree.path))[0]).toMatchObject({relPath:'a.txt',additions:1,deletions:2});
    expect(await pool.remove(tree.path)).toMatchObject({ok:true,retainedBranch:tree.branch});
    expect((await gitBranch(root)).branches).toContain(tree.branch);
    await expect(pool.remove(root,true)).rejects.toThrow();
    const missing = await pool.create({workspaceDir:root,label:'missing'});
    await rename(missing.path,join(parent,'relocated'));
    expect(await pool.list(root)).toEqual([]);
    expect(await git(root,['worktree','list'])).not.toContain(missing.branch);
    expect((await gitBranch(root)).branches).not.toContain(missing.branch);
    expect((await gitStatus(root)).clean).toBe(true);
  } finally {db.close();}
},60000);

it('degrades without a server and outlines symbols',async()=>{
  const {root} = await fixture();
  await writeFile(join(root,'example.py'),'def test(): pass');
  const lsp = new LanguageService(async()=>undefined);
  expect(await lsp.query(root,'example.py','diagnostics')).toMatchObject({available:false,diagnostics:[]});
  expect((await repoMap(root)).files[0].symbols[0]).toMatchObject({name:'test',line:1});
});

it('reads split JSON-RPC diagnostics for the current file',async()=>{
  const {root} = await fixture();
  await writeFile(join(root,'a.ts'),'const n: number = "错";');
  const fixtureServer = String.raw`
    process.stdin.on('data',buf=>{
      for (const s of buf.toString().split(/Content-Length: \d+\r\n\r\n/).filter(Boolean)) {
        const m = JSON.parse(s);
        if (m.id == null) continue;
        const result = m.method==='initialize' ? {capabilities:{diagnosticProvider:{}}} :
          m.params?.previousResultId === 'cached' ? {kind:'unchanged',resultId:'cached'} :
          {kind:'full',resultId:'cached',items:[{message:'类型错误',code:2322,severity:1,range:{start:{line:0,character:6},end:{line:0,character:7}}}]};
        const data = JSON.stringify({jsonrpc:'2.0',id:m.id,result});
        process.stdout.write('Content-Length: '+Buffer.byteLength(data)+'\r\n\r\n');
        setTimeout(()=>process.stdout.write(data),5);
      }
    });`;
  const lsp = new LanguageService(async()=>({command:process.execPath,args:['-e',fixtureServer]}));
  try {
    expect(await lsp.diagnostics(root,['a.ts'])).toMatchObject([{line:1,column:7,severity:'error',code:'2322',message:'类型错误'}]);
    expect(await lsp.diagnostics(root,['a.ts'])).toMatchObject([{code:'2322',message:'类型错误'}]);
  } finally { await lsp.dispose(); }
});

it.runIf(process.env.TRACK2_REAL_LSP)('uses a real TypeScript server for diagnostics, definitions and references',async()=>{
  const {root} = await fixture();
  await writeFile(join(root,'tsconfig.json'),'{"compilerOptions":{"strict":true}}');
  await writeFile(join(root,'a.ts'),'const n: number = "wrong";\nconst copy = n;\n');
  const lsp = new LanguageService();
  try {
  const report = await lsp.query(root,'a.ts','diagnostics');
  expect(report,JSON.stringify(report)).toMatchObject({available:true,diagnostics:expect.arrayContaining([expect.objectContaining({code:'2322'})])});
  expect((await lsp.query(root,'a.ts','definition',2,14)).locations[0]).toMatchObject({line:1,column:7});
  expect((await lsp.query(root,'a.ts','references',2,14)).locations.length).toBeGreaterThanOrEqual(2);
  } finally { await lsp.dispose(); }
});

it.runIf(process.env.TRACK2_PYRIGHT)('uses Pyright on the latest Python contents',async()=>{
  const {root} = await fixture();
  await writeFile(join(root,'bad.py'),'value: int = "text"\n');
  const lsp = new LanguageService();
  try {
  const first = await lsp.query(root,'bad.py','diagnostics');
  expect(first,JSON.stringify(first)).toMatchObject({available:true,diagnostics:expect.arrayContaining([
    expect.objectContaining({severity:'error',line:1}),
  ])});
  await writeFile(join(root,'bad.py'),'value: int = 1\n');
  expect(await lsp.query(root,'bad.py','diagnostics')).toMatchObject({available:true,diagnostics:[]});
  } finally { await lsp.dispose(); }
});

it('handles Git metadata, quoted paths, blank context and mixed EOLs with empty additions and removals', async () => {
  const {root} = await fixture();
  await writeFile(join(root,'old name.txt'),'one\r\n\nbefore\r\nend\n');
  const diff = [
    'diff --git a/old name.txt b/new name.txt','old mode 100644','new mode 100755',
    'similarity index 80%','rename from old name.txt','rename to new name.txt',
    '--- "a/old\\040name.txt"','+++ "b/new\\040name.txt"','@@ -1,4 +1,4 @@',
    ' one','','-before','+after',' end','--- /dev/null','+++ b/empty',
  ].join('\n');
  await applyPatch(root,diff);
  expect(await readFile(join(root,'new name.txt'),'utf8')).toBe('one\r\n\nafter\r\nend\n');
  expect(await readdir(root)).not.toContain('old name.txt');
  expect(await readFile(join(root,'empty'),'utf8')).toBe('');
  await applyPatch(root,'--- a/empty\n+++ /dev/null\n');
  expect(await readdir(root)).toEqual(['new name.txt']);
  await applyPatch(root,'diff --git a/zero b/zero\nnew file mode 100644\nindex 0000000..e69de29\n');
  expect(await readFile(join(root,'zero'),'utf8')).toBe('');
  await applyPatch(root,'diff --git a/zero b/zero\ndeleted file mode 100644\nindex e69de29..0000000\n');
  expect(await readdir(root)).toEqual(['new name.txt']);
});

it('preserves the sole working copy when unstaging in an unborn repository', async () => {
  const {root} = await fixture();
  await git(root,['init','-b','main']);
  await writeFile(join(root,'new.txt'),'x\r\ny\r\n');
  expect((await gitDiff(root))[0].hunks[0].lines.map(row=>row.content)).toEqual(['x','y']);
  await git(root,['add','new.txt']);
  expect(await revertFile(root,'new.txt')).toMatchObject({worktreePreserved:true});
  expect(await readFile(join(root,'new.txt'),'utf8')).toBe('x\r\ny\r\n');
  expect((await gitStatus(root)).files[0].status).toBe('untracked');
});

const scriptPatch = '--- a/x.ps1\n+++ b/x.ps1\n@@ -1,2 +1,2 @@\n-# 中文\n-你好\n+# 测试\n+世界\n';

it('preserves BOM bytes and CRLF on line one and rolls them back on a later failure', async () => {
  const {root} = await fixture();
  const file = join(root,'x.ps1');
  const original = Buffer.from('\uFEFF# 中文\r\n你好\r\n');
  await writeFile(file,original);
  const diff = scriptPatch + '--- /dev/null\n+++ b/new\n@@ -0,0 +1 @@\n+new\n';
  await expect(applyPatch(root,diff,{onAccess(kind,name) {
    if (kind === 'write' && name === 'new') throw Error('injected');
  }})).rejects.toThrow('injected');
  expect(await readFile(file)).toEqual(original);
  await applyPatch(root,diff);
  expect(await readFile(file)).toEqual(Buffer.from('\uFEFF# 测试\r\n世界\r\n'));
  expect(await readFile(join(root,'new'),'utf8')).toBe('new\n');
});

it.each([
  [Buffer.from('\uFEFF# 中文\r\n你好\r\n# 中文\r\n你好\r\n'), /Ambiguous.*lines 1, 3/],
  [Buffer.from('a\nb\nc\nd\n# 中文\n您好\n'), /# 中文\n您好[\s\S]*line 5/],
  [Buffer.from('# 中文\0\n你好\n'), /二进制/],
  [Buffer.from([0xff]), /utf/i],
] as const)('rejects ambiguous, missing or binary patch inputs %j before publishing', async (bytes, message) => {
  const {root} = await fixture();
  const file = join(root,'x.ps1');
  await writeFile(file, bytes);
  await expect(applyPatch(root,'--- /dev/null\n+++ b/new\n@@ -0,0 +1 @@\n+new\n' + scriptPatch))
    .rejects.toThrow(message);
  expect(await readFile(file)).toEqual(bytes);
  expect(await readdir(root)).toEqual(['x.ps1']);
});

it('prefers the exact LF hunk over a normalized match at the header position', async () => {
  const {root} = await fixture();
  const file = join(root,'x.ps1');
  await writeFile(file,'# 中文\r\n你好\r\n# 中文\n你好\n');
  await applyPatch(root,scriptPatch);
  expect(await readFile(file,'utf8')).toBe('# 中文\r\n你好\r\n# 测试\n世界\n');
});

it('counts normalized duplicates even when an earlier exact hunk consumed one', async () => {
  const {root} = await fixture();
  const file = join(root,'x');
  const original = Buffer.from('old\r\nold\r\n');
  await writeFile(file, original);
  const diff = '--- a/x\n+++ b/x\n@@ -1 +1 @@\n-old\r\n+one\n@@ -2 +2 @@\n-old\n+two\n';
  await expect(applyPatch(root, diff)).rejects.toThrow(/Ambiguous.*lines 1, 2/);
  expect(await readFile(file)).toEqual(original);
});
