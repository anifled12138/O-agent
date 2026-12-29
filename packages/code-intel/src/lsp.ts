import { promises as fs } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { LspDiagnosticItem } from '@harness/protocol';
import { filePath, readText, relativeFile } from './paths.js';
import { detect, missingServer, Rpc, type Json, type Command } from './rpc.js';
import { family, language, sourceFiles } from './sources.js';

export { repoMap } from './repo-map.js';

type Query = 'diagnostics' | 'definition' | 'references';
type Location = {relPath:string; line:number; column:number; endLine:number; endColumn:number};
type Result = {available:boolean; diagnostics:LspDiagnosticItem[]; locations:Location[]; reason?:string};
type WorkspaceSymbol = {
  name:string; kind:number; containerName?:string; relPath:string; line:number; column:number;
};
type Session = {rpc:Rpc; dir:string; capabilities:Json};
type Reply<T> = {available:true; data:T} | {available:false; reason:string};

function position(relPath:string, range:Json): Location {
  return {relPath,line:range.start.line+1,column:range.start.character+1,
    endLine:range.end.line+1,endColumn:range.end.character+1};
}

async function localPath(dir:string, uri:unknown) {
  if (typeof uri !== 'string' || !uri.startsWith('file:')) return;
  const rel = path.relative(dir,fileURLToPath(uri)).replaceAll('\\','/');
  if (!rel || path.isAbsolute(rel) || rel === '..' || rel.startsWith('../')) return;
  await filePath(dir,rel);
  return rel;
}

// Both MarkupContent and the older MarkedString / MarkedString[] are in use.
function hoverText(contents:unknown):string {
  if (Array.isArray(contents)) return contents.map(hoverText).filter(Boolean).join('\n\n');
  if (typeof contents === 'string') return contents.trim();
  if (!contents || typeof contents !== 'object' || !('value' in contents) || typeof contents.value !== 'string') return '';
  const value = contents.value.trim();
  if (value && 'language' in contents && typeof contents.language === 'string') {
    return '```' + contents.language + '\n' + value + '\n```';
  }
  return value;
}

async function openDocument({rpc,dir}:Session, relPath:string) {
  const uri = pathToFileURL(path.join(dir,relPath)).href;
  const text = await readText(dir,relPath);
  rpc.notify('textDocument/didOpen',{textDocument:{uri,languageId:language(relPath),version:1,text}});
  return uri;
}

async function symbolsFor(session:Session, rel:string, query:string, limit:number) {
  // tsserver needs an open file to load the project before a workspace search.
  if (family(language(rel)) === 'typescript') await openDocument(session,rel);
  const {rpc,dir} = session;
  const items:Json[] = await rpc.request('workspace/symbol',{query}) ?? [];
  const symbols:WorkspaceSymbol[] = [];
  for (const item of items) {
    const start = item.location?.range?.start;
    if (!start) continue; // No resolve support advertised. Never invent a position.
    const relPath = await localPath(dir,item.location.uri);
    if (!relPath) continue;
    if (symbols.length === limit) return {symbols,truncated:true};
    symbols.push({name:item.name,kind:item.kind,containerName:item.containerName,
      relPath,line:start.line+1,column:start.character+1});
  }
  return {symbols,truncated:false};
}

export class LanguageService {
  private lifetime = new AbortController();
  private running = 0;
  constructor(private readonly discover:(language:string)=>Promise<Command|undefined> = detect) {}
  dispose() { this.lifetime.abort(); }

  private async withServer<T>(root:string, id:string, signal:AbortSignal|undefined,
    run:(session:Session)=>Promise<T>):Promise<Reply<T>> {
    if (!id) return {available:false,reason:'暂不支持该语言'};
    if (this.running >= 4) return {available:false,reason:'语言服务繁忙'};
    this.running++;
    let rpc:Rpc | undefined;
    try {
      signal?.throwIfAborted();
      const server = await this.discover(id);
      if (!server) return {available:false,reason:missingServer(id)};
      const dir = await fs.realpath(root);
      const rootUri = pathToFileURL(dir).href;
      const stop = AbortSignal.any([this.lifetime.signal,...(signal?[signal]:[])]);
      rpc = new Rpc(dir,server,stop);
      const init = await rpc.request('initialize',{processId:process.pid,rootUri,
        workspaceFolders:[{uri:rootUri,name:path.basename(dir)}],
        capabilities:{workspace:{symbol:{}},textDocument:{diagnostic:{},publishDiagnostics:{},
          definition:{linkSupport:true},references:{},hover:{contentFormat:['markdown','plaintext']}}}});
      rpc.notify('initialized',{});
      return {available:true,data:await run({rpc,dir,capabilities:init.capabilities ?? {}})};
    } catch (error) {
      if (signal?.aborted) throw signal.reason;
      return {available:false,reason:error instanceof Error ? error.message : String(error)};
    } finally {
      await rpc?.close().catch(e=>console.warn('LSP shutdown failed',e));
      this.running--;
    }
  }

  private async document(root:string, rel:string, kind:Query|'hover', line:number, column:number, signal?:AbortSignal) {
    const relPath = relativeFile(rel);
    await filePath(root,relPath);
    if (![line,column].every(v=>Number.isSafeInteger(v)&&v>0)) throw Error('行列从 1 开始');
    return this.withServer(root,language(relPath),signal,async session=>{
      const {rpc,dir,capabilities} = session;
      const uri = await openDocument(session,relPath);
      const diagnostics:LspDiagnosticItem[] = [];
      const locations:Location[] = [];
      let text = '';
      if (kind === 'diagnostics') {
        const data:Json[] = capabilities.diagnosticProvider
          ? (await rpc.request('textDocument/diagnostic',{textDocument:{uri}})).items
          : await rpc.published(uri,other=>other.startsWith('file:')&&!path.relative(fileURLToPath(uri),fileURLToPath(other)));
        for (const item of data.slice(0,200)) {
          diagnostics.push({...position(relPath,item.range),message:String(item.message),source:item.source,
            code:item.code==null?undefined:String(item.code),
            severity:([undefined,'error','warning','info','hint'] as const)[item.severity as number] ?? 'error'});
        }
      } else {
        const data = await rpc.request('textDocument/'+kind,{textDocument:{uri},
          position:{line:line-1,character:column-1},...(kind==='references'?{context:{includeDeclaration:true}}:{})});
        if (kind === 'hover') text = hoverText(data?.contents);
        else for (const item of (Array.isArray(data)?data:data?[data]:[]).slice(0,200)) {
          const name = await localPath(dir,item.targetUri ?? item.uri);
          if (name) locations.push(position(name,item.targetSelectionRange ?? item.range));
        }
      }
      return {diagnostics,locations,text};
    });
  }

  async query(root:string, rel:string, kind:Query, line=1, column=1, signal?:AbortSignal):Promise<Result> {
    const reply = await this.document(root,rel,kind,line,column,signal);
    if (!reply.available) return {...reply,diagnostics:[],locations:[]};
    return {available:true,diagnostics:reply.data.diagnostics,locations:reply.data.locations};
  }

  definition(root:string, rel:string, line:number, column:number, signal?:AbortSignal) {
    return this.query(root,rel,'definition',line,column,signal);
  }

  references(root:string, rel:string, line:number, column:number, signal?:AbortSignal) {
    return this.query(root,rel,'references',line,column,signal);
  }

  async hover(root:string, rel:string, line:number, column:number, signal?:AbortSignal) {
    const reply = await this.document(root,rel,'hover',line,column,signal);
    return reply.available ? {available:true,text:reply.data.text} : {...reply,text:''};
  }

  async workspaceSymbols(root:string, query:string, limit=50, signal?:AbortSignal) {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 200) throw Error('limit 必须在 1 到 200 之间');
    const scan = await sourceFiles(root,200);
    const projects = new Map<string,string>();
    for (const file of scan.files) {
      const key = family(language(file));
      if (!projects.has(key)) projects.set(key,file);
    }
    const replies = await Promise.all([...projects.values()].map(async rel=>{
      const id = language(rel);
      const result = await this.withServer(root,id,signal,session=>symbolsFor(session,rel,query,limit));
      return {language:id,...result};
    }));
    const unavailable = replies.flatMap(r=>r.available ? [] : [{language:r.language,reason:r.reason}]);
    const unique = new Map<string,WorkspaceSymbol>();
    for (const reply of replies) {
      if (!reply.available) continue;
      for (const s of reply.data.symbols) {
        unique.set(JSON.stringify([s.relPath,s.line,s.column,s.name,s.kind]),s);
      }
    }
    const symbols = [...unique.values()];
    const available = replies.some(r=>r.available);
    const truncated = scan.truncated || symbols.length > limit || replies.some(r=>r.available && r.data.truncated);
    return {available,symbols:symbols.slice(0,limit),truncated,unavailable,
      ...(!available && {reason:unavailable.map(r=>r.reason).join(', ') || '未找到源文件'})};
  }

  async inspect(root:string, paths?:string[], signal?:AbortSignal) {
    const scan = paths ? {files:paths,truncated:paths.length>4} : await sourceFiles(root,4);
    const {files,truncated} = scan;
    if (!Array.isArray(files) || !files.length) return {available:false,diagnostics:[],reason:'未找到源文件'};
    const results = await Promise.all(files.slice(0,4).map(rel=>this.query(root,rel,'diagnostics',1,1,signal)));
    const unavailable = results.flatMap((r,i)=>r.available?[]:[{relPath:files[i],reason:r.reason}]);
    const available = results.some(r=>r.available);
    return {available,diagnostics:results.flatMap(r=>r.diagnostics),truncated,unavailable,
      ...(!available && {reason:unavailable.map(r=>r.reason).join(', ')})};
  }

  async diagnostics(root:string,paths?:string[]) { return (await this.inspect(root,paths)).diagnostics; }
}
