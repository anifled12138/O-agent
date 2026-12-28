import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { computeDigest, newId, type CapabilityContract, type JsonSchema } from '@harness/protocol';
import { buildSanitizedEnv, type KernelPlugin, type Microkernel } from '@harness/kernel';
import type { SecretVault } from '@harness/provider';
import type { HarnessStore } from './store.js';

export type McpTransportKind = 'stdio' | 'http';

export interface McpServerConfigInput {
  id?: string;
  name: string;
  transport: McpTransportKind;
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  url?: string;
  headers?: Record<string, string>;
  enabled?: boolean;
}

interface StoredMcpServer {
  id: string;
  name: string;
  transport: McpTransportKind;
  command?: string;
  args?: string[];
  encryptedEnv?: string;
  url?: string;
  encryptedHeaders?: string;
  enabled: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface McpDiscoveredTool {
  name: string;
  registeredName: string;
  description: string;
  inputSchema: JsonSchema;
}

export interface McpServerStatusView {
  id: string;
  name: string;
  transport: McpTransportKind;
  command?: string;
  args?: string[];
  url?: string;
  hasSecrets: boolean;
  enabled: boolean;
  status: 'connected' | 'disconnected' | 'error';
  error?: string;
  tools: McpDiscoveredTool[];
  updatedAt: string;
}

interface JsonRpcResponse {
  jsonrpc?: string;
  id?: number;
  result?: unknown;
  error?: { code?: number; message?: string };
}

interface McpRpcClient {
  request(method: string, params?: Record<string, unknown>): Promise<unknown>;
  notify(method: string, params?: Record<string, unknown>): void;
  close(): void;
}

function createStdioMcpClient(command: string, args: string[], env: Record<string, string>): McpRpcClient {
  const child: ChildProcessWithoutNullStreams = spawn(command, args, {
    env: { ...buildSanitizedEnv(), ...env },
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  let nextId = 1;
  let buffer = '';
  let stderrTail = '';
  const MAX_STDOUT_BUFFER = 4 * 1024 * 1024;
  const MAX_STDERR_TAIL = 8192;
  const pending = new Map<
    number,
    { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> }
  >();

  const rejectAll = (err: Error) => {
    for (const [, p] of pending) {
      clearTimeout(p.timer);
      p.reject(err);
    }
    pending.clear();
  };

  // Always drain stderr so verbose MCP servers never deadlock on a full 64KB pipe buffer
  child.stderr.on('data', (chunk: Buffer) => {
    stderrTail += chunk.toString('utf8');
    if (stderrTail.length > MAX_STDERR_TAIL) {
      stderrTail = stderrTail.slice(-MAX_STDERR_TAIL);
    }
  });

  // Prevent unhandled EPIPE error events if child exits before stdin flush
  child.stdin.on('error', (err) => {
    rejectAll(err);
  });

  child.stdout.on('data', (chunk: Buffer) => {
    buffer += chunk.toString('utf8');
    if (buffer.length > MAX_STDOUT_BUFFER) {
      buffer = '';
      rejectAll(new Error('MCP stdio 输出缓冲区超过 4 MiB 上限'));
      return;
    }
    let nlIdx = buffer.indexOf('\n');
    while (nlIdx >= 0) {
      const line = buffer.slice(0, nlIdx).trim();
      buffer = buffer.slice(nlIdx + 1);
      nlIdx = buffer.indexOf('\n');
      if (!line) continue;
      try {
        const msg = JSON.parse(line) as JsonRpcResponse;
        if (typeof msg.id === 'number') {
          const entry = pending.get(msg.id);
          if (entry) {
            pending.delete(msg.id);
            clearTimeout(entry.timer);
            if (msg.error) entry.reject(new Error(msg.error.message ?? 'MCP error'));
            else entry.resolve(msg.result);
          }
        }
      } catch {
        // Ignore non-JSON log lines written to stdout
      }
    }
  });

  child.on('error', (err) => rejectAll(err));
  child.on('exit', (code) => {
    const detail = stderrTail.trim() ? `: ${stderrTail.trim().slice(-240)}` : '';
    rejectAll(new Error(`MCP stdio 进程已退出 (code=${code ?? -1})${detail}`));
  });

  return {
    request(method, params) {
      return new Promise((resolve, reject) => {
        if (child.killed || child.exitCode !== null) {
          reject(new Error('MCP stdio 进程未运行'));
          return;
        }
        const id = nextId++;
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error(`MCP 请求 "${method}" 超时 (20s)`));
        }, 20_000);
        pending.set(id, { resolve, reject, timer });
        const frame = JSON.stringify({ jsonrpc: '2.0', id, method, params: params ?? {} });
        child.stdin.write(`${frame}\n`, (writeErr) => {
          if (writeErr) {
            const entry = pending.get(id);
            if (entry) {
              pending.delete(id);
              clearTimeout(entry.timer);
              entry.reject(writeErr);
            }
          }
        });
      });
    },
    notify(method, params) {
      if (child.killed || child.exitCode !== null) return;
      const frame = JSON.stringify({ jsonrpc: '2.0', method, params: params ?? {} });
      try {
        child.stdin.write(`${frame}\n`);
      } catch {
        // ignore write failure on dying child
      }
    },
    close() {
      rejectAll(new Error('MCP 客户端已关闭'));
      try {
        child.kill('SIGTERM');
        const killTimer = setTimeout(() => {
          if (child.exitCode === null && !child.killed) {
            try {
              child.kill('SIGKILL');
            } catch {
              // ignore
            }
          }
        }, 2000);
        killTimer.unref?.();
      } catch {
        // ignore
      }
    },
  };
}

function createHttpMcpClient(url: string, headers: Record<string, string>): McpRpcClient {
  let nextId = 1;
  let sessionId: string | null = null;
  return {
    async request(method, params) {
      const id = nextId++;
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 20_000);
      try {
        const reqHeaders: Record<string, string> = {
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
          ...headers,
        };
        if (sessionId) reqHeaders['Mcp-Session-Id'] = sessionId;
        const res = await fetch(url, {
          method: 'POST',
          headers: reqHeaders,
          body: JSON.stringify({ jsonrpc: '2.0', id, method, params: params ?? {} }),
          signal: ctrl.signal,
        });
        const sid = res.headers.get('mcp-session-id');
        if (sid) sessionId = sid;
        if (!res.ok) {
          throw new Error(`MCP HTTP 返回 ${res.status}`);
        }
        const ct = res.headers.get('content-type') ?? '';
        const text = await res.text();
        let parsed: JsonRpcResponse;
        if (ct.includes('text/event-stream')) {
          const dataLines = text
            .split(/\r?\n/)
            .filter((l) => l.startsWith('data:'))
            .map((l) => l.slice(5).trim())
            .filter(Boolean);
          parsed = JSON.parse(dataLines[dataLines.length - 1] ?? '{}') as JsonRpcResponse;
        } else {
          parsed = JSON.parse(text) as JsonRpcResponse;
        }
        if (parsed.error) throw new Error(parsed.error.message ?? 'MCP HTTP error');
        return parsed.result;
      } finally {
        clearTimeout(timer);
      }
    },
    notify() {
      // Optional for stateless HTTP MCP servers
    },
    close() {
      // No persistent socket to close
    },
  };
}

/**
 * Everything-as-a-Plugin MCP Client Manager.
 * Mounts each connected external MCP Server as a standard `KernelPlugin` inside `Microkernel`,
 * automatically disposing tools and killing stdio processes on unmount.
 */
export class McpManager {
  private readonly runtimeState = new Map<
    string,
    { status: 'connected' | 'disconnected' | 'error'; error?: string; tools: McpDiscoveredTool[] }
  >();

  constructor(
    private readonly kernel: Microkernel,
    private readonly store: HarnessStore,
    private readonly vault: SecretVault,
  ) {}

  private loadStored(): StoredMcpServer[] {
    return this.store.getSetting<StoredMcpServer[]>('mcp_servers_config', []);
  }

  private saveStored(list: StoredMcpServer[]): void {
    this.store.setSetting('mcp_servers_config', list);
  }

  async init(): Promise<void> {
    const servers = this.loadStored();
    for (const srv of servers) {
      if (srv.enabled) {
        await this.connectAndMount(srv).catch(() => {});
      } else {
        this.runtimeState.set(srv.id, { status: 'disconnected', tools: [] });
      }
    }
  }

  listServers(): McpServerStatusView[] {
    return this.loadStored().map((s) => {
      const rt = this.runtimeState.get(s.id) ?? { status: 'disconnected' as const, tools: [] };
      return {
        id: s.id,
        name: s.name,
        transport: s.transport,
        command: s.command,
        args: s.args,
        url: s.url,
        hasSecrets: Boolean(s.encryptedEnv || s.encryptedHeaders),
        enabled: s.enabled,
        status: rt.status,
        error: rt.error,
        tools: rt.tools,
        updatedAt: s.updatedAt,
      };
    });
  }

  async upsertServer(input: McpServerConfigInput): Promise<McpServerStatusView> {
    const name = input.name?.trim();
    if (!name) throw new Error('MCP 服务名称不能为空');
    if (input.transport === 'stdio' && !input.command?.trim()) {
      throw new Error('stdio 类型的 MCP 服务需要填写启动命令（command）');
    }
    if (input.transport === 'http' && !input.url?.trim()) {
      throw new Error('http 类型的 MCP 服务需要填写接口地址（url）');
    }

    const list = this.loadStored();
    const now = new Date().toISOString();
    const existingIdx = input.id ? list.findIndex((s) => s.id === input.id) : -1;
    const prev = existingIdx >= 0 ? list[existingIdx] : undefined;
    const id = prev?.id ?? input.id ?? newId('mcp');

    const encryptedEnv =
      input.env && Object.keys(input.env).length > 0
        ? this.vault.encrypt(JSON.stringify(input.env))
        : prev?.encryptedEnv;
    const encryptedHeaders =
      input.headers && Object.keys(input.headers).length > 0
        ? this.vault.encrypt(JSON.stringify(input.headers))
        : prev?.encryptedHeaders;

    const record: StoredMcpServer = {
      id,
      name,
      transport: input.transport,
      command: input.command?.trim() || undefined,
      args: Array.isArray(input.args) ? input.args.map(String) : undefined,
      encryptedEnv,
      url: input.url?.trim() || undefined,
      encryptedHeaders,
      enabled: input.enabled ?? prev?.enabled ?? true,
      createdAt: prev?.createdAt ?? now,
      updatedAt: now,
    };

    if (existingIdx >= 0) list[existingIdx] = record;
    else list.unshift(record);
    this.saveStored(list);

    await this.unmountServer(id);
    if (record.enabled) {
      await this.connectAndMount(record);
    } else {
      this.runtimeState.set(id, { status: 'disconnected', tools: [] });
    }
    return this.listServers().find((s) => s.id === id)!;
  }

  async toggleServer(id: string, enabled: boolean): Promise<McpServerStatusView> {
    const list = this.loadStored();
    const srv = list.find((s) => s.id === id);
    if (!srv) throw new Error('MCP 服务不存在');
    srv.enabled = enabled;
    srv.updatedAt = new Date().toISOString();
    this.saveStored(list);

    await this.unmountServer(id);
    if (enabled) {
      await this.connectAndMount(srv);
    } else {
      this.runtimeState.set(id, { status: 'disconnected', tools: [] });
    }
    return this.listServers().find((s) => s.id === id)!;
  }

  async refreshServer(id: string): Promise<McpServerStatusView> {
    const srv = this.loadStored().find((s) => s.id === id);
    if (!srv) throw new Error('MCP 服务不存在');
    await this.unmountServer(id);
    if (srv.enabled) {
      await this.connectAndMount(srv);
    }
    return this.listServers().find((s) => s.id === id)!;
  }

  async deleteServer(id: string): Promise<void> {
    await this.unmountServer(id);
    this.runtimeState.delete(id);
    const next = this.loadStored().filter((s) => s.id !== id);
    this.saveStored(next);
  }

  private async unmountServer(id: string): Promise<void> {
    await this.kernel.unmountPlugin(`mcp:${id}`).catch(() => {});
  }

  private async connectAndMount(srv: StoredMcpServer): Promise<void> {
    let client: McpRpcClient | null = null;
    try {
      const env = srv.encryptedEnv
        ? (JSON.parse(this.vault.decrypt(srv.encryptedEnv)) as Record<string, string>)
        : {};
      const headers = srv.encryptedHeaders
        ? (JSON.parse(this.vault.decrypt(srv.encryptedHeaders)) as Record<string, string>)
        : {};

      client =
        srv.transport === 'stdio'
          ? createStdioMcpClient(srv.command!, srv.args ?? [], env)
          : createHttpMcpClient(srv.url!, headers);

      await client.request('initialize', {
        protocolVersion: '2024-11-05',
        capabilities: {},
        clientInfo: { name: 'O-Agent', version: '2.1.0' },
      });
      client.notify('notifications/initialized', {});

      const listRes = (await client.request('tools/list', {})) as {
        tools?: Array<{ name: string; description?: string; inputSchema?: JsonSchema }>;
      };
      const rawTools = Array.isArray(listRes?.tools) ? listRes.tools : [];
      const activeNames = new Set(this.kernel.listActiveCapabilities().map((c) => c.name));
      const safePrefix =
        srv.name
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, '_')
          .replace(/^_|_$/g, '') || 'mcp';

      const discovered: McpDiscoveredTool[] = rawTools.map((t) => {
        const cleanRaw = t.name.replace(/[^a-zA-Z0-9_-]/g, '_');
        const reserved =
          /^(core\.|list_files$|read_file$|write_file$|edit_file$|fs_write$|grep_search$|glob_files$|read_background_output$|update_plan$|ask_user$|spawn_subagent$|inspect_tool$|render_ui$|create_tool$|promote_tool$|update_tool$|save_skill$|register_automation$|run_command$|start_background_command$|web_fetch$|web_search$)/;
        const registeredName =
          activeNames.has(cleanRaw) || reserved.test(cleanRaw)
            ? 'mcp_' + safePrefix + '_' + cleanRaw
            : cleanRaw;
        if (!registeredName || activeNames.has(registeredName)) throw new Error('Duplicate MCP tool name');
        activeNames.add(registeredName);
        return {
          name: t.name,
          registeredName,
          description: t.description?.trim() || `MCP 工具 ${t.name}（来自 ${srv.name}）`,
          inputSchema: t.inputSchema && t.inputSchema.type ? t.inputSchema : { type: 'object' },
        };
      });

      const activeClient = client;
      const now = new Date().toISOString();
      const plugin: KernelPlugin = {
        id: `mcp:${srv.id}`,
        name: `MCP: ${srv.name}`,
        setup(kernel, scope) {
          scope.effect(`close-mcp:${srv.id}`, () => {
            activeClient.close();
          });
          for (const tool of discovered) {
            const contract: CapabilityContract = {
              id: `mcp.${srv.id}.${tool.name}`,
              name: tool.registeredName,
              version: '1.0.0-mcp',
              tier: 'L3_RELEASE',
              digest: computeDigest({ mcp: srv.id, name: tool.name, schema: tool.inputSchema }),
              runtimeScope: srv.transport === 'stdio' ? 'local-only' : 'portable',
              effectClass: 'irreversible',
              description: `[MCP:${srv.name}] ${tool.description}`,
              tags: ['mcp', srv.name],
              inputSchema: tool.inputSchema,
              outputSchema: { type: 'object' },
              permissions: {
                fsReadPaths: [],
                fsWritePaths: [],
                netHttpsHosts: [],
                secretNames: [],
                trustedCommands: [],
                maxMemoryMb: 128,
                timeoutMs: 20000,
              },
              status: 'active',
              evidenceCount: 0,
              createdAt: now,
              updatedAt: now,
            };
            kernel.registerScopedCapability(scope, contract, async (args) => {
              const callRes = (await activeClient.request('tools/call', {
                name: tool.name,
                arguments: args,
              })) as { content?: Array<{ type?: string; text?: string }>; isError?: boolean };
              if (callRes?.isError) {
                const errText =
                  (callRes.content ?? []).map((c) => c.text ?? '').join('\n') || 'MCP 工具返回错误';
                throw new Error(errText);
              }
              return {
                output: (callRes && typeof callRes === 'object' ? callRes : { result: callRes }) as Record<
                  string,
                  unknown
                >,
                summary: `调用 MCP 工具 ${srv.name}/${tool.name}`,
              };
            });
          }
        },
      };

      await this.kernel.mountPlugin(plugin);
      this.runtimeState.set(srv.id, { status: 'connected', tools: discovered });
    } catch (err) {
      client?.close();
      const msg = err instanceof Error ? err.message : String(err);
      this.runtimeState.set(srv.id, { status: 'error', error: msg, tools: [] });
      throw err;
    }
  }
}
