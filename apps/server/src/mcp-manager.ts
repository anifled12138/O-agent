import type { McpResourceView, McpPromptView } from '@harness/protocol';
import type { Microkernel, Scope } from '@harness/kernel';
import type { SecretVault } from '@harness/provider';
import type { HarnessStore } from './store.js';
import { McpConfig, type McpServerConfigInput, type StoredMcpServer, type OAuthConfig } from './mcp-config.js';
import { McpCatalog, type McpDiscoveredTool } from './mcp-catalog.js';
import type { McpTransportKind } from './mcp-transports.js';

export type { McpTransportKind, McpServerConfigInput, McpDiscoveredTool };

export interface McpServerStatusView {
  id: string;
  name: string;
  transport: McpTransportKind;
  command?: string;
  args?: string[];
  url?: string;
  hasSecrets: boolean;
  oauth: boolean;
  resources: McpResourceView[];
  prompts: McpPromptView[];
  enabled: boolean;
  status: 'connected' | 'disconnected' | 'error';
  error?: string;
  health: 'healthy' | 'reconnecting' | 'error' | 'disabled';
  reconnectCount: number;
  lastDisconnectedAt?: string;
  lastError?: string;
  tools: McpDiscoveredTool[];
  updatedAt: string;
}

// One owner per enabled configuration, including between connection attempts.
class Connection {
  private catalog?: McpCatalog;
  reconnectCount = 0;
  lastDisconnectedAt?: string;
  lastError?: string;
  health: McpServerStatusView['health'] = 'reconnecting';
  private failures = 0;
  private retry?: NodeJS.Timeout;
  private work?: Promise<void>;
  private stopped = false;
  private scope?: Scope;

  constructor(private readonly kernel: Microkernel, private readonly config: McpConfig,
    private readonly server: StoredMcpServer) {}

  get connected() {
    return this.scope && !this.scope.isDisposed ? this.catalog : undefined;
  }

  start(recover: boolean) {
    return this.work = this.connect(recover);
  }

  private async connect(recover: boolean) {
    let lost = false;
    let dirty = false;
    let syncing = false;
    const disconnected = (error: Error) => {
      if (lost || this.stopped) return;
      lost = true;
      // Never publish remote payloads, credential headers or child stderr.
      const reason = /^MCP (process exited: (SIG[A-Z]+|\d+)|stdout closed|event stream closed|request timed out: [\w/]+)$/.test(error.message)
        ? error.message : 'MCP transport disconnected';
      if (this.connected) this.work = this.recover(reason);
    };
    const sync = async () => {
      const catalog = this.catalog;
      const scope = this.scope;
      if (!scope || !catalog || syncing) return;
      syncing = true;
      try {
        while (dirty && !lost && !this.stopped && !scope.isDisposed) {
          dirty = false;
          try {
            const tools = await catalog.discover(false);
            if (lost || this.stopped || scope.isDisposed) return;
            await catalog.publish(scope, tools);
            if (!lost && !this.stopped) this.health = 'healthy';
          } catch {
            if (lost || this.stopped) return;
            this.health = 'error';
            this.lastError = 'MCP tool synchronization failed';
          }
        }
      } finally {
        syncing = false;
      }
    };
    try {
      const client = this.config.client(this.server, {
        disconnected,
        toolsChanged: () => { dirty = true; void sync(); },
      });
      const catalog = this.catalog = new McpCatalog(this.kernel, this.server, client);
      const tools = await catalog.discover(true);
      if (lost || this.stopped) throw new Error('MCP disconnected during discovery');
      const scope = await this.kernel.mountPlugin({
        id: 'mcp:' + this.server.id, name: 'MCP: ' + this.server.name,
        setup: (_, parent) => {
          parent.effect('close-mcp', () => client.close());
          return catalog.publish(parent, tools);
        },
      });
      this.scope = scope;
      if (lost || this.stopped || scope.isDisposed) throw new Error('MCP disconnected during mount');
      this.health = 'healthy';
      this.failures = 0;
      if (dirty) void sync();
    } catch (error) {
      if (recover && !this.stopped) return this.recover('MCP connection failed');
      await this.dispose();
      throw error;
    }
  }

  private async recover(message: string) {
    this.lastDisconnectedAt = new Date().toISOString();
    this.lastError = message;
    this.health = 'reconnecting';
    try {
      await this.dispose();
    } catch {
      this.health = 'error';
      this.lastError = 'MCP cleanup failed';
      return;
    }
    if (this.stopped) return;
    const delay = Math.min(30_000, 250 * 2 ** Math.min(this.failures++, 7));
    this.retry = setTimeout(() => {
      this.retry = undefined;
      if (this.stopped) return;
      this.reconnectCount++;
      void this.start(true).catch(error => {
        this.health = 'error';
        this.lastError = 'MCP retry failed';
        if (!this.stopped) console.error(this.lastError, this.server.id, error);
      });
    }, delay);
    this.retry.unref();
  }

  private async dispose() {
    const catalog = this.catalog;
    this.catalog = undefined;
    if (this.scope) {
      this.scope = undefined;
      const report = await this.kernel.unmountPlugin('mcp:' + this.server.id);
      if (report.errors.length) throw new Error('MCP unmount failed');
    }
    await catalog?.client.close();
  }

  async stop() {
    this.stopped = true;
    clearTimeout(this.retry);
    // Interrupt even an initialize request that hasn't mounted a plugin yet.
    const closing = this.catalog?.client.close();
    // The initiator owns any connection error. Wait for cancellation and
    // unmount to finish before another generation can reuse the plugin ID.
    await Promise.allSettled([this.work]);
    await closing;
    await this.dispose();
  }
}

export class McpManager {
  private readonly connections = new Map<string, Connection>();
  private readonly config: McpConfig;
  private readonly mutations = new Set<string>();
  private closing?: Promise<void>;

  constructor(private readonly kernel: Microkernel, store: HarnessStore, vault: SecretVault) {
    this.config = new McpConfig(store, vault);
    kernel.rootScope.beforeDispose(() => this.shutdown());
  }

  setLocalMode(local: boolean) { this.config.local = local; }
  startOAuth(id: string, config: OAuthConfig) { return this.config.startOAuth(id, config); }
  async completeOAuth(state: string, code: string) {
    return this.replace(await this.config.completeOAuth(state, code));
  }

  private connected(id: string) {
    const catalog = this.connections.get(id)?.connected;
    if (!catalog) throw new Error('MCP disconnected');
    return catalog;
  }

  listResources(id: string) { return structuredClone(this.connected(id).resources); }
  listPrompts(id: string) { return structuredClone(this.connected(id).prompts); }
  async readResource(id: string, uri: string) { return this.connected(id).readResource(uri); }
  async getPrompt(id: string, name: string, args?: Record<string, string>) {
    return this.connected(id).getPrompt(name, args);
  }

  async init() {
    for (const srv of this.config.loadStored()) {
      if (srv.enabled && !this.connections.has(srv.id) && !this.closing) await this.start(srv, true);
    }
  }

  private start(srv: StoredMcpServer, recover: boolean) {
    if (this.closing) throw new Error('MCP manager closed');
    const connection = new Connection(this.kernel, this.config, srv);
    this.connections.set(srv.id, connection);
    return connection.start(recover);
  }

  private async stop(id: string) {
    const connection = this.connections.get(id);
    if (connection) {
      await connection.stop();
      this.connections.delete(id);
    }
  }

  shutdown() {
    return this.closing ??= this.stopAll();
  }

  private async stopAll() {
    const results = await Promise.allSettled([...this.connections.keys()].map(id => this.stop(id)));
    const failures = results.flatMap(r => r.status === 'rejected' ? [r.reason] : []);
    if (failures.length) throw new AggregateError(failures, 'MCP shutdown failed');
  }

  // The v2 profile exporter consumes HTTP transport families. Management
  // endpoints request the exact wire protocol (including legacy HTTP+SSE).
  listServers(): Array<McpServerStatusView & { transport: 'stdio' | 'http'; transportKind: McpTransportKind }>;
  listServers(mode: 'protocol'): McpServerStatusView[];
  listServers(mode?: 'protocol'): McpServerStatusView[] {
    return this.config.loadStored().map((s): McpServerStatusView => {
      const rt = this.connections.get(s.id);
      const catalog = rt?.connected;
      const health = s.enabled ? rt?.health ?? 'error' : 'disabled';
      return structuredClone({
        id: s.id, name: s.name, command: s.command, args: s.args, url: s.url,
        ...mode ? { transport: s.transport } : {
          transport: s.transport === 'sse' ? 'http' : s.transport, transportKind: s.transport,
        },
        hasSecrets: Boolean(s.encryptedEnv || s.encryptedHeaders || s.encryptedOAuth),
        oauth: !!s.encryptedOAuth, enabled: s.enabled, updatedAt: s.updatedAt,
        resources: catalog?.resources ?? [], prompts: catalog?.prompts ?? [], tools: catalog?.tools ?? [],
        status: catalog ? 'connected' : s.enabled ? 'error' : 'disconnected',
        error: health === 'healthy' ? undefined : rt?.lastError,
        health, reconnectCount: rt?.reconnectCount ?? 0,
        lastDisconnectedAt: rt?.lastDisconnectedAt, lastError: rt?.lastError,
      });
    });
  }

  async upsertServer(input: McpServerConfigInput) {
    return this.replace(this.config.prepare(input));
  }

  private replace(record: StoredMcpServer): Promise<McpServerStatusView>;
  private replace(record: StoredMcpServer, remove: true): Promise<void>;
  private async replace(record: StoredMcpServer, remove = false): Promise<McpServerStatusView | void> {
    const id = record.id;
    if (this.closing || this.mutations.has(id)) throw new Error('MCP configuration busy');
    const previous = this.config.loadStored().find(s => s.id === id);
    this.mutations.add(id);
    const save = (next?: StoredMcpServer) => {
      const others = this.config.loadStored().filter(s => s.id !== id);
      this.config.saveStored(next ? [next, ...others] : others);
    };
    try {
      await this.stop(id);
      if (this.closing) throw new Error('MCP manager closed');
      if (remove) {
        save();
        return;
      }
      save(record);
      if (record.enabled) await this.start(record, false);
      const view = this.listServers('protocol').find(s => s.id === id);
      if (!view || (record.enabled && view.status !== 'connected')) throw new Error('MCP verification failed');
      return view;
    } catch (cause) {
      await this.stop(id);
      save(previous);
      if (previous?.enabled && !this.closing) await this.start(previous, true);
      throw new Error('MCP configuration rejected', { cause });
    } finally {
      this.mutations.delete(id);
    }
  }

  private stored(id: string) {
    const srv = this.config.loadStored().find(s => s.id === id);
    if (!srv) throw new Error('MCP 服务不存在');
    return srv;
  }

  async toggleServer(id: string, enabled: boolean) {
    return this.replace({ ...this.stored(id), enabled, updatedAt: new Date().toISOString() });
  }

  async refreshServer(id: string) { return this.replace(this.stored(id)); }
  async deleteServer(id: string) { await this.replace(this.stored(id), true); }
}
