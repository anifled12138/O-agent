import type { WebSocket } from 'ws';
import { newId, type RuntimeNodeInfo, type WsControlMessage } from '@harness/protocol';
import type { ChatSession } from './store.js';
import type { ServerConfig } from './app-bootstrap.js';
import { isValidAuthToken } from './app-middleware.js';
import type { ConnectedLocalNode, LocalNodeDispatchPayload } from './routes/index.js';

export class LocalNodeConnections {
  readonly localNodes = new Map<string, ConnectedLocalNode>();

  constructor(private readonly config: ServerConfig, private readonly getSelfNodeInfo: () => RuntimeNodeInfo) {}

  close() {
    for (const [, entry] of this.localNodes.entries()) {
      for (const [, p] of entry.pendingRequests) {
        p.reject(new Error('服务正在关闭'));
      }
      entry.pendingRequests.clear();
      try {
        entry.ws.close();
      } catch (error) {
        console.warn('Could not close local node', error);
      }
    }
    this.localNodes.clear();
  }

  handleLocalNodeSocket(ws: WebSocket): void {
    let registeredNodeId: string | null = null;
    ws.on('error', error => console.warn('Local node socket error', error));
    const authTimer = setTimeout(() => {
      if (!registeredNodeId) {
        try {
          ws.close(1008, 'Registration timeout');
        } catch (error) {
          console.warn('Could not close local node', error);
        }
      }
    }, 10_000);
    authTimer.unref?.();

    ws.on('message', (raw) => {
      let msg: WsControlMessage;
      try {
        msg = JSON.parse(raw.toString('utf8')) as WsControlMessage;
      } catch {
        return;
      }
      if (msg.type === 'node.register') {
        if (!isValidAuthToken(this.config, msg.token)) {
          ws.send(JSON.stringify({ type: 'node.registered', ok: false, error: 'Unauthorized' }));
          ws.close(1008, 'Unauthorized');
          return;
        }
        clearTimeout(authTimer);
        registeredNodeId = msg.node.nodeId;
        const prev = this.localNodes.get(registeredNodeId);
        if (prev && prev.ws !== ws) {
          for (const [, p] of prev.pendingRequests) {
            p.reject(new Error('设备已重新连接，旧请求已取消'));
          }
          prev.pendingRequests.clear();
          try {
            prev.ws.close(1000, 'Replaced by newer connection');
          } catch (error) {
            console.warn('Could not close local node', error);
          }
        }
        this.localNodes.set(registeredNodeId, {
          info: { ...msg.node, status: 'online', lastHeartbeatAt: new Date().toISOString() },
          ws,
          pendingRequests: new Map(),
        });
        ws.send(JSON.stringify({ type: 'node.registered', ok: true, cloudNode: this.getSelfNodeInfo() }));
        return;
      }
      if (!registeredNodeId) return;
      const entry = this.localNodes.get(registeredNodeId);
      if (!entry) return;
      if (msg.type === 'node.heartbeat') {
        entry.info.activeTaskIds = msg.activeTaskIds;
        entry.info.capabilityEpoch = msg.capabilityEpoch;
        entry.info.status = msg.activeTaskIds.length > 0 ? 'busy' : 'online';
        entry.info.lastHeartbeatAt = msg.timestamp;
      } else if (msg.type === 'remote.ack') {
        const pending = entry.pendingRequests.get(msg.requestId);
        if (pending) {
          entry.pendingRequests.delete(msg.requestId);
          if (msg.ok) pending.resolve(msg.result);
          else pending.reject(new Error(msg.error ?? 'Remote action failed'));
        }
      }
    });

    ws.on('close', () => {
      if (registeredNodeId) {
        const entry = this.localNodes.get(registeredNodeId);
        if (entry && entry.ws === ws) {
          entry.info.status = 'offline';
          for (const [, p] of entry.pendingRequests) {
            p.reject(new Error('远程本地设备已断开连接'));
          }
          entry.pendingRequests.clear();
        }
      }
    });
  }

  dispatchToLocalNode<T>(
    nodeId: string,
    payload: LocalNodeDispatchPayload,
    timeoutMs = 30_000,
  ): Promise<T> {
    const entry = this.localNodes.get(nodeId);
    if (!entry || entry.info.status === 'offline' || entry.ws.readyState !== 1) {
      return Promise.reject(new Error(`目标设备 "${nodeId}" 当前离线，请确认本地桌面端已连接云端`));
    }
    if (
      entry.info.sessionTransfer !== true &&
      (payload.type === 'remote.list_sessions' || payload.type === 'remote.export_session' ||
        payload.type === 'remote.session_context')
    ) {
      return Promise.reject(new Error('该节点不支持会话复制，请连接新版桌面端'));
    }
    const requestId = newId('req');
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        entry.pendingRequests.delete(requestId);
        reject(new Error(`远程设备执行超时 (${timeoutMs}ms)`));
      }, timeoutMs);
      entry.pendingRequests.set(requestId, {
        resolve: (val) => {
          clearTimeout(timer);
          resolve(val as T);
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        },
      });
      entry.ws.send(JSON.stringify({ ...payload, requestId }));
    });
  }

  buildRemoteToolExecutor(session: ChatSession) {
    if (session.executionNodeId === this.config.runtimeId) return undefined;
    const execute = async (toolName: string, args: Record<string, unknown>) => {
      return this.dispatchToLocalNode<{ output: unknown; summary?: string }>(
        session.executionNodeId,
        {
          type: 'remote.exec_tool',
          sessionId: session.id,
          toolName,
          args,
          workspaceDir: session.workspaceDir,
        },
        60_000,
      );
    };
    return Object.assign(execute, {
      verifyFiles: async (input: import('@harness/runtime').ConsumerAcceptanceInput) => {
        if (!this.localNodes.get(session.executionNodeId)?.info.sessionContext)
          throw new Error('请更新执行设备以支持远程文件验收');
        return this.dispatchToLocalNode<import('@harness/runtime').DeliveryEvidence>(session.executionNodeId, {
          type: 'remote.verify_files', workspaceDir: session.workspaceDir,
          modifiedFiles: [...input.modifiedFiles], deletedFiles: [...input.deletedFiles ?? []],
          expectedDigests: [...input.expectedDigests ?? []],
        });
      },
    });
  }
}
