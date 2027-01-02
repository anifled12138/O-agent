import path from 'node:path';
import { runConsumerAcceptanceChecks } from '@harness/runtime';
import { randomUUID } from 'node:crypto';
import { browserPanel, browserRelay, type BrowserCommand } from './plugins/browser-relay.js';
import { runRelayedAgent, type BrowserSessions } from './plugins/browser.js';
import { promises as fs } from 'node:fs';
import WebSocket from 'ws';
import type { RuntimeNodeInfo, WsControlMessage } from '@harness/protocol';
import { safeResolveReal, type Microkernel } from '@harness/kernel';

export interface CloudLinkConfig {
  enabled: boolean;
  cloudUrl: string;
  token: string;
  deviceName?: string;
}

export interface CloudLinkStatus {
  enabled: boolean;
  cloudUrl: string;
  hasToken: boolean;
  deviceName: string;
  state: 'disconnected' | 'connecting' | 'connected' | 'error';
  cloudNodeName?: string;
  lastConnectedAt?: string;
  lastDisconnectedAt?: string;
  /** Retry attempts since the last configuration change, excluding the initial connection. */
  reconnectCount: number;
  lastError?: string;
}

const IGNORED_FS = new Set(['.git', 'node_modules', 'dist', '.cache']);

export function normalizeCloudHttpUrl(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/, '');
  if (!trimmed) return '';
  const http = trimmed.replace(/^wss:\/\//i, 'https://').replace(/^ws:\/\//i, 'http://');
  const base = /^https?:\/\//i.test(http) ? http : 'http://' + http;
  // Match only the path, leaving a hostname such as "ws" intact.
  return base.replace(/^(https?:\/\/[^/]+(?:\/.*)?)\/ws\/node$/i, '$1').replace(/\/+$/, '');
}

function sanitizeError(message: string, token: string): string {
  const safe = token ? message.replaceAll(token, '[redacted]') : message;
  return safe.replace(/(\bBearer\s+|\btoken\s*=\s*)[^\s&,;]+/gi, '$1[redacted]');
}

export function httpUrlToNodeWsUrl(httpUrl: string): string {
  const clean = normalizeCloudHttpUrl(httpUrl);
  if (!clean) return '';
  const wsBase = clean.replace(/^https:/i, 'wss:').replace(/^http:/i, 'ws:');
  return `${wsBase}/ws/node`;
}

/**
 * Built-in Desktop -> Cloud reverse WebSocket tunnel client.
 * - Auto-connects and maintains heartbeats with exponential backoff
 * - Executes remote tool invocations & workspace file inspections dispatched by the Cloud server
 */
export class CloudLinkClient {
  private config: CloudLinkConfig;
  private connection?: { socket: WebSocket; socketAbort: AbortController };
  private state: CloudLinkStatus['state'] = 'disconnected';
  private cloudNodeName?: string;
  private lastConnectedAt?: string;
  private lastDisconnectedAt?: string;
  private reconnectCount = 0;
  private lastError?: string;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private retryAttempt = 0;
  private disposed = false;

  constructor(
    initialConfig: CloudLinkConfig,
    private readonly getSelfNodeInfo: () => RuntimeNodeInfo,
    private readonly kernel: Microkernel,
    private readonly defaultWorkspacesRoot: string,
    private readonly sessionHandlers?: {
      listSessions: () => unknown[];
      exportSession: (sessionId: string) => Promise<unknown>;
      sessionContext?: (sessionId: string) => Promise<unknown>;
    },
    private readonly timing: { heartbeatMs?: number; reconnectBaseMs?: number } = {},
  ) {
    this.config = { ...initialConfig, cloudUrl: normalizeCloudHttpUrl(initialConfig.cloudUrl) };
  }

  getConfig(): CloudLinkConfig {
    return { ...this.config };
  }

  getStatus(): CloudLinkStatus {
    return {
      enabled: this.config.enabled,
      cloudUrl: sanitizeError(this.config.cloudUrl, this.config.token),
      hasToken: Boolean(this.config.token),
      deviceName: this.config.deviceName || this.getSelfNodeInfo().name,
      state: this.state,
      cloudNodeName: this.cloudNodeName,
      lastConnectedAt: this.lastConnectedAt,
      lastDisconnectedAt: this.lastDisconnectedAt,
      reconnectCount: this.reconnectCount,
      lastError: this.lastError,
    };
  }

  updateConfig(next: CloudLinkConfig): void {
    this.config = {
      enabled: Boolean(next.enabled),
      cloudUrl: normalizeCloudHttpUrl(next.cloudUrl),
      token: next.token?.trim() ?? '',
      deviceName: next.deviceName?.trim() || undefined,
    };
    this.disconnectSocket();
    this.retryAttempt = 0;
    this.reconnectCount = 0;
    this.lastDisconnectedAt = undefined;
    this.lastConnectedAt = undefined;
    this.cloudNodeName = undefined;
    this.lastError = undefined;
    if (this.config.enabled && this.config.cloudUrl) {
      this.connectNow();
    } else {
      this.state = 'disconnected';
    }
  }

  start(): void {
    if (this.config.enabled && this.config.cloudUrl) {
      this.connectNow();
    }
  }

  stop(): void {
    this.disposed = true;
    this.disconnectSocket();
    this.state = 'disconnected';
  }

  private disconnectSocket(closeCode?: number): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.connection) {
      const { socket, socketAbort } = this.connection;
      this.connection = undefined;
      socketAbort.abort();
      this.lastDisconnectedAt = new Date().toISOString();
      if (socket.readyState === WebSocket.CONNECTING) socket.terminate();
      else socket.close(closeCode);
    }
  }

  private errorMessage(err: unknown): string {
    return sanitizeError(err instanceof Error ? err.message : String(err), this.config.token);
  }

  private scheduleReconnect(): void {
    if (this.disposed || !this.config.enabled || !this.config.cloudUrl) return;
    if (this.reconnectTimer) return;
    const base = Math.min(15_000, (this.timing.reconnectBaseMs ?? 2000) * 2 ** Math.min(this.retryAttempt, 10));
    const delay = base + Math.floor(Math.random() * base / 4);
    this.retryAttempt += 1;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.reconnectCount++;
      this.connectNow();
    }, delay);
    this.reconnectTimer.unref?.();
  }

  private connectNow(): void {
    if (this.disposed || !this.config.enabled || !this.config.cloudUrl) return;
    this.disconnectSocket();
    this.state = 'connecting';
    this.lastError = undefined;

    const wsUrl = httpUrlToNodeWsUrl(this.config.cloudUrl);
    let socket: WebSocket;
    try {
      socket = new WebSocket(wsUrl, { handshakeTimeout: 15_000 });
    } catch (err) {
      this.state = 'error';
      this.lastError = this.errorMessage(err);
      this.scheduleReconnect();
      return;
    }
    const socketAbort = new AbortController();
    const browserScope = randomUUID();
    this.connection = { socket, socketAbort };
    let awaitingPong = false;
    socket.on('pong', () => { awaitingPong = false; });

    socket.on('open', () => {
      if (socketAbort.signal.aborted) return;
      const selfInfo = this.getSelfNodeInfo();
      const node: RuntimeNodeInfo = {
        sessionTransfer: true,
        ...selfInfo,
        sessionContext: !!this.sessionHandlers?.sessionContext,
        name: this.config.deviceName || selfInfo.name,
        kind: 'local',
      };
      const regMsg: WsControlMessage = {
        type: 'node.register',
        token: this.config.token,
        node,
      };
      socket.send(JSON.stringify(regMsg));
      const heartbeat = setInterval(() => {
        if (socket.readyState !== WebSocket.OPEN) return;
        if (awaitingPong) {
          this.lastError = 'Heartbeat pong timed out';
          socketAbort.abort();
          socket.terminate();
          return;
        }
        awaitingPong = true;
        socket.ping();
        if (this.state !== 'connected') return;
        const info = this.getSelfNodeInfo();
        const hb: WsControlMessage = {
          type: 'node.heartbeat',
          nodeId: info.nodeId,
          activeTaskIds: info.activeTaskIds,
          capabilityEpoch: info.capabilityEpoch,
          timestamp: new Date().toISOString(),
        };
        socket.send(JSON.stringify(hb));
      }, this.timing.heartbeatMs ?? 15_000);
      heartbeat.unref?.();
      socketAbort.signal.addEventListener('abort', () => clearInterval(heartbeat), { once: true });
    });

    socket.on('message', (raw) => {
      if (socketAbort.signal.aborted) return;
      let msg: WsControlMessage;
      try {
        msg = JSON.parse(raw.toString('utf8')) as WsControlMessage;
      } catch {
        this.lastError = 'Invalid relay JSON';
        return;
      }
      if (!msg || (msg.type !== 'node.registered' && this.state !== 'connected')) return;
      void this.handleMessage(socket, msg, socketAbort.signal, browserScope).catch(err => {
        if (socketAbort.signal.aborted) return;
        this.state = 'error';
        this.lastError = this.errorMessage(err);
        socketAbort.abort();
        socket.terminate();
      });
    });

    socket.on('error', (err) => {
      if (this.connection?.socket !== socket) return;
      this.state = 'error';
      this.lastError = this.errorMessage(err);
    });

    socket.on('close', (code, reasonBuf) => {
      socketAbort.abort();
      if (this.connection?.socket !== socket) return;
      this.connection = undefined;
      this.lastDisconnectedAt = new Date().toISOString();
      if (code === 1008) {
        this.state = 'error';
        this.lastError = this.errorMessage(`认证失败（Token 不匹配）: ${reasonBuf.toString('utf8') || 'Unauthorized'}`);
        return; // Don't loop aggressively on bad token
      }
      if (this.state !== 'error') {
        this.state = 'disconnected';
      }
      this.scheduleReconnect();
    });
  }

  private async relayBrowser(msg: Extract<WsControlMessage, { type: 'remote.exec_tool' }>,
    signal: AbortSignal, scope: string) {
    // Normal tool calls carry a workspace. Only the server's authenticated panel
    // and approved run-bound dispatcher use this out-of-band envelope.
    if (!this.config.token.trim() || msg.workspaceDir !== undefined || !msg.sessionId)
      throw new Error('Unauthorized browser relay');
    const browser = this.kernel.getService<BrowserSessions>('browser.sessions');
    if (!browser || browser.cloud) throw new Error('请先在本地节点启用浏览器插件');
    const { command, agent } = msg.args;
    if (!command || typeof command !== 'object' || Array.isArray(command) || typeof agent !== 'boolean')
      throw new Error('Invalid browser command');
    const args = command as BrowserCommand;
    if ((args.profileMode !== undefined && args.profileMode !== 'ephemeral') || args.action === 'clear_profile')
      throw new Error('浏览器中继仅支持临时会话');
    if (args.action === 'grant' && args.visionId) throw new Error('中继不支持绑定桌面视觉模型');
    const id = 'relay:' + scope + ':' + msg.sessionId;
    const output = agent
      ? await runRelayedAgent(browser, id, msg.requestId, args, signal)
      : await browserPanel(browser, id, args, signal, true);
    return { output };
  }

  private async executeTool(msg: Extract<WsControlMessage, { type: 'remote.exec_tool' }>, signal: AbortSignal) {
    if (msg.toolName === 'browser_control') throw new Error('请通过已认证的浏览器中继执行');
    const wsDir = msg.workspaceDir?.trim()
      ? path.resolve(msg.workspaceDir.trim())
      : path.join(this.defaultWorkspacesRoot, `remote_${msg.sessionId}`);
    await fs.mkdir(wsDir, { recursive: true });
    signal.throwIfAborted();
    const lease = this.kernel.acquireLease();
    try {
      return await lease.invoke(msg.toolName, msg.args, {
        taskId: msg.sessionId, sessionId: msg.sessionId, signal, nodeId: this.getSelfNodeInfo().nodeId,
        toolCallId: msg.requestId, workspaceDir: wsDir, runtimeId: this.kernel.runtimeId,
      });
    } finally { await lease.release(); }
  }

  private async handleMessage(socket: WebSocket, msg: WsControlMessage, signal: AbortSignal, browserScope: string): Promise<void> {
    if (msg.type === 'node.registered') {
      if (!msg.ok) {
        this.state = 'error';
        this.lastError = this.errorMessage(msg.error ?? '云端拒绝注册');
        // Detach before closing so an abnormal close cannot retry rejected credentials.
        // Never echo untrusted text into the size-limited WebSocket close frame.
        this.disconnectSocket(1008);
        return;
      }
      this.state = 'connected';
      this.retryAttempt = 0;
      this.lastError = undefined;
      this.lastConnectedAt = new Date().toISOString();
      this.cloudNodeName = msg.cloudNode?.name;
      return;
    }

    if (msg.type === 'remote.exec_tool') {
      try {
        const res = msg.toolName === browserRelay
          ? await this.relayBrowser(msg, signal, browserScope)
          : await this.executeTool(msg, signal);
        signal.throwIfAborted();
        const ack: WsControlMessage = {
          type: 'remote.ack',
          requestId: msg.requestId,
          ok: true,
          result: res,
        };
        if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(ack));
      } catch (err) {
        const ack: WsControlMessage = {
          type: 'remote.ack',
          requestId: msg.requestId,
          ok: false,
          error: this.errorMessage(err),
        };
        if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(ack));
      }
      return;
    }

    if (msg.type === 'remote.fs_list') {
      try {
        const root = msg.workspaceDir?.trim()
          ? path.resolve(msg.workspaceDir.trim())
          : this.defaultWorkspacesRoot;
        await fs.mkdir(root, { recursive: true });
        const files: Array<{ path: string; size: number; modifiedAt: string }> = [];
        const walk = async (dir: string, depth: number) => {
          if (depth > 4 || files.length >= 200) return;
          const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
          for (const e of entries) {
            if (files.length >= 200) break;
            if (IGNORED_FS.has(e.name)) continue;
            const full = path.join(dir, e.name);
            if (e.isDirectory()) {
              await walk(full, depth + 1);
            } else if (e.isFile()) {
              const st = await fs.stat(full).catch(() => null);
              if (st) {
                files.push({
                  path: path.relative(root, full).split(path.sep).join('/'),
                  size: st.size,
                  modifiedAt: st.mtime.toISOString(),
                });
              }
            }
          }
        };
        await walk(root, 1);
        const ack: WsControlMessage = {
          type: 'remote.ack',
          requestId: msg.requestId,
          ok: true,
          result: { workspaceDir: root, files: files.sort((a, b) => a.path.localeCompare(b.path)) },
        };
        if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(ack));
      } catch (err) {
        const ack: WsControlMessage = {
          type: 'remote.ack',
          requestId: msg.requestId,
          ok: false,
          error: this.errorMessage(err),
        };
        if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(ack));
      }
      return;
    }

    if (msg.type === 'remote.fs_read') {
      try {
        const root = msg.workspaceDir?.trim()
          ? path.resolve(msg.workspaceDir.trim())
          : this.defaultWorkspacesRoot;
        const abs = await safeResolveReal(root, msg.relPath);
        const content = await fs.readFile(abs, 'utf8');
        const ack: WsControlMessage = {
          type: 'remote.ack',
          requestId: msg.requestId,
          ok: true,
          result: { path: msg.relPath, content: content.slice(0, 100_000) },
        };
        if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(ack));
      } catch (err) {
        const ack: WsControlMessage = {
          type: 'remote.ack',
          requestId: msg.requestId,
          ok: false,
          error: this.errorMessage(err),
        };
        if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(ack));
      }
      return;
    }

    if (msg.type === 'remote.verify_files') {
      try {
        const result = await runConsumerAcceptanceChecks({
          workspaceDir: msg.workspaceDir, modifiedFiles: msg.modifiedFiles,
          deletedFiles: msg.deletedFiles, expectedDigests: new Map(msg.expectedDigests),
        });
        if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify({
          type: 'remote.ack', requestId: msg.requestId, ok: true, result,
        }));
      } catch (err) {
        if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify({
          type: 'remote.ack', requestId: msg.requestId, ok: false, error: this.errorMessage(err),
        }));
      }
      return;
    }

    if (msg.type === 'remote.list_sessions') {
      try {
        const sessions = this.sessionHandlers ? this.sessionHandlers.listSessions() : [];
        const ack: WsControlMessage = {
          type: 'remote.ack',
          requestId: msg.requestId,
          ok: true,
          result: { sessions },
        };
        if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(ack));
      } catch (err) {
        const ack: WsControlMessage = {
          type: 'remote.ack',
          requestId: msg.requestId,
          ok: false,
          error: this.errorMessage(err),
        };
        if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(ack));
      }
      return;
    }

    if (msg.type === 'remote.export_session' || msg.type === 'remote.session_context') {
      try {
        if (!this.sessionHandlers) throw new Error('当前节点未启用会话导出');
        const handler = msg.type === 'remote.session_context' ? this.sessionHandlers.sessionContext :
          this.sessionHandlers.exportSession;
        if (!handler) throw new Error('当前节点未启用远程续聊');
        const bundle = await handler(msg.sessionId);
        const ack: WsControlMessage = {
          type: 'remote.ack',
          requestId: msg.requestId,
          ok: true,
          result: { bundle },
        };
        if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(ack));
      } catch (err) {
        const ack: WsControlMessage = {
          type: 'remote.ack',
          requestId: msg.requestId,
          ok: false,
          error: this.errorMessage(err),
        };
        if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(ack));
      }
    }
  }
}
