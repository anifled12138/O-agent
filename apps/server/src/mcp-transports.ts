import { spawn } from 'node:child_process';
import { endpoint, requestEndpoint, rpcFrames } from '@harness/a2a';
import { buildSanitizedEnv, pinnedFetch } from '@harness/kernel';

export type McpTransportKind = 'stdio' | 'http' | 'sse';
export interface McpRpcClient {
  request(method: string, params?: Record<string, unknown>): Promise<unknown>;
  notify(method: string): Promise<void>;
  close(): Promise<void>;
}
export interface Events {
  disconnected(error: Error): void;
  toolsChanged(): void;
}

interface Message {
  jsonrpc: '2.0';
  id?: number;
  method?: string;
  result?: unknown;
  error?: { message?: string };
}

const limit = 4 * 1024 * 1024;
const timeout = 20_000;

// Stdio and legacy SSE receive replies independently of writes. Keep RPC errors
// local to the request, but fail every outstanding request on transport loss.
class Rpc implements McpRpcClient {
  readonly controller = new AbortController();
  private nextId = 1;
  private readonly pending = new Map<number, {
    resolve(value: unknown): void;
    reject(error: Error): void;
    timer: NodeJS.Timeout;
  }>();

  constructor(private readonly events: Events,
    private readonly send: (method: string, body: string, id?: number) => Promise<void>,
    private readonly dispose: () => Promise<void>) {}

  receive(msg: Message) {
    if (msg?.jsonrpc !== '2.0') return;
    if (msg.method === 'notifications/tools/list_changed' && msg.id === undefined) this.events.toolsChanged();
    if (msg.method || typeof msg.id !== 'number') return;
    const pending = this.pending.get(msg.id);
    if (!pending) return;
    this.pending.delete(msg.id);
    clearTimeout(pending.timer);
    if (msg.error || msg.result === undefined) pending.reject(new Error(msg.error?.message ?? 'Invalid MCP response'));
    else pending.resolve(msg.result);
  }

  private stop(error: Error) {
    this.controller.abort(error);
    for (const p of this.pending.values()) {
      clearTimeout(p.timer);
      p.reject(error);
    }
    this.pending.clear();
  }

  readonly fail = (error: Error) => {
    if (this.controller.signal.aborted) return;
    this.stop(error);
    this.events.disconnected(error);
  };

  async request(method: string, params = {}) {
    this.controller.signal.throwIfAborted();
    const id = this.nextId++;
    const body = JSON.stringify({ jsonrpc: '2.0', id, method, params });
    return new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => this.fail(new Error('MCP request timed out: ' + method)), timeout);
      this.pending.set(id, { resolve, reject, timer });
      void this.send(method, body, id).catch(this.fail);
    });
  }

  async notify(method: string) {
    this.controller.signal.throwIfAborted();
    await this.send(method, JSON.stringify({ jsonrpc: '2.0', method, params: {} }));
  }

  private closing?: Promise<void>;
  close() {
    if (!this.closing) {
      this.stop(new Error('MCP closed'));
      this.closing = this.dispose();
    }
    return this.closing;
  }
}

export function createStdioMcpClient(command: string, args: string[], env: Record<string, string>, events: Events) {
  const child = spawn(command, args, {
    env: { ...buildSanitizedEnv(), ...env }, stdio: 'pipe', windowsHide: true,
  });
  const closed = new Promise<void>(resolve => child.once('close', () => resolve()));
  const rpc = new Rpc(events, async (_, body) => {
    await new Promise<void>((resolve, reject) => {
      child.stdin.write(body + '\n', err => err ? reject(err) : resolve());
    });
  }, async () => {
    child.stdin.destroy();
    child.stdout.destroy();
    child.stderr.destroy();
    const running = () => child.pid && child.exitCode === null && child.signalCode === null;
    if (!running()) return closed;
    child.kill('SIGTERM');
    const force = setTimeout(() => {
      if (running()) child.kill('SIGKILL');
    }, 2000);
    force.unref?.();
    try { await closed; } finally { clearTimeout(force); }
  });
  for (const stream of [child, child.stdin, child.stdout, child.stderr]) stream.on('error', rpc.fail);
  child.once('exit', (code, signal) => rpc.fail(new Error('MCP process exited: ' + (signal ?? code))));
  child.stdout.once('end', () => rpc.fail(new Error('MCP stdout closed')));
  child.stderr.resume();
  let buffer = '';
  child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
    if (rpc.controller.signal.aborted) return;
    buffer += chunk;
    let end: number;
    while ((end = buffer.indexOf('\n')) >= 0) {
      if (end > limit) return rpc.fail(new Error('MCP frame too large'));
      const line = buffer.slice(0, end).trim();
      buffer = buffer.slice(end + 1);
      if (!line) continue;
      let message: Message;
      try { message = JSON.parse(line); }
      catch { continue; } // Some servers log non-protocol lines to stdout.
      rpc.receive(message);
    }
    if (buffer.length > limit) rpc.fail(new Error('MCP frame too large'));
  });
  return rpc;
}

// Unlike POST responses, an idle GET stream can run indefinitely. Bound each
// event, including partial lines, and preserve the legacy endpoint event.
async function* eventsFrom(res: Response, signal: AbortSignal) {
  if (!res.body) throw new Error('Missing MCP stream');
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  try {
    for (;;) {
      signal.throwIfAborted();
      const { done, value } = await reader.read();
      signal.throwIfAborted();
      buffer += done ? decoder.decode() : decoder.decode(value, { stream: true });
      let split: RegExpExecArray | null;
      while ((split = /\r?\n\r?\n/.exec(buffer))) {
        signal.throwIfAborted();
        if (split.index > limit) throw new Error('MCP event too large');
        const lines = buffer.slice(0, split.index).split(/\r?\n/);
        buffer = buffer.slice(split.index + split[0].length);
        const event = lines.find(line => line.startsWith('event:'))?.slice(6).trim();
        const data = lines.filter(line => line.startsWith('data:')).map(line => line.slice(5).trimStart()).join('\n');
        if (data) yield { event, data };
      }
      if (buffer.length > limit) throw new Error('MCP event too large');
      if (done) throw new Error('MCP event stream closed');
    }
  } finally {
    try { await reader.cancel(); }
    finally { reader.releaseLock(); }
  }
}

export function createHttpMcpClient(url: string, local: boolean, headersForRequest: () => Promise<Record<string, string>>,
  legacy: boolean, events: Events): McpRpcClient {
  const base = endpoint(url, local);
  let sessionId: string | null = null;
  let version: string | undefined;
  let watchTools = false;
  let target: URL | undefined;
  let stream: Promise<void> | undefined;
  // The listener reports transport loss through rpc.fail before disposal.
  const rpc = new Rpc(events, post, async () => { await stream?.catch(() => undefined); });
  const { signal } = rpc.controller;

  async function headers(post: boolean) {
    const h = new Headers(await headersForRequest());
    h.set('Accept', post ? 'application/json, text/event-stream' : 'text/event-stream');
    if (post) h.set('Content-Type', 'application/json');
    if (sessionId) h.set('Mcp-Session-Id', sessionId);
    if (version) h.set('MCP-Protocol-Version', version);
    return Object.fromEntries(h.entries());
  }

  async function listen(ready?: () => void) {
    const res = await requestEndpoint(url, { method: 'GET', headers: await headers(false), signal },
      local, legacy ? [] : [404, 405, 406]);
    if (!res.ok || !res.headers.get('content-type')?.includes('text/event-stream')) {
      await res.body?.cancel();
      if (legacy) throw new Error('Expected an MCP event stream');
      return; // Streamable HTTP servers may support POST only.
    }
    for await (const { event, data } of eventsFrom(res, signal)) {
      if (legacy && event === 'endpoint') {
        const next = new URL(data, base);
        if (target || next.origin !== base.origin || next.username || next.password || next.hash)
          throw new Error('Invalid MCP event endpoint');
        target = next;
        ready?.();
      } else if (!event || event === 'message') {
        let message: Message;
        try { message = JSON.parse(data); }
        catch (error) {
          if (error instanceof SyntaxError) continue; // Non-JSON keepalive on the unsolicited stream.
          throw error;
        }
        rpc.receive(message);
      }
    }
  }

  async function post(method: string, body: string, id?: number) {
    if (legacy && !target) {
      await new Promise<void>((resolve, reject) => {
        stream = listen(resolve).catch(err => { reject(err); rpc.fail(err); });
      });
    }
    const init = { method: 'POST' as const, headers: await headers(true), body,
      signal: AbortSignal.any([signal, AbortSignal.timeout(timeout)]), redirect: 'error' as const };
    // Only the same-origin, server-issued legacy POST URL may carry a session query.
    const res = !target ? await requestEndpoint(url, init, local)
      : ['127.0.0.1', '[::1]'].includes(base.hostname) ? await fetch(target, init) : await pinnedFetch(target, init);
    if (!res.ok || legacy || id === undefined) {
      await res.body?.cancel();
      if (!res.ok) throw new Error('Remote HTTP ' + res.status);
      if (!legacy && watchTools && method === 'notifications/initialized') stream = listen().catch(rpc.fail);
      return;
    }
    if (method === 'initialize') sessionId = res.headers.get('mcp-session-id');
    for await (const msg of rpcFrames<Message>(res)) {
      if (msg.id !== undefined && msg.id !== id) continue;
      if (method === 'initialize' && msg.id === id) {
        const init = msg.result as { protocolVersion?: string; capabilities?: { tools?: { listChanged?: boolean } } };
        version = init?.protocolVersion;
        watchTools = init?.capabilities?.tools?.listChanged === true;
      }
      rpc.receive(msg);
      if (msg.id === id && !msg.method) return;
    }
    throw new Error('MCP response missing');
  }
  return rpc;
}
