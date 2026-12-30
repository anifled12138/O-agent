import { Microkernel } from '@harness/kernel';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { LanguageService, repoMap, createLspPlugin } from '../src/index.js';
import { detect } from '../src/rpc.js';

let root:string;
beforeEach(async()=>{ root = await mkdtemp(join(tmpdir(),'intel space-')); });
afterEach(async()=>{ await rm(root,{recursive:true,force:true,maxRetries:4}); });

async function fixture(files:Record<string,string>) {
  for (const [rel,text] of Object.entries(files)) {
    await mkdir(dirname(join(root,rel)),{recursive:true});
    await writeFile(join(root,rel),text);
  }
}

it('extracts public AST declarations, tracks distinct importers and ranks across languages',async()=>{
  const files = {
    'src/core.ts':`/* export class Fake {} */
export interface Port { send(value: string): void }
export type Id = string;
export enum Phase { Ready }
export class Client {
  private hide() {} protected skip() {} #secret() {}
  public async send(
    value: string
  ): Promise<void> { const local = value; }
}
export async function
  load<T>(
    id: Id
  ): Promise<T> { throw Error(id); }
export const size = 42, arrow = (s: string) => s.length;`,
    'ui.tsx':`import { load } from './src/core.js';
import type { Port } from './src/core';
export const View = () => <div/>;`,
    'index.mts':"export * from './src/core.js'",
    'index.mjs':"import './src/core'; export function boot() {}",
    'use.js':"const lib = require('./src/core');",
    'leaf.jsx':"export const Leaf = () => <span />;",
    'pkg/worker.py':`"""
class Fake:
    pass
"""
class Worker:
    async def run(
        self, x: int
    ) -> int:
        return x
def other(): pass`,
    'pkg/main.py':'from .worker import Worker\nimport pkg.worker as worker',
    'engine/service.go':`package engine
type Service struct {}
type Reader interface { Get() int }
func (s *Service) Get(
  x int,
) int { return x }`,
    'main.go':'package main\nimport (\n api "example.org/demo/engine"\n)\nfunc main() {}',
    'src/model.rs':`#[derive(Debug)]
pub struct Model { id: u32 }
pub enum Status { Ready }
pub trait Read { fn read(&self) -> u32; }
impl Read for Model {
  fn read(&self) -> u32 { self.id }
}
pub async fn load() {}`,
    'src/main.rs':'use crate::model::{Model, Read};\nfn main() {}',
  };
  await fixture(files);
  const reads:string[] = [];
  const map = await repoMap(root,p=>reads.push(p));
  expect(reads.sort()).toEqual(Object.keys(files).sort());
  expect(map.truncated).toBe(false);
  const byPath = (name:string)=>map.files.find(f=>f.relPath===name)!;
  expect(map.files[0]).toMatchObject({relPath:'src/core.ts',referencedByCount:4});
  expect(map.files[0].rank).toBeGreaterThan(byPath('leaf.jsx').rank);
  const symbols = (file:string)=>byPath(file).symbols;
  expect(symbols('src/core.ts').map(s=>s.name)).toEqual(['Port','send','Id','Phase','Client','send','load','size','arrow']);
  expect(symbols('src/core.ts')[5]).toMatchObject({kind:'method',containerName:'Client',line:7,
    signature:'public async send( value: string ): Promise<void>'});
  expect(symbols('src/core.ts')[6]).toMatchObject({kind:'function',signature:'export async function load<T>( id: Id ): Promise<T>'});
  expect(symbols('src/core.ts')[8].signature).toBe('export const arrow = (s: string) =>');
  expect(symbols('ui.tsx')[0]).toMatchObject({kind:'const',name:'View',signature:'export const View = () =>'});
  expect(symbols('leaf.jsx')[0].name).toBe('Leaf');
  expect(symbols('index.mjs')[0].name).toBe('boot');
  for (const file of ['pkg/worker.py','engine/service.go','src/model.rs']) {
    expect(byPath(file).referencedByCount,file).toBe(1);
    expect(byPath(file).rank).toBeGreaterThan(byPath('leaf.jsx').rank);
  }
  expect(symbols('pkg/worker.py')).toMatchObject([{kind:'class',name:'Worker'},
    {kind:'def',name:'run',line:6,containerName:'Worker',signature:'async def run( self, x: int ) -> int'}, {name:'other'}]);
  expect(symbols('engine/service.go')).toMatchObject([{name:'Service',kind:'struct'},{name:'Reader',kind:'interface'},
    {kind:'func',name:'Get',containerName:'Service'}]);
  expect(symbols('src/model.rs')).toMatchObject([{kind:'struct',name:'Model'},{kind:'enum',name:'Status'},
    {kind:'trait',name:'Read'},{kind:'fn',name:'read',containerName:'Read'},{kind:'impl',name:'Model'},
    {kind:'fn',name:'read',containerName:'Model'},{kind:'fn',name:'load'}]);
});

it('reports truncation and still resolves imports after the symbol limit',async()=>{
  await fixture({'many.ts':Array.from({length:41},(_,i)=>'export const x'+i+' = 0;').join('\n')+"\nimport './dir';",
    'dir/index.ts':'export type T = string;','large.js':' '.repeat(512001),'target/build.rs':'fn ignored() {}'});
  const full = await repoMap(root);
  expect(full.files).toHaveLength(3);
  expect(full.files.find(f => f.relPath === 'many.ts')?.symbols).toHaveLength(41);
  expect(full.truncated).toBe(false);
  const result = await repoMap(root, { maxFiles: 2, maxSymbolsPerFile: 40 });
  expect(JSON.parse(result.artifactOutput!)).toEqual(full.files);
  expect(result.truncated).toBe(true);
  expect(result.files).toHaveLength(2);
  expect(result.files[0]).toMatchObject({relPath:'dir/index.ts',referencedByCount:1});
  const limited = await repoMap(root, { path: 'many.ts', maxSymbolsPerFile: 40 });
  expect(limited.files[0].symbols).toHaveLength(40);
});

it('discovers native commands and prefers Pyright across PATH before falling back to pylsp',async()=>{
  const bin = (dir:string,name:string)=>join(root,dir,name+(process.platform==='win32'?'.exe':''));
  await mkdir(join(root,'bin'));
  for (const name of ['rust-analyzer','pylsp','gopls','typescript-language-server']) {
    await writeFile(bin('bin',name),'',{mode:0o755});
  }
  const search = [join(root,'bin'),root].join(delimiter);
  expect(await detect('rust',search)).toEqual({command:bin('bin','rust-analyzer'),args:[]});
  expect(await detect('go',search)).toEqual({command:bin('bin','gopls'),args:[]});
  expect(await detect('javascriptreact',search)).toEqual({command:bin('bin','typescript-language-server'),args:['--stdio']});
  expect(await detect('python',search)).toEqual({command:bin('bin','pylsp'),args:[]});
  await writeFile(bin('','pyright-langserver'),'',{mode:0o755});
  expect(await detect('python',search)).toEqual({command:bin('','pyright-langserver'),args:['--stdio']});
});

it('reports absent and vanished binaries without uncaught child process errors',async()=>{
  await fixture({'demo.rs':'pub fn demo() {}'});
  const missing = new LanguageService(lang=>detect(lang,''));
  const expected = {available:false,reason:expect.stringContaining('rust-analyzer')};
  expect(await missing.hover(root,'demo.rs',1,1)).toMatchObject(expected);
  expect(await missing.workspaceSymbols(root,'demo')).toMatchObject({...expected,symbols:[]});
  expect(await missing.inspect(root)).toMatchObject({...expected,diagnostics:[]});
  const vanished = new LanguageService(async()=>({command:join(root,'vanished'),args:[]}));
  expect(await vanished.definition(root,'demo.rs',1,1)).toMatchObject({available:false,reason:expect.stringContaining('ENOENT')});
});

// The fixture parses byte lengths (including multibyte text), handles coalesced
// frames and splits replies across writes. Fail the RPC on unexpected requests.
const server = String.raw`
const { pathToFileURL } = require('node:url');
const { resolve } = require('node:path');
const assert = require('node:assert/strict');
const uri = pathToFileURL(resolve('示例.rs')).href;
const range = {start:{line:1,character:3},end:{line:1,character:7}};
const location = {uri,range};
const outside = {uri:pathToFileURL(resolve('../outside.rs')).href,range};
let opened = false, initialized = false, buffer = Buffer.alloc(0);
let writes = Promise.resolve();
function send(message) {
  const data = Buffer.from(JSON.stringify({jsonrpc:'2.0',...message}));
  writes = writes.then(()=>new Promise(done=>{
    process.stdout.write('Content-Length: '+data.length+'\r\n\r\n');
    setTimeout(()=>process.stdout.write(data,done),3);
  }));
}
function handle({id,method,params}) {
  if (method === 'initialize') {
    assert.equal(params.rootUri,pathToFileURL(process.cwd()).href);
    return send({id,result:{capabilities:{hoverProvider:true,workspaceSymbolProvider:true}}});
  }
  if (method === 'initialized') { initialized = true; return; }
  if (method === 'shutdown') return send({id,result:null});
  if (method === 'exit') return process.exit(0);
  assert(initialized);
  if (method === 'workspace/symbol') {
    assert.equal(params.query,'demo');
    return send({id,result:[{name:'external',kind:12,location:outside},
      {name:'demo',kind:12,containerName:'Module',location},{name:'demo2',kind:12,location}]});
  }
  assert.equal(params.textDocument.uri,uri);
  if (method === 'textDocument/didOpen') {
    assert.equal(params.textDocument.languageId,'rust');
    assert.match(params.textDocument.text,/示例/);
    opened = true;
    return send({method:'textDocument/publishDiagnostics',params:{uri,
      diagnostics:[{severity:2,code:10,message:'示例 warning',range}]}});
  }
  assert(opened);
  assert.equal(params.position.line,1);
  if (method === 'textDocument/hover') {
    const contents = [null,[{language:'rust',value:'fn demo()'},' 示例 docs '],
      {kind:'markdown',value:' **demo** '},{kind:'plaintext',value:'demo'}][params.position.character-2];
    return send({id,result:contents ? {contents} : null});
  }
  assert.equal(params.position.character,3);
  if (method === 'textDocument/definition') return send({id,result:[{targetUri:uri,targetSelectionRange:range}]});
  assert.equal(method,'textDocument/references');
  assert(params.context.includeDeclaration);
  send({id,result:[outside,location]});
}
process.stdin.on('data',chunk=>{
  buffer = Buffer.concat([buffer,chunk]);
  while (buffer.includes('\r\n\r\n')) {
    const offset = buffer.indexOf('\r\n\r\n')+4;
    const end = offset+Number(/Content-Length: (\d+)/.exec(buffer.toString('ascii',0,offset))[1]);
    if (buffer.length < end) return;
    const message = JSON.parse(buffer.toString('utf8',offset,end));
    buffer = buffer.subarray(end);
    try { handle(message); } catch (error) { send({id:message.id,error:{code:-32602,message:error.message}}); }
  }
});`;

it('queries a live framed stdio language server and reports partial workspace coverage',async()=>{
  await fixture({'示例.rs':'// 示例\nfn demo() {}','missing.py':'pass'});
  let discoveries = 0;
  const lsp = new LanguageService(async lang=>{
    if (lang !== 'rust') return;
    discoveries++;
    return {command:process.execPath,args:['-e',server]};
  });
  const rel = '示例.rs';
  const point = {relPath:rel,line:2,column:4};
  try {
    expect(await lsp.hover(root,rel,2,4)).toEqual({available:true,text:'```rust\nfn demo()\n```\n\n示例 docs'});
    expect(await lsp.hover(root,rel,2,5)).toEqual({available:true,text:'**demo**'});
    expect(await lsp.hover(root,rel,2,6)).toEqual({available:true,text:'demo'});
    expect(await lsp.hover(root,rel,2,3)).toEqual({available:true,text:''});
    expect(await lsp.workspaceSymbols(root,'demo',1)).toMatchObject({available:true,truncated:true,
      symbols:[{...point,name:'demo',kind:12,containerName:'Module'}],
      unavailable:[{language:'python',reason:expect.stringContaining('pylsp')}]});
    for (const result of [await lsp.definition(root,rel,2,4),await lsp.references(root,rel,2,4)]) {
      expect(result).toMatchObject({available:true,locations:[{...point,endLine:2,endColumn:8}]});
    }
    expect(await lsp.diagnostics(root,[rel])).toMatchObject([{...point,message:'示例 warning',severity:'warning',code:'10'}]);
    expect(discoveries).toBe(1);
  } finally { await lsp.dispose(); }
});

it('spills a complete scoped CommonJS map with long signatures and explicit preview limits', async () => {
  await fixture({
    'lib/source.cts':'export function first(param: "' + 'x'.repeat(250) + '") {}\nexport const second = 2;',
    'lib/main.cjs':'const source = require("./source.cjs");',
    'outside.ts':'export const other = 1;',
  });
  const kernel = new Microkernel('map');
  await kernel.mountPlugin(createLspPlugin());
  const lease = kernel.acquireLease();
  try {
    const result = await lease.invoke('repo_map',{path:'lib',maxFiles:1,maxSymbolsPerFile:1},{
      workspaceDir:root,taskId:'t',toolCallId:'c',runtimeId:'map',nodeId:'n',
    });
    expect(result.output).toMatchObject({truncated:true,totalFiles:2,files:[{relPath:'lib/source.cts'}]});
    const full = JSON.parse(result.artifactOutput!);
    expect(full.map((row:{relPath:string})=>row.relPath)).toEqual(['lib/source.cts','lib/main.cjs']);
    expect(full[0].symbols[0].signature).toContain('x'.repeat(250));
    expect(full[0].symbols[1].name).toBe('second');
  } finally {
    await lease.release();
    await kernel.shutdown();
  }
});
