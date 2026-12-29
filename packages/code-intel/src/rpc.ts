import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { constants, promises as fs } from 'node:fs';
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
  private timer: NodeJS.Timeout;
  private errorListener?: (err:Error)=>void;
  private abort = () => this.stop(Error('语言服务已取消'));
  onDiagnostics?: (params:Json)=>void;

  constructor(root:string, spec:Command, private signal?:AbortSignal) {
    signal?.throwIfAborted();
    this.child = spawn(spec.command,spec.args,{cwd:root,windowsHide:true,stdio:'pipe'});
    this.timer = setTimeout(()=>this.stop(Error('语言服务超时')),9500);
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
    if (this.buf.length > 16*1024*1024) throw Error('语言服务响应过大');
    while (true) {
      const end = this.buf.indexOf('\r\n\r\n');
      if (end < 0) return;
      const length = Number(/Content-Length:\s*(\d+)/i.exec(this.buf.toString('ascii',0,end))?.[1]);
      if (!length) throw Error('无效 LSP 帧');
      const next = end+4+length;
      if (this.buf.length < next) return;
      const msg = JSON.parse(this.buf.toString('utf8',end+4,next));
      this.buf = this.buf.subarray(next);
      if (msg.method === 'textDocument/publishDiagnostics') this.onDiagnostics?.(msg.params);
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

  published(uri:string, same:(uri:string)=>boolean) {
    return new Promise<Json[]>((resolve,reject)=>{
      let quiet: NodeJS.Timeout | undefined;
      this.errorListener = err=>{ clearTimeout(quiet); reject(err); };
      this.onDiagnostics = params=>{
        if (params.uri!==uri && !same(params.uri)) return;
        clearTimeout(quiet);
        quiet = setTimeout(()=>resolve(params.diagnostics),350);
      };
    });
  }

  stop(reason = Error('语言服务关闭')) {
    if (this.failure) return;
    this.failure = reason;
    clearTimeout(this.timer);
    this.signal?.removeEventListener('abort',this.abort);
    for (const cb of this.pending.values()) cb.reject(reason);
    this.pending.clear();
    this.errorListener?.(reason);
    if (this.child.exitCode==null && !this.child.killed) this.child.kill();
  }

  async close() {
    if (this.failure) return;
    try {
      await Promise.race([this.request('shutdown',null),new Promise(resolve=>setTimeout(resolve,300))]);
      this.notify('exit',{});
    } finally { this.stop(); }
  }
}
