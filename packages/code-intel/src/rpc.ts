import { buildSanitizedEnv, killProcessTree } from '@harness/kernel';
import { constants as bufferLimits } from 'node:buffer';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { constants, promises as fs } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

export type Command = { command:string; args:string[] };
export type Json = Record<string, any>;

type Binary = { name:string; entry?:string };
function binaries(language:string): Binary[] {
  switch (language) {
    case 'rust': return [{name:'rust-analyzer'}];
    case 'go': return [{name:'gopls'}];
    case 'python': return [{name:'pyright-langserver',entry:'pyright/langserver.index.js'}, {name:'pylsp'}];
    case 'typescript': case 'typescriptreact': case 'javascript': case 'javascriptreact':
      return [{name:'typescript-language-server',entry:'typescript-language-server/lib/cli.mjs'}];
    default: return [];
  }
}

export function missingServer(language:string) {
  return '未检测到 ' + language + ' 语言服务，请检查 PATH (' + binaries(language).map(b=>b.name).join(' / ') + ')';
}

export async function detect(language:string, search = process.env.PATH ?? ''): Promise<Command | undefined> {
  for (const binary of binaries(language)) {
    const command = await findBinary(binary,search);
    if (command) return command;
  }
}

async function findBinary({name,entry}:Binary, search:string): Promise<Command | undefined> {
  const args = entry ? ['--stdio'] : [];
  for (const dir of search.split(path.delimiter)) {
    if (!path.isAbsolute(dir)) continue;
    const executable = path.join(dir,name + (process.platform==='win32'?'.exe':''));
    if (await fs.access(executable,constants.X_OK).then(()=>fs.stat(executable)).then(s=>s.isFile(),()=>false))
      return {command:executable,args};
    // Use the npm entry directly on Windows, avoiding cmd.exe and shell quoting.
    if (process.platform==='win32' && entry) {
      const script = path.resolve(dir,path.basename(dir)==='.bin'?'..':'node_modules',entry);
      if (await fs.stat(script).then(s=>s.isFile(),()=>false)) return {command:process.execPath,args:[script,...args]};
    }
  }
}

export class Rpc {
  private child: ChildProcessWithoutNullStreams;
  private id = 0;
  private buf = Buffer.alloc(0);
  private pending = new Map<number,{resolve:(v:any)=>void;reject:(err:Error)=>void}>();
  private failure?: Error;
  private termination?: Promise<void>;
  private readonly closed: Promise<void>;
  get stopped() { return !!this.failure; }
  private readonly waiting = new Map<string, {resolve:(items:Json[])=>void; reject:(err:Error)=>void}>();
  private readonly diagnostics = new Map<string, Json[]>();
  private abort = () => this.stop(Error('语言服务已取消'));
  private key(uri:string) {
    const value = uri.startsWith('file:') ? fileURLToPath(uri) : uri;
    return process.platform === 'win32' ? value.toLowerCase() : value;
  }

  constructor(root:string, spec:Command, private signal?:AbortSignal) {
    signal?.throwIfAborted();
    this.child = spawn(spec.command,spec.args,{cwd:root,windowsHide:true,stdio:'pipe', env:buildSanitizedEnv(), detached:process.platform !== 'win32'});
    this.closed = new Promise(resolve => this.child.once('close', () => resolve()));
    signal?.addEventListener('abort',this.abort,{once:true});
    this.child.stderr.resume();
    this.child.once('error',err=>this.stop(err));
    this.child.stdin.on('error',err=>this.stop(err));
    this.child.once('exit',()=>this.stop(Error('语言服务已退出')));
    this.child.stdout.on('data',(bytes:Buffer)=>{
      try { this.receive(bytes); }
      catch (error) { this.stop(error as Error); }
    });
  }

  private receive(bytes:Buffer) {
    this.buf = Buffer.concat([this.buf,bytes]);
    while (true) {
      const end = this.buf.indexOf('\r\n\r\n');
      if (end < 0) return;
      const length = Number(/Content-Length:\s*(\d+)/i.exec(this.buf.toString('ascii',0,end))?.[1]);
      // JSON-RPC Content-Length is a byte count and must fit a Node Buffer.
      if (!Number.isSafeInteger(length) || !length || length > bufferLimits.MAX_LENGTH - end - 4) throw Error('无效 LSP 帧');
      const next = end+4+length;
      if (this.buf.length < next) return;
      const msg = JSON.parse(this.buf.toString('utf8',end+4,next));
      this.buf = this.buf.subarray(next);
      if (msg.method === 'textDocument/publishDiagnostics') {
        const key = this.key(msg.params.uri);
        const version = this.versions.get(key);
        if (version === undefined || (msg.params.version != null && msg.params.version !== version)) continue;
        const items = msg.params.diagnostics;
        this.diagnostics.set(key, items);
        this.waiting.get(key)?.resolve(items);
        this.waiting.delete(key);
      }
      else if (msg.method && msg.id != null) {
        const result = msg.method === 'workspace/configuration' ? msg.params.items.map(()=>null) :
          msg.method === 'workspace/applyEdit' ? {applied:false} : null;
        this.send({id:msg.id,result});
      } else if (msg.id != null) {
        const cb = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) cb?.reject(Error(msg.error.message));
        else cb?.resolve(msg.result);
      }
    }
  }

  private send(data:Json) {
    if (this.failure) throw this.failure;
    const text = JSON.stringify({jsonrpc:'2.0',...data});
    this.child.stdin.write('Content-Length: '+Buffer.byteLength(text)+'\r\n\r\n'+text);
  }

  notify(method:string,params:Json) { this.send({method,params}); }

  request(method:string,params:Json | null): Promise<any> {
    const id = ++this.id;
    return new Promise((resolve,reject)=>{
      this.send({id,method,params});
      this.pending.set(id,{resolve,reject});
    });
  }

  private readonly versions = new Map<string,number>();

  track(uri: string, version: number) {
    const key = this.key(uri);
    this.versions.set(key, version);
    this.diagnostics.delete(key);
  }

  published(uri: string) {
    if (this.failure) return Promise.reject<Json[]>(this.failure);
    const key = this.key(uri);
    const cached = this.diagnostics.get(key);
    if (cached) return Promise.resolve(cached);
    return new Promise<Json[]>((resolve,reject) => this.waiting.set(key,{resolve,reject}));
  }

  stop(reason = Error('语言服务关闭')) {
    if (this.failure) return;
    this.failure = reason;
    this.signal?.removeEventListener('abort',this.abort);
    for (const cb of this.pending.values()) cb.reject(reason);
    this.pending.clear();
    for (const cb of this.waiting.values()) cb.reject(reason);
    this.waiting.clear();
    this.termination = killProcessTree(this.child).then(() => this.closed);
    void this.termination.catch(error => console.error('LSP cleanup failed', error));
  }

  async close() {
    this.stop();
    await this.termination;
  }
}
