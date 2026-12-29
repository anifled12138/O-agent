import { promises as fs } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { IGNORED_DIRS } from '@harness/kernel';
import type { LspDiagnosticItem } from '@harness/protocol';
import { filePath, readText, relativeFile } from './paths.js';
import { detect, Rpc, type Json, type Command } from './rpc.js';

const languages: Record<string,string> = {
  '.ts':'typescript','.tsx':'typescriptreact','.js':'javascript','.jsx':'javascriptreact',
  '.mjs':'javascript','.mts':'typescript','.py':'python','.go':'go',
};
const language = (p:string)=>languages[path.extname(p).toLowerCase()];
type Query = 'diagnostics'|'definition'|'references';
type Location = {relPath:string;line:number;column:number;endLine:number;endColumn:number};
type Result = {available:boolean;diagnostics:LspDiagnosticItem[];locations:Location[];reason?:string};
function position(relPath:string,range:Json): Location {
  return {relPath,line:range.start.line+1,column:range.start.character+1,
    endLine:range.end.line+1,endColumn:range.end.character+1};
}

async function sourceFiles(root:string,limit:number) {
  const queue = [''];
  const files:string[] = [];
  for (let i=0; i<queue.length && i<500 && files.length<limit; i++) {
    for (const entry of await fs.readdir(path.join(root,queue[i]),{withFileTypes:true})) {
      if (entry.name.startsWith('.') || IGNORED_DIRS.has(entry.name) || entry.isSymbolicLink()) continue;
      const rel = path.posix.join(queue[i],entry.name);
      if (entry.isDirectory() && !['vendor','venv','target'].includes(entry.name)) queue.push(rel);
      if (entry.isFile() && language(rel)) files.push(rel);
      if (files.length >= limit) break;
    }
  }
  return files;
}

export async function repoMap(root:string, read?:(rel:string)=>void) {
  const paths = await sourceFiles(root,201);
  const files = [];
  for (const relPath of paths.slice(0,200)) {
    const full = await filePath(root,relPath);
    if ((await fs.stat(full)).size > 512_000) continue;
    read?.(relPath);
    const lines = (await readText(root,relPath)).split('\n');
    const symbols = [];
    for (let i=0; i<lines.length && symbols.length<40; i++) {
      const m = /^\s*(?:(?:export|default|abstract|async|declare)\s+)*(class|interface|enum|type|function|const|def|func|var)\s+(?:\([^)]*\)\s*)?([\p{L}_$][\p{L}\d_$]*)/u.exec(lines[i]);
      if (m) symbols.push({kind:m[1],name:m[2],line:i+1});
    }
    files.push({relPath,symbols});
  }
  return {files,truncated:paths.length>200};
}

export class LanguageService {
  private lifetime = new AbortController();
  private running = 0;
  constructor(private readonly discover:(language:string)=>Promise<Command|undefined> = detect) {}
  dispose() { this.lifetime.abort(); }

  async query(root:string, rel:string, kind:Query, line=1, column=1, signal?:AbortSignal):Promise<Result> {
    const unavailable = (reason:string):Result=>({available:false,reason,diagnostics:[],locations:[]});
    const relPath = relativeFile(rel);
    const full = await filePath(root,relPath);
    const id = language(relPath);
    if (!id) return unavailable('暂不支持该语言');
    const server = await this.discover(id);
    if (!server) return unavailable('未检测到 '+id+' 语言服务');
    if (![line,column].every(v=>Number.isSafeInteger(v)&&v>0)) throw Error('行列从 1 开始');
    const text = await readText(root,relPath);
    const dir = await fs.realpath(root);
    const uri = pathToFileURL(full).href;
    const rootUri = pathToFileURL(dir).href;
    const stop = AbortSignal.any([this.lifetime.signal,...(signal?[signal]:[])]);
    let rpc:Rpc | undefined;
    if (this.running >= 4) return unavailable('语言服务繁忙');
    this.running++;
    try {
      rpc = new Rpc(dir,server,stop);
      const init = await rpc.request('initialize',{processId:process.pid,rootUri,
        workspaceFolders:[{uri:rootUri,name:path.basename(dir)}],
        capabilities:{textDocument:{diagnostic:{},publishDiagnostics:{},definition:{linkSupport:true}}}});
      rpc.notify('initialized',{});
      const pull = init.capabilities?.diagnosticProvider;
      const pushed = kind==='diagnostics' && !pull
        ? rpc.published(uri,other=>other.startsWith('file:')&&!path.relative(full,fileURLToPath(other))) : undefined;
      rpc.notify('textDocument/didOpen',{textDocument:{uri,languageId:id,version:1,text}});
      const result:Result = {available:true,diagnostics:[],locations:[]};
      if (kind==='diagnostics') {
        const data:Json[] = pushed ? await pushed :
          (await rpc.request('textDocument/diagnostic',{textDocument:{uri}})).items;
        result.diagnostics = data.slice(0,200).map(item=>({
          ...position(relPath,item.range),message:String(item.message),source:item.source,
          code:item.code==null?undefined:String(item.code),
          severity:([undefined,'error','warning','info','hint'] as const)[item.severity as number] ?? 'error',
        }));
      } else {
        const data = await rpc.request('textDocument/'+kind,{textDocument:{uri},
          position:{line:line-1,character:column-1},...(kind==='references'?{context:{includeDeclaration:true}}:{})});
        for (const item of (Array.isArray(data)?data:data?[data]:[]).slice(0,200)) {
          const target = item.targetUri ?? item.uri;
          if (!target?.startsWith('file:')) continue;
          const name = path.relative(dir,fileURLToPath(target)).replaceAll('\\','/');
          if (path.isAbsolute(name) || name.startsWith('../')) continue;
          await filePath(dir,name);
          result.locations.push(position(name,item.targetSelectionRange ?? item.range));
        }
      }
      return result;
    } catch (error) {
      if (signal?.aborted) throw signal.reason;
      return unavailable(error instanceof Error ? error.message : '语言服务不可用');
    } finally {
      this.running--;
      await rpc?.close().catch(e=>console.warn('LSP shutdown failed',e));
    }
  }

  async inspect(root:string, paths?:string[], signal?:AbortSignal) {
    const files = paths ?? await sourceFiles(root,5);
    if (!Array.isArray(files) || !files.length) return {available:false,diagnostics:[],reason:'未找到源文件'};
    const results = await Promise.all(files.slice(0,4).map(rel=>this.query(root,rel,'diagnostics',1,1,signal)));
    return {available:results.some(r=>r.available),diagnostics:results.flatMap(r=>r.diagnostics),
      truncated:files.length>4,unavailable:results.flatMap((r,i)=>r.available?[]:[{relPath:files[i],reason:r.reason}])};
  }

  async diagnostics(root:string,paths?:string[]) { return (await this.inspect(root,paths)).diagnostics; }
}
