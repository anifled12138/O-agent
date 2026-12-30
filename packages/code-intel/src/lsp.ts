import { coreTimeoutMs, safeResolveReal, scheduleDeadline } from '@harness/kernel';
import { createHash } from 'node:crypto';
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
type Result = {available:boolean; status?: 'unavailable'|'error'; diagnostics:LspDiagnosticItem[]; locations:Location[]; reason?:string};
type WorkspaceSymbol = {
  name:string; kind:number; containerName?:string; relPath:string; line:number; column:number;
};
type Session = { rpc:Rpc; dir:string; capabilities:Json;
  documents: Map<string, { digest:string; version:number; report?:Json }>;
};
type Slot = { tail:Promise<void>; users:number; session?:Session; cancelIdle?:()=>void };
type Reply<T> = {available:true; data:T} | {available:false; status:'unavailable'|'error'; reason:string};

function position(relPath:string, range:Json): Location {
  return {relPath,line:range.start.line+1,column:range.start.character+1,
    endLine:range.end.line+1,endColumn:range.end.character+1};
}

async function localPath(dir:string, uri:unknown) {
  if (typeof uri !== 'string' || !uri.startsWith('file:')) return;
  try {
    const file = await safeResolveReal(dir, fileURLToPath(uri));
    const rel = path.relative(dir, file).split(path.sep).join('/');
    return relativeFile(rel);
  } catch {
    // Servers can include dependency links, non-local URIs or vanished targets.
    return undefined;
  }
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

async function openDocument({rpc,dir,documents}:Session, relPath:string) {
  const uri = pathToFileURL(path.join(dir,relPath)).href;
  const text = await readText(dir,relPath);
  const digest = createHash('sha256').update(text).digest('hex');
  const prior = documents.get(uri);
  if (prior?.digest === digest) return uri;
  const version = (prior?.version ?? 0) + 1;
  // Track the URI before writing didOpen. A server may publish immediately,
  // including when the initial request was a hover rather than diagnostics.
  rpc.track(uri,version);
  documents.set(uri,{digest,version,report:prior?.report});
  if (prior) rpc.notify('textDocument/didChange',{textDocument:{uri,version},contentChanges:[{text}]});
  else rpc.notify('textDocument/didOpen',{textDocument:{uri,languageId:language(relPath),version,text}});
  return uri;
}

async function symbolsFor(session:Session, rel:string|undefined, query:string) {
  if (rel && family(language(rel)) === 'typescript') await openDocument(session,rel);
  const {rpc,dir} = session;
  const items:Json[] = await rpc.request('workspace/symbol',{query}) ?? [];
  const symbols:WorkspaceSymbol[] = [];
  for (const item of items) {
    const start = item.location?.range?.start;
    if (!start) continue; // No resolve support advertised. Never invent a position.
    const relPath = await localPath(dir,item.location.uri);
    if (!relPath) continue;
    symbols.push({name:item.name,kind:item.kind,containerName:item.containerName,
      relPath,line:start.line+1,column:start.character+1});
  }
  return {symbols,truncated:false};
}

export class LanguageService {
  private readonly lifetime = new AbortController();
  private readonly slots = new Map<string, Slot>();

  constructor(
    private readonly discover: (language:string, search:string)=>Promise<Command|undefined> = detect,
    // Reclaim idle processes after one built-in tool window. Active requests
    // are controlled by the caller's AbortSignal, never this eviction timer.
    private readonly idleMs = coreTimeoutMs,
  ) {}

  async dispose() {
    this.lifetime.abort();
    const slots = [...this.slots.values()];
    this.slots.clear();
    await Promise.all(slots.map(async slot => {
      slot.cancelIdle?.();
      await slot.tail;
      await slot.session?.rpc.close();
    }));
  }

  private async withServer<T>(root:string, id:string, signal:AbortSignal|undefined,
    run:(session:Session)=>Promise<T>):Promise<Reply<T>> {
    if (!id) return {available:false,status:'unavailable',reason:'暂不支持该语言'};
    const dir = await fs.realpath(root);
    const key = JSON.stringify([process.platform === 'win32' ? dir.toLowerCase() : dir, family(id)]);
    const slot:Slot = this.slots.get(key) ?? {tail:Promise.resolve(),users:0};
    this.slots.set(key,slot);
    slot.cancelIdle?.();
    slot.users++;
    const prior = slot.tail;
    let release!:()=>void;
    slot.tail = new Promise<void>(resolve => { release = resolve; });
    await prior;
    const abort = () => slot.session?.rpc.stop(Error('语言服务已取消'));
    try {
      this.lifetime.signal.throwIfAborted();
      signal?.throwIfAborted();
      signal?.addEventListener('abort',abort,{once:true});
      if (!slot.session || slot.session.rpc.stopped) {
        const search = [path.join(dir,'node_modules','.bin'),process.env.PATH].join(path.delimiter);
        const server = await this.discover(id,search);
        if (!server) return {available:false,status:'unavailable',reason:missingServer(id)};
        signal?.throwIfAborted();
        const rpc = new Rpc(dir,server,this.lifetime.signal);
        slot.session = {rpc,dir,capabilities:{},documents:new Map()};
        const rootUri = pathToFileURL(dir).href;
        const init = await rpc.request('initialize',{processId:process.pid,rootUri,
          workspaceFolders:[{uri:rootUri,name:path.basename(dir)}],
          capabilities:{workspace:{symbol:{}},textDocument:{diagnostic:{},publishDiagnostics:{versionSupport:true},
            definition:{linkSupport:true},references:{},hover:{contentFormat:['markdown','plaintext']}}}});
        rpc.notify('initialized',{});
        slot.session.capabilities = init.capabilities ?? {};
      }
      const data = await run(slot.session);
      signal?.throwIfAborted();
      return {available:true,data};
    } catch (error) {
      await slot.session?.rpc.close();
      slot.session = undefined;
      signal?.throwIfAborted();
      return {available:false,status:'error',reason:error instanceof Error ? error.message : String(error)};
    } finally {
      signal?.removeEventListener('abort',abort);
      release();
      if (--slot.users === 0 && !this.lifetime.signal.aborted) {
        if (!slot.session) this.slots.delete(key);
        else slot.cancelIdle = scheduleDeadline(this.idleMs, () => {
          this.slots.delete(key);
          void slot.session?.rpc.close().catch(error => console.error('LSP idle eviction failed',error));
        },true);
      }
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
        let data:Json[];
        if (capabilities.diagnosticProvider) {
          const doc = session.documents.get(uri)!;
          const report = await rpc.request('textDocument/diagnostic',{
            textDocument:{uri},previousResultId:doc.report?.resultId,
          });
          if (report?.kind === 'unchanged') {
            doc.report = {resultId:report.resultId,items:doc.report?.items ?? []};
          } else doc.report = report;
          data = doc.report?.items ?? [];
        } else data = await rpc.published(uri);
        for (const item of data) {
          diagnostics.push({...position(relPath,item.range),message:String(item.message),source:item.source,
            code:item.code==null?undefined:String(item.code),
            severity:([undefined,'error','warning','info','hint'] as const)[item.severity as number] ?? 'error'});
        }
      } else {
        const data = await rpc.request('textDocument/'+kind,{textDocument:{uri},
          position:{line:line-1,character:column-1},...(kind==='references'?{context:{includeDeclaration:true}}:{})});
        if (kind === 'hover') text = hoverText(data?.contents);
        else for (const item of (Array.isArray(data)?data:data?[data]:[])) {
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

  async workspaceSymbols(root:string, query:string, limit?:number, signal?:AbortSignal) {
    if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 1)) throw Error('limit 必须为正整数');
    const { projects } = await sourceFiles(root,'.',signal);
    const replies = await Promise.all([...projects].map(async ([id,rel])=>{
      const result = await this.withServer(root,id,signal,session=>symbolsFor(session,rel,query));
      return {language:id,...result};
    }));
    const unavailable = replies.flatMap(r=>r.available ? [] : [{language:r.language,reason:r.reason,status:r.status}]);
    const unique = new Map<string,WorkspaceSymbol>();
    for (const reply of replies) {
      if (!reply.available) continue;
      for (const s of reply.data.symbols) {
        unique.set(JSON.stringify([s.relPath,s.line,s.column,s.name,s.kind]),s);
      }
    }
    const symbols = [...unique.values()];
    const available = replies.some(r=>r.available);
    const truncated = limit !== undefined && symbols.length > limit;
    return {available,symbols:symbols.slice(0,limit),truncated,unavailable,
      artifactOutput: truncated ? JSON.stringify(symbols,null,2) : undefined,
      ...(!available && {status:unavailable.some(r=>r.status === 'error') ? 'error' : 'unavailable',reason:unavailable.map(r=>r.reason).join(', ') || '未找到源文件'})};
  }

  async inspect(root:string, paths?:string[], signal?:AbortSignal) {
    const files = paths ?? (await sourceFiles(root,'.',signal)).files;
    if (!Array.isArray(files) || !files.length) return {available:false,status:'unavailable',diagnostics:[],reason:'未找到源文件'};
    const results:Result[] = [];
    for (const rel of files) {
      signal?.throwIfAborted();
      results.push(await this.query(root,rel,'diagnostics',1,1,signal));
    }
    const unavailable = results.flatMap((r,i)=>r.available?[]:[{relPath:files[i],reason:r.reason,status:r.status}]);
    const available = results.some(r=>r.available);
    return {available,diagnostics:results.flatMap(r=>r.diagnostics),truncated:false,unavailable,
      ...(!available && {status:unavailable.some(r=>r.status === 'error') ? 'error' : 'unavailable',reason:unavailable.map(r=>r.reason).join(', ')})};
  }

  async diagnostics(root:string,paths?:string[]) { return (await this.inspect(root,paths)).diagnostics; }
}
