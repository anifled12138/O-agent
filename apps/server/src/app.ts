import os from 'node:os';
import { promises as fs } from 'node:fs';
import type { Hono } from 'hono';
import type { WebSocket } from 'ws';
import type { CapabilityContract, RuntimeNodeInfo } from '@harness/protocol';
import type { ChatSession } from './store.js';
import { stopModelCatalogRefresh } from '@harness/provider';
import { ServerBootstrap, type ServerConfig } from './app-bootstrap.js';
import { createHttpApp } from './app-middleware.js';
import { LocalNodeConnections } from './app-local-nodes.js';
import { exportSessionBundle, importSessionBundle, type SessionTransferBundle } from './app-session-transfer.js';

export type { CapabilityContract, ServerConfig, SessionTransferBundle };

export class HarnessServerApp extends ServerBootstrap {
  readonly app: Hono;
  private readonly nodes: LocalNodeConnections;

  constructor(config: ServerConfig) {
    super(config);
    this.nodes = new LocalNodeConnections(config, () => this.getSelfNodeInfo());
    this.app = createHttpApp({
      config,
      kernel: this.kernel,
      runtimeHooks: this.runtimeHooks,
      bootstrap: this.bootstrap,
      pluginCenter: this.pluginCenter,
      mcpManager: this.mcpManager,
      scheduler: this.scheduler,
      toolManager: this.toolManager,
      branchManager: this.branchManager,
      asyncCoordinator: this.asyncCoordinator,
      crystallizer: this.crystallizer,
      acceptanceContract: this.acceptanceContract,
      pluginBundleManager: this.pluginBundleManager,
      cloudLink: this.cloudLink,
      approvalBroker: this.approvalBroker,
      interactionBroker: this.interactionBroker,
      runManager: this.runManager,
      store: this.store,
      vault: this.vault,
      localNodes: this.nodes.localNodes,
      getSelfNodeInfo: () => this.getSelfNodeInfo(),
      getDefaultWorkspacesRoot: () => this.getDefaultWorkspacesRoot(),
      dispatchToLocalNode: (nodeId, payload, timeoutMs) => this.nodes.dispatchToLocalNode(nodeId, payload, timeoutMs),
      buildRemoteToolExecutor: (session) => this.buildRemoteToolExecutor(session),
      exportSessionBundle: (sessionId) => this.exportSessionBundle(sessionId),
      importSessionBundle: (bundle, titleSuffix) => this.importSessionBundle(bundle, titleSuffix),
      resolveModelClient: (providerId, modelOverride, effort) =>
        this.resolveModelClient(providerId, modelOverride, effort),
    });
  }

  async init(options?: { readOnly?: boolean; resumeInbox?: boolean }): Promise<void> {
    await this.initialize(options);
  }

  getSelfNodeInfo(): RuntimeNodeInfo {
    const activeIds = this.runManager.getActiveSessionIds();
    return {
      nodeId: this.config.runtimeId,
      name: this.config.runtimeName,
      kind: this.config.runtimeKind,
      os: `${os.platform()} ${os.release()}`,
      arch: os.arch(),
      status: activeIds.length > 0 ? 'busy' : 'online',
      workspaceRoot: this.getDefaultWorkspacesRoot(),
      activeTaskIds: activeIds,
      capabilityEpoch: this.kernel.currentEpoch,
      lastHeartbeatAt: new Date().toISOString(),
    };
  }

  async shutdown(): Promise<void> {
    stopModelCatalogRefresh();
    this.scheduler.stop();
    this.cloudLink.stop();
    this.nodes.close();
    await Promise.all([this.runManager.shutdown(), this.asyncCoordinator.disposeAll()]);
    await this.kernel.shutdown();
    this.store.close();
    if (this.ephemeralPluginsDir) {
      await fs.rm(this.ephemeralPluginsDir, { recursive: true, force: true });
    }
  }

  handleLocalNodeSocket(ws: WebSocket): void {
    this.nodes.handleLocalNodeSocket(ws);
  }

  protected buildRemoteToolExecutor(session: ChatSession) {
    return this.nodes.buildRemoteToolExecutor(session);
  }

  async exportSessionBundle(sessionId: string): Promise<SessionTransferBundle> {
    return exportSessionBundle(this, sessionId);
  }

  async importSessionBundle(bundle: SessionTransferBundle, titleSuffix?: string) {
    return importSessionBundle(this, bundle, titleSuffix);
  }

  public resolveModelClientForCli(providerId?: string | null, modelOverride?: string | null) {
    return this.resolveModelClient(providerId, modelOverride);
  }
}
