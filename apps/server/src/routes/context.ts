import type { Hono } from 'hono';
import type { WebSocket } from 'ws';
import type { RuntimeNodeInfo } from '@harness/protocol';
import type { Microkernel } from '@harness/kernel';
import type { ModelClient, SecretVault } from '@harness/provider';
import type { BootstrapEngine } from '@harness/bootstrap';
import type { RuntimeHookRegistry } from '@harness/runtime';
import type { ApprovalBroker } from '../approval.js';
import type { InteractionBroker } from '../interaction.js';
import type { ActiveRunManager } from '../run-manager.js';
import type { HarnessStore, ChatSession } from '../store.js';
import type { PluginCenter } from '../plugin-center.js';
import type { McpManager } from '../mcp-manager.js';
import type { CronScheduler } from '../scheduler.js';
import type { ToolWorkshopManager } from '../tool-manager.js';
import type { BranchStagingManager } from '../plugins/branch-staging.js';
import type { AsyncTaskCoordinator } from '../plugins/async-tasks.js';
import type { TraceCrystallizerManager } from '../plugins/trace-crystallizer.js';
import type { AcceptanceContractManager } from '../plugins/acceptance-contract.js';
import type { PluginBundleManager } from '../plugin-bundle.js';
import type { CloudLinkClient } from '../cloud-link.js';
import type { ServerConfig, SessionTransferBundle } from '../app.js';

export interface StoredCloudLinkSetting {
  enabled: boolean;
  cloudUrl: string;
  encryptedToken?: string;
  deviceName?: string;
}

export interface ConnectedLocalNode {
  info: RuntimeNodeInfo;
  ws: WebSocket;
  pendingRequests: Map<string, { resolve: (val: unknown) => void; reject: (err: Error) => void }>;
}

export type LocalNodeDispatchPayload =
  | Omit<Extract<import('@harness/protocol').WsControlMessage, { type: 'remote.verify_files' }>, 'requestId'>
  | {
      type: 'remote.exec_tool';
      sessionId: string;
      toolName: string;
      args: Record<string, unknown>;
      workspaceDir?: string;
    }
  | {
      type: 'remote.fs_list';
      workspaceDir?: string;
    }
  | {
      type: 'remote.fs_read';
      relPath: string;
      workspaceDir?: string;
    }
  | {
      type: 'remote.list_sessions';
    }
  | {
      type: 'remote.session_context';
      sessionId: string;
    }
  | {
      type: 'remote.export_session';
      sessionId: string;
    };

export interface ServerRouteContext {
  readonly config: ServerConfig;
  readonly extraOrigins: string[];
  readonly kernel: Microkernel;
  readonly runtimeHooks: RuntimeHookRegistry;
  readonly bootstrap: BootstrapEngine;
  readonly pluginCenter: PluginCenter;
  readonly mcpManager: McpManager;
  readonly scheduler: CronScheduler;
  readonly toolManager: ToolWorkshopManager;
  readonly branchManager: BranchStagingManager;
  readonly asyncCoordinator: AsyncTaskCoordinator;
  readonly crystallizer: TraceCrystallizerManager;
  readonly acceptanceContract: AcceptanceContractManager;
  readonly pluginBundleManager: PluginBundleManager;
  readonly cloudLink: CloudLinkClient;
  readonly approvalBroker: ApprovalBroker;
  readonly interactionBroker: InteractionBroker;
  readonly runManager: ActiveRunManager;
  readonly store: HarnessStore;
  readonly vault: SecretVault;
  readonly localNodes: Map<string, ConnectedLocalNode>;
  getSelfNodeInfo(): RuntimeNodeInfo;
  getDefaultWorkspacesRoot(): string;
  isValidAuthToken(candidate?: string | null): boolean;
  dispatchToLocalNode<T>(nodeId: string, payload: LocalNodeDispatchPayload, timeoutMs?: number): Promise<T>;
  buildRemoteToolExecutor(
    session: ChatSession,
  ): ReturnType<import('../app-local-nodes.js').LocalNodeConnections['buildRemoteToolExecutor']>;
  exportSessionBundle(sessionId: string): Promise<SessionTransferBundle>;
  importSessionBundle(
    bundle: SessionTransferBundle,
    titleSuffix?: string,
  ): Promise<{
    session: ChatSession;
    fileCount: number;
    messageCount: number;
    importedToolCount: number;
    workspaceVerified: boolean;
    transferMode: 'workspace_copy';
  }>;
  resolveModelClient(providerId?: string | null, modelOverride?: string | null, effort?: string): ModelClient;
}

export type RouteRegistrar = (app: Hono, ctx: ServerRouteContext) => void;

export const IGNORED_FS = new Set(['.git', 'node_modules', 'dist', '.cache']);
