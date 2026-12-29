import path from 'node:path';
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
  lastError?: string;
}

const IGNORED_FS = new Set(['.git', 'node_modules', 'dist', '.cache']);

export function normalizeCloudHttpUrl(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/, '');
  if (!trimmed) return '';
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  if (/^wss?:\/\//i.test(trimmed)) {
    return trimmed.replace(/^wss:/i, 'https:').replace(/^ws:/i, 'http:').replace(/\/ws\/node$/i, '');
  }
  return `http://${trimmed}`;
}

export function httpUrlToNodeWsUrl(httpUrl: string): string {
  const clean = normalizeCloudHttpUrl(httpUrl);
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
  private ws: WebSocket | null = null;
  private state: CloudLinkStatus['state'] = 'disconnected';
  private cloudNodeName?: string;
  private lastConnectedAt?: string;
  private lastError?: string;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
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
    },
  ) {
    this.config = { ...initialConfig, cloudUrl: normalizeCloudHttpUrl(initialConfig.cloudUrl) };
  }

  getConfig(): CloudLinkConfig {
    return { ...this.config };
  }

  getStatus(): CloudLinkStatus {
    return {
      enabled: this.config.enabled,
      cloudUrl: this.config.cloudUrl,
      hasToken: Boolean(this.config.token),
      deviceName: this.config.deviceName || this.getSelfNodeInfo().name,
      state: this.state,
      cloudNodeName: this.cloudNodeName,
      lastConnectedAt: this.lastConnectedAt,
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

  private disconnectSocket(): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    if (this.ws) {
      const sock = this.ws;
      this.ws = null;
      try {
        sock.removeAllListeners();
        sock.on('error', () => {
          // Suppress errors emitted while tearing down connecting sockets
        });
        if (sock.readyState === WebSocket.CONNECTING) {
          sock.terminate();
        } else {
          sock.close();
        }
      } catch {
        // ignore
      }
    }
  }

  private scheduleReconnect(): void {
    if (this.disposed || !this.config.enabled || !this.config.cloudUrl) return;
    if (this.reconnectTimer) return;
    const delays = [2000, 4000, 8000, 15000];
    const delay = delays[Math.min(this.retryAttempt, delays.length - 1)];
    this.retryAttempt += 1;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connectNow();
    }, delay);
  }

  private connectNow(): void {
    if (this.disposed || !this.config.enabled || !this.config.cloudUrl) return;
    this.disconnectSocket();
    this.state = 'connecting';
    this.lastError = undefined;

    const wsUrl = httpUrlToNodeWsUrl(this.config.cloudUrl);
    let socket: WebSocket;
    try {
      socket = new WebSocket(wsUrl);
    } catch (err) {
      this.state = 'error';
      this.lastError = err instanceof Error ? err.message : String(err);
      this.scheduleReconnect();
      return;
    }
    this.ws = socket;

    socket.on('open', () => {
      const selfInfo = this.getSelfNodeInfo();
      const node: RuntimeNodeInfo = {
        sessionTransfer: true,
        ...selfInfo,
        name: this.config.deviceName || selfInfo.name,
        kind: 'local',
      };
      const regMsg: WsControlMessage = {
        type: 'node.register',
        token: this.config.token,
        node,
      };
      socket.send(JSON.stringify(regMsg));
    });

    socket.on('message', (raw) => {
      let msg: WsControlMessage;
      try {
        msg = JSON.parse(raw.toString('utf8')) as WsControlMessage;
      } catch {
        return;
      }
      void this.handleMessage(socket, msg);
    });

    socket.on('error', (err) => {
      this.state = 'error';
      this.lastError = err instanceof Error ? err.message : String(err);
    });

    socket.on('close', (code, reasonBuf) => {
      if (this.ws !== socket) return;
      this.ws = null;
      if (this.heartbeatTimer) {
        clearInterval(this.heartbeatTimer);
        this.heartbeatTimer = null;
      }
      if (code === 1008) {
        this.state = 'error';
        this.lastError = `认证失败（Token 不匹配）: ${reasonBuf.toString('utf8') || 'Unauthorized'}`;
        return; // Don't loop aggressively on bad token
      }
      if (this.state !== 'error') {
        this.state = 'disconnected';
      }
      this.scheduleReconnect();
    });
  }

  private async handleMessage(socket: WebSocket, msg: WsControlMessage): Promise<void> {
    if (msg.type === 'node.registered') {
      if (!msg.ok) {
        this.state = 'error';
        this.lastError = msg.error ?? '云端拒绝注册';
        socket.close(1008, this.lastError);
        return;
      }
      this.state = 'connected';
      this.retryAttempt = 0;
      this.lastError = undefined;
      this.lastConnectedAt = new Date().toISOString();
      this.cloudNodeName = msg.cloudNode?.name;

      if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = setInterval(() => {
        if (socket.readyState !== WebSocket.OPEN) return;
        const info = this.getSelfNodeInfo();
        const hb: WsControlMessage = {
          type: 'node.heartbeat',
          nodeId: info.nodeId,
          activeTaskIds: info.activeTaskIds,
          capabilityEpoch: info.capabilityEpoch,
          timestamp: new Date().toISOString(),
        };
        socket.send(JSON.stringify(hb));
      }, 15_000);
      return;
    }

    if (msg.type === 'remote.exec_tool') {
      const wsDir = msg.workspaceDir?.trim()
        ? path.resolve(msg.workspaceDir.trim())
        : path.join(this.defaultWorkspacesRoot, `remote_${msg.sessionId}`);
      await fs.mkdir(wsDir, { recursive: true }).catch(() => {});
      const lease = this.kernel.acquireLease();
      try {
        const res = await lease.invoke(msg.toolName, msg.args, {
          taskId: msg.sessionId,
          nodeId: this.getSelfNodeInfo().nodeId,
          toolCallId: msg.requestId,
          workspaceDir: wsDir,
          runtimeId: this.kernel.runtimeId,
        });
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
          error: err instanceof Error ? err.message : String(err),
        };
        if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(ack));
      } finally {
        await lease.release();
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
          error: err instanceof Error ? err.message : String(err),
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
          error: err instanceof Error ? err.message : String(err),
        };
        if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(ack));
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
          error: err instanceof Error ? err.message : String(err),
        };
        if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(ack));
      }
      return;
    }

    if (msg.type === 'remote.export_session') {
      try {
        if (!this.sessionHandlers) throw new Error('当前节点未启用会话导出');
        const bundle = await this.sessionHandlers.exportSession(msg.sessionId);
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
          error: err instanceof Error ? err.message : String(err),
        };
        if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(ack));
      }
    }
  }
}
