import { VisionModels } from './plugins/vision-model.js';
import type { BrowserSessions } from './plugins/browser.js';
import { timingSafeEqual } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { promises as fs } from 'node:fs';
import { Hono } from 'hono';
import { cors } from 'hono/cors';
import { streamSSE } from 'hono/streaming';
import { serveStatic } from '@hono/node-server/serve-static';
import type { WebSocket } from 'ws';
import {
  newId,
  type CapabilityContract,
  type MessageAttachment,
  type PermissionManifest,
  type RecoveryPolicyId,
  type RuntimeNodeInfo,
  type WsControlMessage,
} from '@harness/protocol';
import {
  Microkernel,
  safeResolveReal,
  type TerminalSandboxMode,
  type WebFetchMode,
  type WebSearchProviderKind,
} from '@harness/kernel';
import {
  createModelClient, probeCapabilities,
  fetchProviderModels, allowsEffort, defaultWindow, keyOptional, catalog, type ModelLimits,
  inferModelDefaults,
  SecretVault,
  type ModelOption,
  type ProviderConfig,
} from '@harness/provider';
import { BootstrapEngine } from '@harness/bootstrap';
import { captureWorkspaceSnapshot, restoreWorkspaceSnapshot } from '@harness/dag';
import { SteeringQueue, RuntimeHookRegistry, normalizeRunBudget } from '@harness/runtime';
import {
  ApprovalBroker,
  type ApprovalDecision,
  type PermissionProfile,
} from './approval.js';
import { compactSessionContext, estimateSessionContextTokens } from './compaction.js';
import {
  computeStepInvalidationClosure,
  prepareSurgicalStepRewrite,
} from './step-graph.js';
import {
  HarnessStore,
  type ChatSession,
  type ExperienceNote,
  type StoredCustomTool,
  type StoredMessage,
} from './store.js';
import { runIsolatedSubagentTurn, runRealAgentTurn, type StreamEvent } from './agent-runner.js';
import { AsyncTaskCoordinator } from './plugins/async-tasks.js';
import { TraceCrystallizerManager } from './plugins/trace-crystallizer.js';
import { AcceptanceContractManager } from './plugins/acceptance-contract.js';
import { PluginBundleManager, type PortablePluginBundlePackage } from './plugin-bundle.js';
import { ToolWorkshopManager, type ToolAssertion } from './tool-manager.js';
import { PluginCenter } from './plugin-center.js';
import { McpManager, type McpServerConfigInput } from './mcp-manager.js';
import { CronScheduler } from './scheduler.js';
import { loadWorkspaceProjectContext } from './workspace-context.js';
import {
  exportDeclarativeProfile,
  importDeclarativeProfile,
  type DeclarativeOAgentProfile,
} from './profile.js';
import { InteractionBroker } from './interaction.js';
import { ActiveRunManager } from './run-manager.js';
import { CloudLinkClient, normalizeCloudHttpUrl, type CloudLinkConfig } from './cloud-link.js';
import { inspectRecovery } from './recovery-evidence.js';
import { reconstructContextForRecovery } from './plugins/workspace-attribution.js';
import { BranchStagingManager } from './plugins/branch-staging.js';
import { computeWorkspaceHash } from './plugins/failure-immunity.js';

export interface SessionTransferBundle {
  bundleVersion: 3;
  mode: 'workspace_copy';
  sourceNodeId: string;
  sourceNodeName: string;
  exportedAt: string;
  session: Pick<
    ChatSession,
    'title' | 'planSteps' | 'permissionProfile' | 'compactedSummary' | 'model'
  >;
  messages: StoredMessage[];
  workspaceTreeHash: string;
  workspaceFiles: Record<string, string>;
  customTools: StoredCustomTool[];
  notes: ExperienceNote[];
}

interface StoredCloudLinkSetting {
  enabled: boolean;
  cloudUrl: string;
  encryptedToken?: string;
  deviceName?: string;
}

export interface ServerConfig {
  dataDir: string;
  webDistDir?: string;
  runtimeId: string;
  runtimeName: string;
  runtimeKind: 'cloud' | 'local';
  authToken?: string;
  masterSecret: string;
  fallbackMasterSecrets?: string[];
}

interface ConnectedLocalNode {
  info: RuntimeNodeInfo;
  ws: WebSocket;
  pendingRequests: Map<string, { resolve: (val: unknown) => void; reject: (err: Error) => void }>;
}

const IGNORED_FS = new Set(['.git', 'node_modules', 'dist', '.cache']);

/**
 * Real, Clean, Production-Ready O-Agent Server:
 * - Real streaming LLM chat sessions (DeepSeek / OpenAI / Anthropic / OpenAI-compatible)
 * - Real workspace file tools, command execution, workspace file browser & checkpoint rewind
 * - Real live self-bootstrapping tools (create_tool -> L1 -> L2 -> L3)
 * - Real Experience Notes (Wiki) & Cloud <-> Local seamless session handoff
 */
export class HarnessServerApp {
  public readonly app: Hono;
  public readonly kernel: Microkernel;
  public readonly runtimeHooks: RuntimeHookRegistry;
  public readonly bootstrap: BootstrapEngine;
  public readonly pluginCenter: PluginCenter;
  public readonly mcpManager: McpManager;
  public readonly scheduler: CronScheduler;
  public readonly toolManager: ToolWorkshopManager;
  public readonly branchManager: BranchStagingManager;
  public readonly asyncCoordinator: AsyncTaskCoordinator;
  public readonly crystallizer: TraceCrystallizerManager;
  public readonly acceptanceContract: AcceptanceContractManager;
  public readonly pluginBundleManager: PluginBundleManager;
  public readonly cloudLink: CloudLinkClient;
  public readonly approvalBroker: ApprovalBroker;
  public readonly interactionBroker: InteractionBroker;
  public readonly runManager: ActiveRunManager;
  public readonly store: HarnessStore;
  public readonly vault: SecretVault;

  private readonly localNodes = new Map<string, ConnectedLocalNode>();

  constructor(public readonly config: ServerConfig) {
    this.vault = new SecretVault(config.masterSecret, config.fallbackMasterSecrets ?? []);
    this.store = new HarnessStore(
      config.dataDir === ':memory:' ? ':memory:' : path.join(config.dataDir, 'harness.db'),
    );
    this.kernel = new Microkernel(config.runtimeId, this.store.createEventJournal());
    this.runtimeHooks = new RuntimeHookRegistry(({ sessionId, ...payload }) => {
      this.kernel.events.append({ taskId: sessionId, kind: 'run.hook_failed', payload });
    });
    this.bootstrap = new BootstrapEngine(this.kernel);
    this.mcpManager = new McpManager(this.kernel, this.store, this.vault);
    this.toolManager = new ToolWorkshopManager(
      this.kernel,
      this.bootstrap,
      this.store,
      path.join(this.getDefaultWorkspacesRoot(), '_tool_sandbox'),
      this.vault,
    );
    const savedLink = this.store.getSetting<StoredCloudLinkSetting | null>('cloud_link_config', null);
    const initialLink: CloudLinkConfig = {
      enabled: Boolean(savedLink?.enabled),
      cloudUrl: savedLink?.cloudUrl ?? '',
      token: savedLink?.encryptedToken ? this.vault.decrypt(savedLink.encryptedToken) : '',
      deviceName: savedLink?.deviceName || config.runtimeName,
    };
    this.cloudLink = new CloudLinkClient(
      initialLink,
      () => this.getSelfNodeInfo(),
      this.kernel,
      this.getDefaultWorkspacesRoot(),
      {
        listSessions: () => this.store.listSessions(),
        exportSession: (sid) => this.exportSessionBundle(sid),
      },
    );
    this.approvalBroker = new ApprovalBroker();
    this.interactionBroker = new InteractionBroker();
    this.runManager = new ActiveRunManager(new SteeringQueue(this.store.async.steeringInbox()));
    this.scheduler = new CronScheduler(this.store, async (job) => {
      let session = job.sessionId ? this.store.getSession(job.sessionId) : undefined;
      if (!session) {
        const sid = newId('sess');
        const wsDir = job.workspaceDir
          ? path.resolve(job.workspaceDir)
          : path.join(this.getDefaultWorkspacesRoot(), sid);
        await fs.mkdir(wsDir, { recursive: true });
        const now = new Date().toISOString();
        const defaultProv = this.store.listProviders()[0];
        session = {
          id: sid,
          title: `[定时] ${job.name}`,
          providerId: job.providerId ?? defaultProv?.id ?? null,
          model: job.model ?? defaultProv?.model ?? null,
          executionNodeId: this.config.runtimeId,
          workspaceDir: wsDir,
          permissionProfile: 'workspace_auto',
          status: 'idle',
          planSteps: [],
          createdAt: now,
          updatedAt: now,
        };
        this.store.saveSession(session);
      }
      const modelClient = this.resolveModelClient(session.providerId, session.model);
      let finalReply = '';
      let finalRunStatus: import('@harness/protocol').RunStatus | undefined;
      let runError: unknown = null;
      const activeRun = this.runManager.startRun(session.id, async ({ signal, emit }) => {
        try {
          const msg = await runRealAgentTurn({
            session: session!,
            userContent: job.prompt,
            modelClient,
            kernel: this.kernel,
            bootstrap: this.bootstrap,
            toolManager: this.toolManager,
            branchManager: this.branchManager,
            scheduler: this.scheduler,
            approvalBroker: this.approvalBroker,
            interactionBroker: this.interactionBroker,
            interactionEnabled: false, // Unattended scheduled runs never block waiting for interactive UI prompt
            subagentEnabled: this.pluginCenter.isEnabled('core:subagent'),
            bootstrapEnabled: this.pluginCenter.isEnabled('core:bootstrap'),
            uiArtifactsEnabled: this.pluginCenter.isEnabled('core:ui-artifacts'),
            globalDataDir: this.config.dataDir,
            steeringQueue: this.runManager.steeringQueue,
            hooks: this.runtimeHooks,
            store: this.store,
            signal,
            emit: (ev) => {
              if (ev.type === 'approval_required') {
                // Unattended cron jobs auto-deny dangerous/privileged approval gates instead of hanging forever
                this.approvalBroker.resolve(ev.approval.id, 'deny', session!.id);
              }
              emit(ev);
            },
          });
          finalReply = msg.content;
          finalRunStatus = msg.run?.status;
        } catch (err) {
          runError = err;
          throw err;
        }
      });
      await activeRun.promise;
      if (runError) throw runError;
      return {
        sessionId: session.id,
        summary: finalReply || '定时任务已执行完毕',
        runStatus: finalRunStatus,
      };
    });
    this.branchManager = new BranchStagingManager(
      this.kernel,
      this.store,
      this.toolManager,
      this.scheduler,
    );
    this.asyncCoordinator = new AsyncTaskCoordinator(
      this.config.runtimeId,
      this.store,
      this.runManager,
    );
    this.crystallizer = new TraceCrystallizerManager(this.store, this.asyncCoordinator);
    this.acceptanceContract = new AcceptanceContractManager(this.store);
    const pluginsRootDir =
      this.config.dataDir === ':memory:'
        ? path.join(os.tmpdir(), `o-agent-plugins-${this.config.runtimeId}`)
        : path.join(this.config.dataDir, 'plugins');
    this.pluginBundleManager = new PluginBundleManager(this.kernel, this.store, pluginsRootDir);
    this.pluginCenter = new PluginCenter(
      this.kernel,
      this.store,
      this.vault,
      this.runtimeHooks,
      this.branchManager,
      this.asyncCoordinator,
      this.crystallizer,
      this.acceptanceContract,
      config.runtimeKind,
      new VisionModels(this.store,(provider,model)=>this.resolveModelClient(provider,model)),
    );

    // Reactive Wakeup Dispatcher: automatically resumes idle/waiting_async sessions when background tasks finish
    this.asyncCoordinator.setWakeupDispatcher(async (sessionId, notificationPrompt, ids) => {
      const latestSession = this.store.getSession(sessionId);
      if (!latestSession || this.store.runtime.pendingEffects(sessionId).length) return;
      let modelClient;
      try {
        modelClient = this.resolveModelClient(latestSession.providerId, latestSession.model);
      } catch {
        return;
      }
      this.runManager.startRun(sessionId, async ({ signal, emit }) => {
        emit({ type: 'wakeup_triggered', sessionId, summary: notificationPrompt.slice(0, 180) });
        await runRealAgentTurn({
          interactive: true,
          taskMode: 'continue',
          session: latestSession,
          userContent: notificationPrompt,
          inboxIds: ids,
          modelClient,
          kernel: this.kernel,
          bootstrap: this.bootstrap,
          toolManager: this.toolManager,
          branchManager: this.branchManager,
          asyncCoordinator: this.asyncCoordinator,
          scheduler: this.scheduler,
          remoteToolExecutor: this.buildRemoteToolExecutor(latestSession),
          approvalBroker: this.approvalBroker,
          interactionBroker: this.interactionBroker,
          interactionEnabled: this.pluginCenter.isEnabled('core:interaction'),
          subagentEnabled: this.pluginCenter.isEnabled('core:subagent'),
          bootstrapEnabled: this.pluginCenter.isEnabled('core:bootstrap'),
          uiArtifactsEnabled: this.pluginCenter.isEnabled('core:ui-artifacts'),
          globalDataDir: this.config.dataDir,
          steeringQueue: this.runManager.steeringQueue,
          hooks: this.runtimeHooks,
          store: this.store,
          signal,
          emit,
        });
      });
    });

    // Parallel Async Subagent Executor
    this.asyncCoordinator.setSubagentExecutor(async ({ sessionId, role, prompt, history, signal }) => {
      const sess = this.store.getSession(sessionId);
      if (!sess) throw new Error('会话不存在');
      const modelClient = this.resolveModelClient(sess.providerId, sess.model);
      const res = await runIsolatedSubagentTurn({
        role,
        task: prompt,
        session: sess,
        modelClient,
        kernel: this.kernel,
        priorHistory: history,
        remoteToolExecutor: this.buildRemoteToolExecutor(sess),
        signal,
      });
      return {
        reply: res.summary,
        history: res.history,
        toolCalls: res.toolCalls,
      };
    });
    this.runManager.onIdle = id => {
      if (this.store.runtime.pendingEffects(id).length) return;
      if (this.pluginCenter.isEnabled('core:async-tasks')) this.asyncCoordinator.scheduleWakeup(id);
    };
    this.runManager.setFollowUpDispatcher(async (sessionId, content, inboxId) => {
      const latestSession = this.store.getSession(sessionId);
      if (!latestSession || this.store.runtime.pendingEffects(sessionId).length) return;
      const modelClient = this.resolveModelClient(latestSession.providerId, latestSession.model);
      this.runManager.startRun(sessionId, async ({ signal, emit }) => {
        await runRealAgentTurn({
          interactive: true,
          session: latestSession,
          userContent: content,
          inboxIds: [inboxId],
          modelClient,
          kernel: this.kernel,
          bootstrap: this.bootstrap,
          toolManager: this.toolManager,
          branchManager: this.branchManager,
          asyncCoordinator: this.asyncCoordinator,
          scheduler: this.scheduler,
          remoteToolExecutor: this.buildRemoteToolExecutor(latestSession),
          approvalBroker: this.approvalBroker,
          interactionBroker: this.interactionBroker,
          interactionEnabled: this.pluginCenter.isEnabled('core:interaction'),
          subagentEnabled: this.pluginCenter.isEnabled('core:subagent'),
          bootstrapEnabled: this.pluginCenter.isEnabled('core:bootstrap'),
          uiArtifactsEnabled: this.pluginCenter.isEnabled('core:ui-artifacts'),
          globalDataDir: this.config.dataDir,
          steeringQueue: this.runManager.steeringQueue,
          hooks: this.runtimeHooks,
          store: this.store,
          signal,
          emit,
        });
      });
    });
    this.app = new Hono();
    this.setupRoutes();
  }

  async init(options?: { readOnly?: boolean; resumeInbox?: boolean }): Promise<void> {
    if (!options?.readOnly) {
      await this.store.workspace.resumeRewrites();
      this.store.runtime.recoverOrphanedRunsOnBoot(this.config.runtimeId);
      this.store.async.recoverOrphanedTasksOnBoot(this.config.runtimeId);
    }
    await this.pluginCenter.init();
    await this.pluginBundleManager.init();
    await this.mcpManager.init();
    await this.toolManager.hydrateFromStore();
    await this.branchManager.hydrateActiveBranches(!!options?.readOnly);
    if (!options?.readOnly) {
      this.scheduler.start();
      if (this.config.runtimeKind === 'local') {
        this.cloudLink.start();
      }
    }

    // Auto-import API keys from environment variables if user has none configured yet
    if (this.store.listProviders().length === 0) {
      if (process.env.DEEPSEEK_API_KEY) {
        this.store.saveProvider(
          {
            id: 'prov_deepseek_env',
            name: 'DeepSeek Chat',
            kind: 'deepseek',
            baseUrl: 'https://api.deepseek.com/v1',
            model: 'deepseek-chat',
            contextWindow: 128000,
          },
          this.vault.encrypt(process.env.DEEPSEEK_API_KEY),
          true,
        );
      } else if (process.env.OPENAI_API_KEY) {
        this.store.saveProvider(
          {
            id: 'prov_openai_env',
            name: 'OpenAI GPT-4o',
            kind: 'openai',
            baseUrl: 'https://api.openai.com/v1',
            model: 'gpt-4o',
            contextWindow: 128000,
          },
          this.vault.encrypt(process.env.OPENAI_API_KEY),
          true,
        );
      } else if (process.env.ANTHROPIC_API_KEY) {
        this.store.saveProvider(
          {
            id: 'prov_anthropic_env',
            name: 'Claude Sonnet',
            kind: 'anthropic',
            baseUrl: 'https://api.anthropic.com',
            model: 'claude-3-7-sonnet-latest',
            contextWindow: 200000,
          },
          this.vault.encrypt(process.env.ANTHROPIC_API_KEY),
          true,
        );
      }
    }
    if (!options?.readOnly && options?.resumeInbox !== false) {
      for (const id of this.store.async.pendingSessions()) {
        if (!this.store.runtime.getActiveLease(id) && this.store.getSession(id) && !this.store.runtime.pendingEffects(id).length) {
          this.runManager.resumePending(id);
        }
      }
    }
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

  getDefaultWorkspacesRoot(): string {
    return this.config.dataDir === ':memory:'
      ? path.join(os.tmpdir(), 'o-agent-workspaces')
      : path.join(this.config.dataDir, 'workspaces');
  }

  async shutdown(): Promise<void> {
    this.asyncCoordinator.disposeAll();
    this.scheduler.stop();
    this.cloudLink.stop();
    for (const [, entry] of this.localNodes.entries()) {
      for (const [, p] of entry.pendingRequests) {
        p.reject(new Error('服务正在关闭'));
      }
      entry.pendingRequests.clear();
      try {
        entry.ws.close();
      } catch {
        // ignore
      }
    }
    this.localNodes.clear();
    await this.kernel.shutdown();
    this.store.close();
  }

  private isValidAuthToken(candidate?: string | null): boolean {
    if (!this.config.authToken) return true;
    if (!candidate) return false;
    const expected = Buffer.from(this.config.authToken, 'utf8');
    const provided = Buffer.from(candidate, 'utf8');
    if (expected.length !== provided.length) return false;
    return timingSafeEqual(expected, provided);
  }

  handleLocalNodeSocket(ws: WebSocket): void {
    let registeredNodeId: string | null = null;
    ws.on('error', () => {
      // Prevent unhandled ws errors from crashing server
    });
    const authTimer = setTimeout(() => {
      if (!registeredNodeId) {
        try {
          ws.close(1008, 'Registration timeout');
        } catch {
          // ignore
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
        if (!this.isValidAuthToken(msg.token)) {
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
          } catch {
            // ignore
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

  private dispatchToLocalNode<T>(
    nodeId: string,
    payload:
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
          type: 'remote.export_session';
          sessionId: string;
        },
    timeoutMs = 30_000,
  ): Promise<T> {
    const entry = this.localNodes.get(nodeId);
    if (!entry || entry.info.status === 'offline' || entry.ws.readyState !== 1) {
      return Promise.reject(new Error(`目标设备 "${nodeId}" 当前离线，请确认本地桌面端已连接云端`));
    }
    if (entry.info.sessionTransfer !== true && (payload.type === 'remote.list_sessions' || payload.type === 'remote.export_session'))
      return Promise.reject(new Error('该节点不支持会话复制，请连接新版桌面端'));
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

  private buildRemoteToolExecutor(session: ChatSession) {
    if (session.executionNodeId === this.config.runtimeId) return undefined;
    return async (toolName: string, args: Record<string, unknown>) => {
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
  }

  async exportSessionBundle(sessionId: string): Promise<SessionTransferBundle> {
    const session = this.store.getSession(sessionId);
    if (!session) throw new Error('会话不存在');
    this.store.runtime.assertReconciled(sessionId);
    this.store.workspace.assertNoRewrite(sessionId);
    if (session.activeBranchId || this.store.runtime.getActiveLease(sessionId) ||
        this.store.async.listRunningTasks(sessionId).length) throw new Error('请先结束运行、后台任务和探索分支');
    return this.runManager.withIdleSession(sessionId, async () => {
      const snap = await captureWorkspaceSnapshot(session.workspaceDir, true);
      this.store.runtime.assertReconciled(sessionId);
      const latest = this.store.getSession(sessionId);
      if (!latest || latest.activeBranchId || latest.updatedAt !== session.updatedAt ||
          this.store.async.listRunningTasks(sessionId).length || this.store.runtime.getActiveLease(sessionId))
        throw new Error('会话在复制期间发生变更，请重试');
      if (snap.captureStatus !== 'complete') {
        throw new Error(`工作区快照不完整（跳过 ${snap.skipped.length} 项），无法复制工作区`);
      }
      return {
        bundleVersion: 3,
        mode: 'workspace_copy',
        sourceNodeId: this.config.runtimeId,
        sourceNodeName: this.config.runtimeName,
        exportedAt: new Date().toISOString(),
        session: {
          title: session.title,
          planSteps: session.planSteps.map(s => ({...s, checkpointId:undefined})),
          permissionProfile: session.permissionProfile,
          compactedSummary: session.compactedSummary,
          model: session.model,
        },
        messages: this.store.listMessages(session.id).map(m => ({...m, checkpointId:undefined})),
        workspaceTreeHash: snap.workspaceTreeHash,
        workspaceFiles: snap.workspaceSnapshot,
        customTools: this.store.listCustomTools(),
        notes: this.store.listNotes().filter((n) => n.enabled),
      };
    });
  }

  async importSessionBundle(
    bundle: SessionTransferBundle,
    titleSuffix?: string,
  ): Promise<{
    session: ChatSession;
    fileCount: number;
    messageCount: number;
    importedToolCount: number;
    workspaceVerified: boolean;
    transferMode: 'workspace_copy';
  }> {
    if (bundle.bundleVersion !== 3 || bundle.mode !== 'workspace_copy')
      throw new Error('不支持旧版迁移包，请升级源设备并重新导出');
    for (const [rel, val] of Object.entries(bundle.workspaceFiles ?? {})) {
      if (typeof val === 'string' && val.startsWith('cas:')) {
        throw new Error(`远端迁移包包含非便携本机 CAS 引用: ${rel}`);
      }
    }
    const newSessionId = newId('sess');
    const newWsDir = path.join(this.getDefaultWorkspacesRoot(), newSessionId);
    await fs.mkdir(newWsDir, { recursive: true });
    const restored = await restoreWorkspaceSnapshot(
      newWsDir,
      bundle.workspaceFiles ?? {},
      bundle.workspaceTreeHash,
    );

    if (!restored.verified) throw new Error('工作区复制校验失败');
    const defaultProv = this.store.listProviders()[0];
    const now = new Date().toISOString();
    const baseTitle = bundle.session?.title || '接管会话';
    const handedSession: ChatSession = {
      id: newSessionId,
      title: titleSuffix ? `${baseTitle}${titleSuffix}` : baseTitle,
      providerId: defaultProv?.id ?? null,
      model: defaultProv?.model ?? bundle.session?.model ?? null,
      executionNodeId: this.config.runtimeId,
      workspaceDir: newWsDir,
      permissionProfile: bundle.session?.permissionProfile ?? 'workspace_auto',
      compactedSummary: bundle.session?.compactedSummary,
      status: 'idle',
      planSteps: Array.isArray(bundle.session?.planSteps) ? bundle.session.planSteps.map(step => ({ ...step, checkpointId: undefined })) : [],
      createdAt: now,
      updatedAt: now,
    };
    this.store.saveSession(handedSession);

    const msgs = Array.isArray(bundle.messages) ? bundle.messages : [];
    for (const m of msgs) {
      this.store.saveMessage({ ...m, checkpointId: undefined, id: newId('msg'), sessionId: newSessionId });
    }

    // Import any missing portable custom tools so the target node inherits agent capabilities!
    let importedToolCount = 0;
    for (const t of bundle.customTools ?? []) {
      if (!t?.name || !t?.sourceCode) continue;
      if (this.store.getCustomTool(t.name)) continue;
      try {
        await this.toolManager.createTool({
          name: t.name,
          description: t.description,
          sourceCode: t.sourceCode,
          sampleInput: t.sampleInput,
          tier: t.tier === 'L3_RELEASE' ? 'L3_RELEASE' : 'L1_FRAGMENT',
          permissions: t.permissions,
          workspaceDir: newWsDir,
        });
        importedToolCount += 1;
      } catch {
        // Skip tools that fail audit or require host-specific paths
      }
    }

    return {
      session: handedSession,
      fileCount: Object.keys(bundle.workspaceFiles ?? {}).length,
      messageCount: msgs.length,
      importedToolCount,
      workspaceVerified: restored.verified,
      transferMode: 'workspace_copy',
    };
  }

  public resolveModelClientForCli(providerId?: string | null, modelOverride?: string | null) {
    return this.resolveModelClient(providerId, modelOverride);
  }

  private resolveModelClient(providerId?: string | null, modelOverride?: string | null, effort?: string) {
    const providers = this.store.listProviders();
    const picked = (providerId ? providers.find((p) => p.id === providerId) : undefined) ?? providers[0];
    if (!picked) {
      throw new Error('还没有配置大模型 API，请先点击左下角「设置与设备」添加模型密钥。');
    }
    if (!keyOptional(picked.kind,picked.baseUrl) && !picked.encryptedApiKey) {
      throw new Error(`模型 "${picked.name}" 尚未填写 API Key，请在「设置与设备」中补充。`);
    }
    const apiKey = picked.encryptedApiKey ? this.vault.decrypt(picked.encryptedApiKey) : undefined;
    const activeModel = modelOverride?.trim() || picked.model || picked.enabledModels[0];
    const matchedOpt = picked.models.find((m) => m.id === activeModel) ??
      this.store.modelPolicy(picked.kind, picked.baseUrl, {
        ...inferModelDefaults(activeModel), id: activeModel, enabled: true,
        contextWindow: defaultWindow(picked.kind, picked.baseUrl),
      });
    if (effort !== undefined && (!matchedOpt.supportsReasoning || !allowsEffort(matchedOpt.limits, effort))) {
      throw new Error('当前模型不支持该思考强度，请刷新模型列表后重试');
    }
    return createModelClient({
      ...picked,
      model: activeModel,
      contextWindow: matchedOpt?.contextWindow ?? picked.contextWindow,
      supportsVision: matchedOpt.supportsVision,
      maxTokens: matchedOpt.maxTokens,
      compressAt: matchedOpt.compressAt,
      taskTokens: matchedOpt.taskTokens,
      rates: matchedOpt.rates,
      limits: matchedOpt.limits,
      effort: effort ?? matchedOpt.effort,
      apiKey,
    });
  }

  private setupRoutes(): void {
    const extraOrigins = (process.env.HARNESS_CORS_ORIGINS ?? '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    this.app.use(
      '/api/*',
      cors({
        origin: (origin) => {
          if (!origin) return origin;
          if (/^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(origin)) return origin;
          if (extraOrigins.includes(origin)) return origin;
          return '';
        },
        allowMethods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
        allowHeaders: ['Content-Type', 'Authorization'],
      }),
    );

    this.app.use('/api/v2/*', async (c, next) => {
      if (c.req.path === '/api/v2/health') return next();
      if (!this.config.authToken) return next();
      const auth = c.req.header('authorization')?.replace(/^Bearer\s+/i, '').trim();
      const q = c.req.query('token');
      if (!this.isValidAuthToken(auth) && !this.isValidAuthToken(q)) {
        return c.json({ error: 'Unauthorized' }, 401);
      }
      return next();
    });

    // 1. Health
    this.app.get('/api/v2/health', (c) => {
      const mem = process.memoryUsage();
      const authHeader = c.req.header('authorization')?.replace(/^Bearer\s+/i, '').trim();
      const alreadyAuthed = Boolean(this.config.authToken) && this.isValidAuthToken(authHeader);
      return c.json({
        ok: true,
        runtime: this.getSelfNodeInfo(),
        epochSnapshot: this.kernel.getEpochSnapshot(),
        memoryMb: { rss: Math.round(mem.rss / 1024 / 1024), heapUsed: Math.round(mem.heapUsed / 1024 / 1024) },
        hasConfiguredProvider: this.store.listProviders().some((p) => keyOptional(p.kind,p.baseUrl) || p.hasApiKey),
        authRequired: Boolean(this.config.authToken) && !alreadyAuthed,
      });
    });

    // 2. Runtime Nodes & Built-in Cloud Link (Desktop <-> Cloud Tunnel)
    this.app.get('/api/v2/nodes', (c) => {
      return c.json({
        nodes: [this.getSelfNodeInfo(), ...Array.from(this.localNodes.values()).map((n) => n.info)],
      });
    });

    // Cloud -> Remote Local Node: inspect existing local desktop sessions over WS tunnel
    this.app.get('/api/v2/nodes/:nodeId/sessions', async (c) => {
      const nodeId = c.req.param('nodeId');
      if (nodeId === this.config.runtimeId) {
        return c.json({ sessions: this.store.listSessions() });
      }
      try {
        const res = await this.dispatchToLocalNode<{ sessions: ChatSession[] }>(nodeId, {
          type: 'remote.list_sessions',
        });
        return c.json({ sessions: res.sessions ?? [] });
      } catch (err) {
        return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
      }
    });

    // Cloud -> Remote Local Node: pull an existing desktop session into Cloud (as cloud copy or bound remote control)
    this.app.post('/api/v2/nodes/:nodeId/pull-session', async (c) => {
      const nodeId = c.req.param('nodeId');
      const body = (await c.req.json()) as {
        remoteSessionId: string;
        mode?: 'cloud_copy' | 'remote_control';
      };
      if (!body.remoteSessionId) return c.json({ error: '缺少 remoteSessionId' }, 400);
      try {
        const remoteList = await this.dispatchToLocalNode<{ sessions: ChatSession[] }>(nodeId, {
          type: 'remote.list_sessions',
        });
        const origMeta = remoteList.sessions.find((s) => s.id === body.remoteSessionId);
        const exported = await this.dispatchToLocalNode<{ bundle: SessionTransferBundle }>(
          nodeId,
          { type: 'remote.export_session', sessionId: body.remoteSessionId },
          60_000,
        );
        const isRemoteCtrl = body.mode === 'remote_control';
        const imported = await this.importSessionBundle(
          exported.bundle,
          isRemoteCtrl ? '（远程续聊）' : '（来自桌面端）',
        );
        if (isRemoteCtrl) {
          imported.session.executionNodeId = nodeId;
          if (origMeta?.workspaceDir) {
            imported.session.workspaceDir = origMeta.workspaceDir;
          }
          this.store.saveSession(imported.session);
        }
        return c.json({ ok: true, mode: body.mode ?? 'cloud_copy', ...imported });
      } catch (err) {
        return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
      }
    });

    this.app.get('/api/v2/cloud-link', (c) => {
      return c.json({ status: this.cloudLink.getStatus() });
    });

    this.app.put('/api/v2/cloud-link', async (c) => {
      const body = (await c.req.json()) as {
        enabled?: boolean;
        cloudUrl?: string;
        token?: string;
        deviceName?: string;
      };
      const prev = this.cloudLink.getConfig();
      const cloudUrl =
        body.cloudUrl !== undefined ? normalizeCloudHttpUrl(body.cloudUrl) : prev.cloudUrl;
      const enabled = body.enabled !== undefined ? Boolean(body.enabled) : prev.enabled;
      const token = body.token !== undefined ? body.token.trim() : prev.token;
      const deviceName =
        body.deviceName !== undefined ? body.deviceName.trim() || this.config.runtimeName : prev.deviceName;

      if (enabled && !cloudUrl) {
        return c.json({ error: '请先填写云端服务器地址（例如 https://your-cloud-host:8787）' }, 400);
      }

      const stored: StoredCloudLinkSetting = {
        enabled,
        cloudUrl,
        encryptedToken: token ? this.vault.encrypt(token) : undefined,
        deviceName,
      };
      this.store.setSetting('cloud_link_config', stored);
      this.cloudLink.updateConfig({ enabled, cloudUrl, token, deviceName });
      return c.json({ ok: true, status: this.cloudLink.getStatus() });
    });

    this.app.get('/api/v2/cloud-link/remote-sessions', async (c) => {
      const cfg = this.cloudLink.getConfig();
      if (!cfg.cloudUrl) return c.json({ error: '尚未配置云端服务器地址' }, 400);
      try {
        const headers: Record<string, string> = {};
        if (cfg.token) headers.Authorization = `Bearer ${cfg.token}`;
        const res = await fetch(`${cfg.cloudUrl}/api/v2/sessions`, { headers });
        const data = (await res.json().catch(() => ({}))) as { sessions?: ChatSession[]; error?: string };
        if (!res.ok) return c.json({ error: data.error ?? `云端请求失败 (${res.status})` }, 400);
        return c.json({ sessions: data.sessions ?? [] });
      } catch (err) {
        return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
      }
    });

    this.app.post('/api/v2/cloud-link/pull-session', async (c) => {
      const cfg = this.cloudLink.getConfig();
      if (!cfg.cloudUrl) return c.json({ error: '尚未配置云端服务器地址' }, 400);
      const { remoteSessionId } = (await c.req.json()) as { remoteSessionId: string };
      if (!remoteSessionId) return c.json({ error: '缺少 remoteSessionId' }, 400);
      try {
        const headers: Record<string, string> = {};
        if (cfg.token) headers.Authorization = `Bearer ${cfg.token}`;
        const res = await fetch(
          `${cfg.cloudUrl}/api/v2/sessions/${encodeURIComponent(remoteSessionId)}/export-bundle`,
          { headers },
        );
        const data = (await res.json().catch(() => ({}))) as {
          bundle?: SessionTransferBundle;
          error?: string;
        };
        if (!res.ok || !data.bundle) {
          return c.json({ error: data.error ?? `拉取云端会话失败 (${res.status})` }, 400);
        }
        const imported = await this.importSessionBundle(data.bundle, '（来自云端）');
        return c.json({ ok: true, ...imported });
      } catch (err) {
        return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
      }
    });

    // 3. Providers (CRUD + Live Model Fetch + Global Enabled Model Order + Test)
    this.app.get('/api/v2/providers', (c) => {
      return c.json({
        providers: this.store.listProviders().map(({ encryptedApiKey: _hidden, ...rest }) => rest),
        modelOrder: this.store.getSetting<string[]>('enabled_model_order', []),
      });
    });

    this.app.put('/api/v2/models/order', async (c) => {
      const body = (await c.req.json()) as { order: string[] };
      if (!Array.isArray(body.order)) {
        return c.json({ error: 'order 必须是数组' }, 400);
      }
      const clean = Array.from(new Set(body.order.map((x) => String(x).trim()).filter(Boolean)));
      this.store.setSetting('enabled_model_order', clean);
      return c.json({ ok: true, modelOrder: clean });
    });

    this.app.post('/api/v2/providers/fetch-models', async (c) => {
      try {
        const body = (await c.req.json()) as {
          providerId?: string;
          kind?: ProviderConfig['kind'];
          baseUrl?: string;
          apiKey?: string;
          persist?: boolean;
        };
        let kind = body.kind;
        let baseUrl = body.baseUrl;
        let apiKey = body.apiKey?.trim();

        const existing = body.providerId ? this.store.getProvider(body.providerId) : undefined;
        if (body.providerId && !existing) {
          return c.json({ error: '供应商配置不存在' }, 404);
        }
        if (existing) {
          kind = kind ?? existing.kind;
          baseUrl = baseUrl || existing.baseUrl;
          // Only attach stored secret when baseUrl matches the saved provider endpoint (prevents key exfiltration)
          const sameBase =
            baseUrl.trim().replace(/\/+$/, '') === existing.baseUrl.trim().replace(/\/+$/, '');
          if (!apiKey && sameBase && existing.encryptedApiKey) {
            apiKey = this.vault.decrypt(existing.encryptedApiKey);
          }
        }

        if (!kind || !baseUrl) {
          return c.json({ error: '请填写接口类型与 Base URL' }, 400);
        }

        const discovered = new Map<string, ModelLimits>();
        const fetchedIds = await fetchProviderModels({ kind, baseUrl, apiKey, discovered });
        const policy = (m: ModelOption) => this.store.modelPolicy(kind!, baseUrl!, m, discovered.get(m.id),
          existing?.baseUrl === baseUrl && existing.kind === kind ? m.limits : undefined);
        const fetchedSet = new Set(fetchedIds);

        // Merge newly discovered models without overwriting user customizations,
        // and accurately flag previously-remote models that disappeared upstream!
        const mergedOptions: ModelOption[] = [];
        const seen = new Set<string>();
        for (const m of existing?.models ?? []) {
          const isMissing = m.origin === 'remote' && !fetchedSet.has(m.id);
          mergedOptions.push(policy({ ...m, missingUpstream: isMissing }));
          seen.add(m.id);
        }
        for (const id of fetchedIds) {
          if (seen.has(id)) continue;
          seen.add(id);
          const defaults = inferModelDefaults(id);
          const limits = { ...catalog(kind, id), ...discovered.get(id) };
          mergedOptions.push(policy({
            id,
            enabled: false,
            origin: 'remote',
            missingUpstream: false,
            ...defaults,
            contextWindow: defaultWindow(kind, baseUrl),
            supportsVision: limits?.vision ?? defaults.supportsVision,
            supportsReasoning: limits?.reasoning ?? defaults.supportsReasoning,
          }));
        }

        // Only auto-persist to DB if caller didn't alter baseUrl/apiKey in-memory without saving
        const sameEndpoint =
          existing && existing.kind === kind &&
          existing.baseUrl.replace(/\/+$/, '') === baseUrl.replace(/\/+$/, '') &&
          !body.apiKey?.trim();
        if (existing && sameEndpoint && body.persist !== false) {
          this.store.saveProvider(
            { ...existing, models: mergedOptions },
            null,
            existing.isDefault,
          );
        }
        return c.json({
          ok: true,
          models: fetchedIds,
          modelOptions: mergedOptions,
          persisted: Boolean(existing && sameEndpoint && body.persist !== false),
        });
      } catch (err) {
        return c.json({ ok: false, error: err instanceof Error ? err.message : String(err) }, 400);
      }
    });

    this.app.post('/api/v2/providers', async (c) => {
      const body = (await c.req.json()) as Partial<ProviderConfig> & {
        models?: ModelOption[];
        enabledModels?: string[];
        availableModels?: string[];
        isDefault?: boolean;
      };
      const enabledFromList = body.models?.filter((m) => m.enabled).map((m) => m.id.trim()).filter(Boolean) ?? [];
      const enabledModels = Array.from(
        new Set(
          (enabledFromList.length > 0 ? enabledFromList : body.enabledModels ?? [])
            .map((m) => m.trim())
            .filter(Boolean),
        ),
      );
      const primaryModel = body.model?.trim() || enabledModels[0] || '';
      if (!body.name?.trim() || !body.kind || !primaryModel) {
        return c.json({ error: '请填写名称、类型，并至少勾选或输入一个模型' }, 400);
      }
      const id = body.id ?? newId('prov');
      const existing = this.store.getProvider(id);
      if (!existing && !keyOptional(body.kind,body.baseUrl ?? '') && !body.apiKey?.trim()) {
        return c.json({ error: '新建供应商需要填写 API Key' }, 400);
      }

      const finalEnabled = enabledModels.length > 0 ? enabledModels : [primaryModel];
      const cfg = {
        id,
        name: body.name.trim(),
        kind: body.kind,
        baseUrl: (body.baseUrl ?? 'https://api.deepseek.com/v1').trim(),
        model: finalEnabled.includes(primaryModel) ? primaryModel : finalEnabled[0],
        models: body.models,
        enabledModels: finalEnabled,
        availableModels: Array.from(
          new Set([...(body.availableModels ?? []), ...finalEnabled].map((m) => m.trim()).filter(Boolean)),
        ),
        contextWindow: body.contextWindow ?? 128000,
      };
      const enc = body.apiKey?.trim() ? this.vault.encrypt(body.apiKey.trim()) : null;
      this.store.saveProvider(cfg, enc, body.isDefault ?? !existing);
      const saved = this.store.getProvider(id);
      if (!saved) return c.json({ error: '保存失败' }, 500);
      const { encryptedApiKey: _hidden, ...publicProvider } = saved;
      return c.json({ ok: true, provider: publicProvider });
    });

    this.app.put('/api/v2/providers/:id', async (c) => {
      const id = c.req.param('id');
      const existing = this.store.getProvider(id);
      if (!existing) return c.json({ error: '供应商配置不存在' }, 404);

      const body = (await c.req.json()) as Partial<ProviderConfig> & {
        models?: ModelOption[];
        enabledModels?: string[];
        availableModels?: string[];
        renamedModels?: Array<{ from: string; to: string }>;
        isDefault?: boolean;
      };

      const nextModels = body.models && body.models.length > 0 ? body.models : undefined;
      const enabledModels = nextModels
        ? nextModels.filter((m) => m.enabled).map((m) => m.id.trim()).filter(Boolean)
        : Array.from(
            new Set(
              (body.enabledModels ?? existing.enabledModels).map((m) => m.trim()).filter(Boolean),
            ),
          );
      const requestedModel = body.model?.trim() || existing.model;
      const finalEnabled = enabledModels.length > 0 ? enabledModels : [requestedModel].filter(Boolean);
      if (finalEnabled.length === 0) {
        return c.json({ error: '至少保留一个已启用的模型' }, 400);
      }
      const primaryModel = finalEnabled.includes(requestedModel) ? requestedModel : finalEnabled[0];

      const cfg = {
        id,
        name: body.name?.trim() || existing.name,
        kind: body.kind ?? existing.kind,
        baseUrl: body.baseUrl?.trim() || existing.baseUrl,
        model: primaryModel,
        models: nextModels,
        enabledModels: finalEnabled,
        availableModels: Array.from(
          new Set([...(body.availableModels ?? existing.availableModels), ...finalEnabled].filter(Boolean)),
        ),
        contextWindow: body.contextWindow ?? existing.contextWindow,
      };
      const enc = body.apiKey?.trim() ? this.vault.encrypt(body.apiKey.trim()) : null;
      this.store.saveProvider(cfg, enc, Boolean(body.isDefault));

      for (const ren of body.renamedModels ?? []) {
        if (ren.from && ren.to && ren.from !== ren.to) {
          this.store.renameSessionModel(id, ren.from, ren.to);
        }
      }

      const saved = this.store.getProvider(id)!;
      const { encryptedApiKey: _hidden, ...publicProvider } = saved;
      return c.json({ ok: true, provider: publicProvider });
    });

    this.app.delete('/api/v2/providers/:id', (c) => {
      this.store.deleteProvider(c.req.param('id'));
      return c.json({ ok: true });
    });

    this.app.post('/api/v2/providers/test', async (c) => {
      try {
        const body = (await c.req.json()) as Partial<ProviderConfig> & { providerId?: string; probe?: boolean };
        let client;
        if (body.providerId && !body.apiKey?.trim() && !body.baseUrl?.trim()) {
          client = this.resolveModelClient(body.providerId, body.model);
        } else {
          const existing = body.providerId ? this.store.getProvider(body.providerId) : undefined;
          const kind = body.kind ?? existing?.kind;
          const baseUrl = body.baseUrl || existing?.baseUrl || 'https://api.deepseek.com/v1';
          const model = body.model?.trim() || existing?.model;
          const sameBase =
            existing &&
            baseUrl.trim().replace(/\/+$/, '') === existing.baseUrl.trim().replace(/\/+$/, '');
          const apiKey =
            body.apiKey?.trim() ||
            (sameBase && existing?.encryptedApiKey ? this.vault.decrypt(existing.encryptedApiKey) : undefined);
          if (!kind || !model) return c.json({ error: '请选择或填写要测试的模型名称' }, 400);
          const option = sameBase && existing?.kind === kind ? existing.models.find(m=>m.id===model) : undefined;
          client = createModelClient({
            id: 'test_conn',
            name: body.name ?? existing?.name ?? 'Test',
            kind,
            baseUrl,
            model,
            apiKey,
            contextWindow: option?.contextWindow ?? defaultWindow(kind,baseUrl),
            limits:option?.limits, effort:option?.effort, maxTokens:option?.maxTokens,
          });
        }
        if (body.probe === true) return c.json({probe:await probeCapabilities(client)});
        const res = await client.complete({
          messages: [{ role: 'user', content: 'Reply with OK only.' }],
          maxTokens: 16,
        });
        return c.json({
          ok: true,
          reply: res.content.trim(),
          model: res.model,
          latencyMs: res.latencyMs,
        });
      } catch (err) {
        return c.json({ ok: false, error: err instanceof Error ? err.message : String(err) }, 400);
      }
    });

    // 4. Sessions CRUD
    this.app.get('/api/v2/sessions', (c) => {
      return c.json({ sessions: this.store.listSessions() });
    });

    this.app.post('/api/v2/sessions', async (c) => {
      const body = (await c.req.json().catch(() => ({}))) as {
        title?: string;
        providerId?: string;
        model?: string;
        executionNodeId?: string;
        workspaceDir?: string;
      };
      const id = newId('sess');
      const wsDir = body.workspaceDir?.trim()
        ? path.resolve(body.workspaceDir.trim())
        : path.join(this.getDefaultWorkspacesRoot(), id);
      await fs.mkdir(wsDir, { recursive: true });
      const now = new Date().toISOString();
      const defaultProv = this.store.listProviders()[0];
      const session: ChatSession = {
        id,
        title: body.title?.trim() || '新对话',
        providerId: body.providerId ?? defaultProv?.id ?? null,
        model: body.model ?? defaultProv?.model ?? null,
        executionNodeId: body.executionNodeId ?? this.config.runtimeId,
        workspaceDir: wsDir,
        permissionProfile: 'workspace_auto',
        status: 'idle',
        planSteps: [],
        createdAt: now,
        updatedAt: now,
      };
      this.store.saveSession(session);
      return c.json({ session });
    });

    this.app.get('/api/v2/sessions/:id', (c) => {
      const session = this.store.getSession(c.req.param('id'));
      if (!session) return c.json({ error: '会话不存在' }, 404);
      const messages = this.store.listMessages(session.id);
      const prov = session.providerId ? this.store.getProvider(session.providerId) : this.store.listProviders()[0];
      const activeModelOpt = prov?.models.find((m) => m.id === (session.model || prov.model));
      const contextWindow = activeModelOpt?.contextWindow ?? prov?.contextWindow ?? 128000;
      const { estimatedTokens } = estimateSessionContextTokens(session, messages);
      return c.json({
        session,
        messages,
        isRunning: this.runManager.isRunning(session.id),
        pendingApprovals: this.approvalBroker.listBySession(session.id),
        pendingEffects: this.store.runtime.pendingEffects(session.id).map(({ id, toolName, startedAt, argsDigest }) =>
          ({ id, toolName, startedAt, argsDigest })),
        pendingQuestions: this.interactionBroker.listBySession(session.id),
        contextStats: {
          estimatedTokens,
          contextWindow,
          compacted: Boolean(session.compactedSummary),
        },
      });
    });

    this.app.patch('/api/v2/sessions/:id', async (c) => {
      const session = this.store.getSession(c.req.param('id'));
      if (!session) return c.json({ error: '会话不存在' }, 404);
      const body = (await c.req.json()) as Partial<
        Pick<
          ChatSession,
          'title' | 'providerId' | 'model' | 'workspaceDir' | 'permissionProfile' | 'executionNodeId'
        >
      >;
      if (body.title !== undefined) session.title = body.title.trim() || session.title;
      if (body.providerId !== undefined) session.providerId = body.providerId;
      if (body.model !== undefined) session.model = body.model;
      if (body.executionNodeId !== undefined && body.executionNodeId.trim()) {
        session.executionNodeId = body.executionNodeId.trim();
        if (session.executionNodeId !== this.config.runtimeId && body.workspaceDir === undefined) {
          const remote = this.localNodes.get(session.executionNodeId);
          if (remote?.info.workspaceRoot) {
            session.workspaceDir = remote.info.workspaceRoot;
          }
        }
      }
      if (
        body.permissionProfile &&
        ['readonly', 'workspace_auto', 'ask_every_time'].includes(body.permissionProfile)
      ) {
        session.permissionProfile = body.permissionProfile as PermissionProfile;
      }
      if (body.workspaceDir !== undefined && body.workspaceDir.trim()) {
        if (session.executionNodeId === this.config.runtimeId) {
          session.workspaceDir = path.resolve(body.workspaceDir.trim());
          await fs.mkdir(session.workspaceDir, { recursive: true });
        } else {
          session.workspaceDir = body.workspaceDir.trim();
        }
      }
      session.updatedAt = new Date().toISOString();
      this.store.saveSession(session);
      return c.json({ session });
    });

    this.app.post('/api/v2/sessions/:id/browser', async c => {
      c.header('Cache-Control', 'no-store');
      const id = c.req.param('id');
      if (!this.store.getSession(id)) return c.json({ error:'会话不存在' },404);
      const origin = c.req.header('origin');
      if (origin && origin !== new URL(c.req.url).origin && !extraOrigins.includes(origin) &&
          (!this.config.authToken || !this.isValidAuthToken(c.req.header('authorization')?.replace(/^Bearer\s+/i,''))))
        return c.json({ error:'请通过 O-Agent 同源页面访问浏览器' },403);
      if (!c.req.header('content-type')?.includes('application/json'))
        return c.json({ error:'需要 JSON 请求' },415);
      const browser = this.kernel.getService<BrowserSessions>('browser.sessions');
      if (!browser) return c.json({ enabled:false, cloud:this.config.runtimeKind === 'cloud' });
      if (browser.cloud && !this.config.authToken)
        return c.json({ error:'服务器需先配置 HARNESS_AUTH_TOKEN 才能使用浏览器' },403);
      try {
        const command = await c.req.json<Record<string, unknown>>();
        if (command.action === 'live') return await browser.live(id, Number(command.tabId), c.req.raw.signal);
        const vision = this.pluginCenter.isEnabled('core:vision-model')
          ? this.pluginCenter.visionModels?.settings().selected : null;
        if (command.action === 'grant' && command.visionId && command.visionId !== vision?.endpoint)
          return c.json({error:'视觉模型已变更，请重新授权'},409);
        return c.json({ ...await browser.run(id, command),
          vision:vision ? {label:vision.label,id:vision.endpoint} : undefined });
      } catch (err) {
        return c.json({ error:err instanceof Error ? err.message.slice(0,350) : '浏览器操作失败' },400);
      }
    });

    this.app.delete('/api/v2/sessions/:id', async (c) => {
      const id = c.req.param('id');
      await this.kernel.getService<BrowserSessions>('browser.sessions')?.close(id);
      this.asyncCoordinator.killSessionTasks(id);
      this.runManager.stopRun(id);
      this.store.deleteSession(id);
      return c.json({ ok: true });
    });

    // 5. Detached Background Streaming Chat Turn (SSE with disconnect resilience)
    this.app.post('/api/v2/sessions/:id/effects/:invocation/resolve', async c => {
      const id = c.req.param('id');
      if (!this.store.getSession(id)) return c.json({ error: '会话不存在' }, 404);
      const body = await c.req.json().catch(() => null);
      if (!['confirmed_success','confirmed_failure'].includes(body?.outcome) ||
          typeof body.note !== 'string' || !body.note.trim() || body.note.length > 1000) {
        return c.json({ error: '请提供核实结果和核实依据' }, 400);
      }
      try {
        const result = await this.runManager.withIdleSession(id, async () =>
          this.store.runtime.resolveEffect(id, c.req.param('invocation'), body.outcome, body.note.trim()));
        return c.json(result);
      } catch (error) {
        return c.json({ error: String(error) }, 409);
      }
    });

    this.app.post('/api/v2/sessions/:id/recovery/preview', async c => {
      const session = this.store.getSession(c.req.param('id'));
      if (!session) return c.json({ error: '会话不存在' }, 404);
      const cause = await c.req.json().catch(() => null);
      if (!['step','artifact','capability','wiki','immunity','note'].includes(cause?.kind) ||
          typeof cause.id !== 'string' || !cause.id ||
          (!['step','artifact'].includes(cause.kind) && typeof cause.digest !== 'string')) {
        return c.json({ error: '缺少依赖类型、资源或版本摘要' }, 400);
      }
      try {
        const { invalidatedIds, blockedInvocationIds } = inspectRecovery(this.store, session, cause);
        return c.json({ invalidatedIds, blockedInvocationIds });
      } catch (error) {
        return c.json({ error: String(error) }, 409);
      }
    });

    this.app.post('/api/v2/sessions/:id/chat', async (c) => {
      if (this.store.runtime.pendingEffects(c.req.param('id')).length && !this.runManager.isRunning(c.req.param('id'))) {
        return c.json({ error: 'needs_reconciliation: 请先核实外部操作结果' }, 409);
      }
      const session = this.store.getSession(c.req.param('id'));
      if (!session) return c.json({ error: '会话不存在' }, 404);
      const body = (await c.req.json()) as {
        content: string;
        budget?: Parameters<typeof normalizeRunBudget>[0];
        taskMode?: 'continue' | 'new';
        effort?: string;
        attachments?: MessageAttachment[];
        providerId?: string;
        model?: string;
      };
      if (!body.content?.trim() && (!body.attachments || body.attachments.length === 0)) {
        return c.json({ error: '消息不能为空' }, 400);
      }

      let budget;
      let modelClient;
      try {
        if (body.taskMode !== undefined && body.taskMode !== 'continue' && body.taskMode !== 'new') {
          return c.json({ error: 'Invalid taskMode' }, 400);
        }
        budget = normalizeRunBudget(body.budget, true);
        modelClient = this.resolveModelClient(
          body.providerId ?? session.providerId,
          body.model ?? session.model,
          body.effort,
        );
      } catch (err) {
        return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
      }

      if (
        (body.providerId && body.providerId !== session.providerId) ||
        (body.model && body.model !== session.model)
      ) {
        if (body.providerId) session.providerId = body.providerId;
        if (body.model) session.model = body.model;
        this.store.saveSession(session);
      }

      this.asyncCoordinator.resetWakeupCounter(session.id);

      try {
        this.runManager.startRun(session.id, async ({ signal, emit }) => {
          await runRealAgentTurn({
            interactive: true,
            session,
            budget,
            taskMode: body.taskMode,
            userContent: body.content?.trim() || '请查看我发送的附件。',
            attachments: body.attachments,
            modelClient,
            kernel: this.kernel,
            bootstrap: this.bootstrap,
            toolManager: this.toolManager,
            branchManager: this.branchManager,
            scheduler: this.scheduler,
            remoteToolExecutor: this.buildRemoteToolExecutor(session),
            approvalBroker: this.approvalBroker,
            interactionBroker: this.interactionBroker,
            interactionEnabled: this.pluginCenter.isEnabled('core:interaction'),
            subagentEnabled: this.pluginCenter.isEnabled('core:subagent'),
            bootstrapEnabled: this.pluginCenter.isEnabled('core:bootstrap'),
            uiArtifactsEnabled: this.pluginCenter.isEnabled('core:ui-artifacts'),
            globalDataDir: this.config.dataDir,
            steeringQueue: this.runManager.steeringQueue,
            hooks: this.runtimeHooks,
            store: this.store,
            signal,
            emit,
          });
        });
      } catch (err) {
        return c.json({ error: err instanceof Error ? err.message : String(err) }, 409);
      }

      return streamSSE(c, async (stream) => {
        let writeQueue = Promise.resolve();
        let resolveClosed!: () => void;
        const clientClosed = new Promise<void>((r) => {
          resolveClosed = r;
        });
        const sub = this.runManager.subscribe(
          session.id,
          (ev, idx) => {
            writeQueue = writeQueue
              .then(() => stream.writeSSE({ id: String(idx), event: ev.type, data: JSON.stringify(ev) }))
              .catch(() => {});
          },
          0,
        );
        // Disconnect only unsubscribes this client — background run continues uninterrupted!
        stream.onAbort(() => {
          sub.unsubscribe();
          resolveClosed();
        });
        try {
          await Promise.race([sub.promise, clientClosed]);
        } finally {
          sub.unsubscribe();
          await writeQueue;
        }
      });
    });

    // Reconnect to an in-flight background run and replay missed events
    this.app.get('/api/v2/sessions/:id/stream', (c) => {
      const id = c.req.param('id');
      const from = Number(c.req.query('from') ?? 0) || 0;
      return streamSSE(c, async (stream) => {
        let writeQueue = Promise.resolve();
        let resolveClosed!: () => void;
        const clientClosed = new Promise<void>((r) => {
          resolveClosed = r;
        });
        const sub = this.runManager.subscribe(
          id,
          (ev, idx) => {
            writeQueue = writeQueue
              .then(() => stream.writeSSE({ id: String(idx), event: ev.type, data: JSON.stringify(ev) }))
              .catch(() => {});
          },
          from,
        );
        stream.onAbort(() => {
          sub.unsubscribe();
          resolveClosed();
        });
        try {
          if (sub.active) {
            await Promise.race([sub.promise, clientClosed]);
          }
        } finally {
          sub.unsubscribe();
          await writeQueue;
        }
      });
    });

    // Resolve an in-flight tool approval card (scoped strictly to session :id)
    this.app.post('/api/v2/sessions/:id/approvals/:approvalId', async (c) => {
      const sessionId = c.req.param('id');
      const approvalId = c.req.param('approvalId');
      const body = (await c.req.json()) as { decision: ApprovalDecision };
      if (!['allow', 'allow_auto', 'deny'].includes(body.decision)) {
        return c.json({ error: '无效的审批决定' }, 400);
      }
      const ok = this.approvalBroker.resolve(approvalId, body.decision, sessionId);
      if (!ok) return c.json({ error: '该审批请求已过期或已处理' }, 404);
      return c.json({ ok: true });
    });

    // Resolve an in-flight structured question card (ask_user plugin, scoped strictly to session :id)
    this.app.post('/api/v2/sessions/:id/questions/:questionId', async (c) => {
      const sessionId = c.req.param('id');
      const questionId = c.req.param('questionId');
      const body = (await c.req.json()) as { answer: string };
      const answer = String(body.answer ?? '').trim();
      if (!answer) return c.json({ error: '回答不能为空' }, 400);
      const ok = this.interactionBroker.answer(questionId, answer, sessionId);
      if (!ok) return c.json({ error: '该反问卡片已过期或已回复' }, 404);
      return c.json({ ok: true });
    });

    // Upload image or workspace file attachment (up to 10 MiB)
    this.app.post('/api/v2/sessions/:id/attachments', async (c) => {
      const session = this.store.getSession(c.req.param('id'));
      if (!session) return c.json({ error: '会话不存在' }, 404);
      const body = (await c.req.json()) as {
        name: string;
        mimeType?: string;
        base64: string;
      };
      if (!body.name || !body.base64) {
        return c.json({ error: '缺少文件名或内容' }, 400);
      }
      const rawBase64 = body.base64.includes(',') ? body.base64.split(',').pop()! : body.base64;
      const buf = Buffer.from(rawBase64, 'base64');
      if (buf.length > 10 * 1024 * 1024) {
        return c.json({ error: '单个附件不能超过 10 MB' }, 400);
      }
      const mimeType = body.mimeType || 'application/octet-stream';
      const isImage = mimeType.startsWith('image/');
      const safeName = path.basename(body.name).replace(/[^a-zA-Z0-9._\-\u4e00-\u9fa5]/g, '_') || 'file';
      const subDir = isImage ? '.o-attachments' : 'uploads';
      const uniqueName = `${Date.now().toString(36)}_${safeName}`;
      const relPath = `${subDir}/${uniqueName}`;
      const absPath = await safeResolveReal(session.workspaceDir, relPath);
      await fs.mkdir(path.dirname(absPath), { recursive: true });
      await fs.writeFile(absPath, buf);

      const attachment: MessageAttachment = {
        id: newId('att'),
        name: safeName,
        mimeType,
        size: buf.length,
        kind: isImage ? 'image' : 'file',
        relPath,
        dataUrl: isImage && buf.length <= 2 * 1024 * 1024 ? `data:${mimeType};base64,${rawBase64}` : undefined,
      };
      return c.json({ ok: true, attachment });
    });

    // Manual 1-click context compaction
    this.app.post('/api/v2/sessions/:id/compact', async (c) => {
      const session = this.store.getSession(c.req.param('id'));
      if (!session) return c.json({ error: '会话不存在' }, 404);
      const messages = this.store.listMessages(session.id);
      let modelClient;
      try {
        modelClient = this.resolveModelClient(session.providerId, session.model);
      } catch (err) {
        return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
      }
      const res = await compactSessionContext({
        session,
        messages,
        modelClient,
        keepRecentCount: 4,
      });
      if (res.compacted) {
        session.compactedSummary = res.summary;
        session.compactedUpToMessageId = res.compactedUpToMessageId;
        session.updatedAt = new Date().toISOString();
        this.store.saveSession(session);
      }
      return c.json({ ok: true, ...res });
    });

    // Surgical step rollback to committed step checkpoint (preserving independent steps!)
    this.app.post('/api/v2/sessions/:id/steps/:stepId/rollback', async (c) => {
      const session = this.store.getSession(c.req.param('id'));
      if (!session) return c.json({ error: '会话不存在' }, 404);
      const stepId = c.req.param('stepId');
      const target = session.planSteps.find((s) => s.id === stepId);
      if (!target) return c.json({ error: '步骤不存在' }, 404);
      if (!target.checkpointId) {
        return c.json({ error: '该步骤尚未生成检查点，无法直接恢复' }, 400);
      }

      const ckpt = this.store.getCheckpoint(target.checkpointId);
      if (!ckpt) return c.json({ error: '对应的检查点快照不存在' }, 404);

      if (session.activeBranchId || this.runManager.isRunning(session.id)) {
        return c.json({ error: 'Finish the active run or exploration branch before rollback' }, 409);
      }
      let review;
      try {
        this.store.runtime.assertReconciled(session.id);
        review = inspectRecovery(this.store, session, { kind: 'step', id: stepId });
      } catch (error) { return c.json({ error: String(error) }, 409); }
      if (review.blockedInvocationIds.length) return c.json({ error: 'needs_reconciliation', blockedInvocationIds: review.blockedInvocationIds }, 409);
      const { invalidatedIds, preservedDoneIds } = computeStepInvalidationClosure(review.steps, stepId);
      if (this.store.workspace.history(session.id).length) {
        try {
          const op = newId('rollback');
          const result = await this.runManager.withIdleSession(session.id, () =>
            this.store.workspace.rewrite(session.id, op, session.workspaceDir, review.steps, stepId, '', true),
          );
          Object.assign(session, this.store.getSession(session.id)!);
          return c.json({
            ok: true, verified: true, workspaceTreeHash: result.head.workspaceTreeHash,
            invalidatedDownstreamIds: result.invalidatedIds, preservedDoneIds: result.preservedDoneIds, session,
          });
        } catch (err) {
          return c.json({ error: err instanceof Error ? err.message : String(err) }, 409);
        }
      }
      if (preservedDoneIds.length) {
        return c.json({ error: 'Missing file evidence for retained steps' }, 409);
      }
      let restored;
      try {
        restored = await restoreWorkspaceSnapshot(
          session.workspaceDir,
          ckpt.snapshot,
          ckpt.workspaceTreeHash,
          session.lastWorkspaceManifest,
        );
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (/conflict|postimage|Incomplete/i.test(msg)) {
          return c.json({ error: `工作区存在外部修改冲突，已拒绝回滚以保护用户改动：${msg}` }, 409);
        }
        return c.json({ error: msg }, 400);
      }

      const downstreamSet = new Set(invalidatedIds.filter((id) => id !== stepId));
      session.planSteps = session.planSteps.map((s) =>
        downstreamSet.has(s.id)
          ? { ...s, status: 'pending', summary: undefined, checkpointId: undefined, updatedAt: new Date().toISOString() }
          : s,
      );
      session.updatedAt = new Date().toISOString();
      this.store.saveSession(session);

      return c.json({
        ok: true,
        verified: restored.verified,
        workspaceTreeHash: restored.actualTreeHash,
        invalidatedDownstreamIds: Array.from(downstreamSet),
        preservedDoneIds: [...preservedDoneIds, stepId],
        session,
      });
    });

    // Surgical step rewrite: invalidates only dependent downstream steps, preserves independent done steps & reconstructs context
    this.app.post('/api/v2/sessions/:id/steps/:stepId/rewrite', async (c) => {
      const body = (await c.req.json().catch(() => ({}))) as {
        instruction?: string;
        restoreCheckpoint?: boolean;
        recoveryPolicy?: RecoveryPolicyId;
      };

      const session = this.store.getSession(c.req.param('id'));
      if (!session) return c.json({ error: '会话不存在' }, 404);
      const stepId = c.req.param('stepId');
      if (session.activeBranchId || this.runManager.isRunning(session.id)) {
        return c.json({ error: 'Finish the active run or exploration branch before rewriting' }, 409);
      }
      let review;
      try {
        this.store.runtime.assertReconciled(session.id);
        review = inspectRecovery(this.store, session, { kind: 'step', id: stepId });
      } catch (error) { return c.json({ error: String(error) }, 409); }
      if (review.blockedInvocationIds.length) return c.json({ error: 'needs_reconciliation', blockedInvocationIds: review.blockedInvocationIds }, 409);
      const resolve = () => this.resolveModelClient(session.providerId, session.model);
      let modelClient!: ReturnType<typeof resolve>;
      const workspaceHistory = this.store.workspace.history(session.id);
      const preservedFilesByStep = new Map<string, string[]>();
      for (const h of workspaceHistory) {
        if (!h.evidence) continue;
        const list = preservedFilesByStep.get(h.stepId) ?? [];
        for (const f of h.evidence.writes) {
          if (!list.includes(f)) list.push(f);
        }
        preservedFilesByStep.set(h.stepId, list);
      }

      let prepared: {
        updatedSteps: typeof session.planSteps;
        invalidatedIds: string[];
        preservedDoneIds: string[];
        upstreamCheckpointId: string | null;
        rewritePrompt: string;
      };
      let release: () => void;
      try { release = this.runManager.reserveIdle(session.id); }
      catch (error) { return c.json({ error: String(error) }, 409); }
      try {
        const activeTurns = this.store.runtime.listTurnsBySession(session.id, 300);
        const hasWorkspaceHistory = workspaceHistory.length > 0;
        const rewriteOpId = newId('rew');
        if (hasWorkspaceHistory && body.restoreCheckpoint !== false) {
          try {
            const rw = await this.store.workspace.rewrite(
              session.id,
              rewriteOpId,
              session.workspaceDir,
              review.steps,
              stepId,
              body.instruction ?? '',
              false,
              () => { modelClient = resolve(); },
            );
            session.lastWorkspaceManifest = rw.head;
            prepared = rw;
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            if (/conflict|uncertain|Missing/i.test(msg)) {
              return c.json({ error: `工作区存在未归因外部修改或冲突，已拒绝覆盖：${msg}` }, 409);
            }
            return c.json({ error: msg }, 400);
          }
        } else {
          try {
            modelClient = resolve();
            prepared = prepareSurgicalStepRewrite({
              steps: review.steps,
              targetStepId: stepId,
              instruction: body.instruction ?? '',
            });
          } catch (err) {
            return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
          }
        }

        // Optionally restore workspace to nearest stable upstream checkpoint when not using WorkspaceStore journal
        if (!hasWorkspaceHistory && body.restoreCheckpoint !== false && prepared.upstreamCheckpointId) {
          const ckpt = this.store.getCheckpoint(prepared.upstreamCheckpointId);
          if (ckpt) {
            try {
              await restoreWorkspaceSnapshot(
                session.workspaceDir,
                ckpt.snapshot,
                ckpt.workspaceTreeHash,
                session.lastWorkspaceManifest,
              );
            } catch (err) {
              const msg = err instanceof Error ? err.message : String(err);
              if (/conflict|postimage|Incomplete/i.test(msg)) {
                return c.json({ error: `工作区存在外部修改冲突，已拒绝覆盖用户改动：${msg}` }, 409);
              }
              return c.json({ error: msg }, 400);
            }
          }
        }

        // Pluggable Selective Context Reconstruction (prunes invalidated turns, preserves prefix & sibling anchors)

        const recovery = reconstructContextForRecovery({
          policyId: body.recoveryPolicy ?? 'policy:selective-joint',
          turns: activeTurns,
          planSteps: session.planSteps,
          targetStepId: stepId,
          invalidatedStepIds: prepared.invalidatedIds,
          preservedStepIds: prepared.preservedDoneIds,
          preservedFilesByStep,
          instruction: body.instruction ?? '',
        });
        if (!hasWorkspaceHistory || body.restoreCheckpoint === false) {
          if (recovery.report.policyId === 'policy:selective-joint' && recovery.report.prunedTurns > 0) {
            this.store.runtime.markStepsSuperseded(session.id, prepared.invalidatedIds, rewriteOpId);
          }

          session.planSteps = prepared.updatedSteps.map((s, i) => ({ ...s, dependsOn: session.planSteps[i].dependsOn }));
          session.updatedAt = new Date().toISOString();
          this.store.saveSession(session);
        } else {
          Object.assign(session, this.store.getSession(session.id)!);
        }
        release();

        this.asyncCoordinator.resetWakeupCounter(session.id);

        try {
          this.runManager.startRun(session.id, async ({ signal, emit }) => {
            emit({ type: 'plan_update', steps: session.planSteps });
            emit({ type: 'recovery_applied', report: recovery.report });
            await runRealAgentTurn({
              interactive: true,
              session,
              userContent: prepared.rewritePrompt,
              priorMessagesOverride: activeTurns.length > 0 ? recovery.messages : undefined,
              modelClient,
              kernel: this.kernel,
              bootstrap: this.bootstrap,
              toolManager: this.toolManager,
              branchManager: this.branchManager,
              scheduler: this.scheduler,
              remoteToolExecutor: this.buildRemoteToolExecutor(session),
              approvalBroker: this.approvalBroker,
              interactionBroker: this.interactionBroker,
              interactionEnabled: this.pluginCenter.isEnabled('core:interaction'),
              subagentEnabled: this.pluginCenter.isEnabled('core:subagent'),
              bootstrapEnabled: this.pluginCenter.isEnabled('core:bootstrap'),
              uiArtifactsEnabled: this.pluginCenter.isEnabled('core:ui-artifacts'),
              globalDataDir: this.config.dataDir,
              steeringQueue: this.runManager.steeringQueue,
              hooks: this.runtimeHooks,
              store: this.store,
              signal,
              emit,
            });
          });
        } catch (err) {
          return c.json({ error: err instanceof Error ? err.message : String(err) }, 409);
        }

        return streamSSE(c, async (stream) => {
          let writeQueue = Promise.resolve();
          let resolveClosed!: () => void;
          const clientClosed = new Promise<void>((r) => {
            resolveClosed = r;
          });
          const sub = this.runManager.subscribe(
            session.id,
            (ev, idx) => {
              writeQueue = writeQueue
                .then(() => stream.writeSSE({ id: String(idx), event: ev.type, data: JSON.stringify(ev) }))
                .catch(() => {});
            },
            0,
          );
          stream.onAbort(() => {
            sub.unsubscribe();
            resolveClosed();
          });
          try {
            await Promise.race([sub.promise, clientClosed]);
          } finally {
            sub.unsubscribe();
            await writeQueue;
          }
        });
      } finally { release(); }
    });

    // Stop an active generation explicitly
    this.app.post('/api/v2/sessions/:id/stop', (c) => {
      const id = c.req.param('id');
      this.asyncCoordinator.cancelPendingWakeups(id);
      const requested = this.runManager.stopRun(id);
      return c.json({ status: requested ? 'stop_requested' : 'idle' });
    });

    // Inject real-time steering guidance or queue a follow-up instruction
    this.app.post('/api/v2/sessions/:id/steer', async (c) => {
      const id = c.req.param('id');
      const session = this.store.getSession(id);
      if (!session) return c.json({ error: '会话不存在' }, 404);
      const body = (await c.req.json()) as { content?: string; mode?: 'steer' | 'follow_up' };
      const content = String(body.content ?? '').trim();
      if (!content) return c.json({ error: '引导指令内容不能为空' }, 400);
      const mode = body.mode === 'follow_up' ? 'follow_up' : 'steer';
      const running = this.runManager.isRunning(id);
      if (!running && mode === 'follow_up') return c.json({ error: 'Session is idle' }, 409);
      const item = this.runManager.steer(id, content, mode);
      return c.json({ ok: true, item, pending: this.runManager.listPendingSteering(id),
        delivery: !running ? 'queued_for_resume' : mode === 'steer' ? 'next_step' : 'after_run' });
    });

    // Inspect durable runtime runs, tool invocations, artifacts, and verification reports
    this.app.get('/api/v2/sessions/:id/runs', (c) => {
      const id = c.req.param('id');
      const session = this.store.getSession(id);
      if (!session) return c.json({ error: '会话不存在' }, 404);
      const runs = this.store.runtime.listRunsBySession(id, 30);
      const latestRun = runs[0];
      return c.json({
        runs,
        activeLease: this.store.runtime.getActiveLease(id) ?? null,
        recovery: this.store.getSetting('recovery:last:' + id, null),
        latestInvocations: latestRun ? this.store.runtime.listToolInvocationsByRun(latestRun.id) : [],
        latestVerifications: latestRun ? this.store.runtime.listVerificationsByRun(latestRun.id) : [],
        artifacts: this.store.runtime.listArtifactsBySession(id),
      });
    });

    // Exploration Branches (MVCC Branch Staging + Squash Merge / Atomic Abort)
    this.app.get('/api/v2/sessions/:id/branches', (c) => {
      const id = c.req.param('id');
      const session = this.store.getSession(id);
      if (!session) return c.json({ error: '会话不存在' }, 404);
      return c.json({
        activeBranchId: session.activeBranchId ?? null,
        branches: this.branchManager.listBranches(id),
      });
    });

    this.app.post('/api/v2/sessions/:id/branches', async (c) => {
      const id = c.req.param('id');
      const body = (await c.req.json().catch(() => ({}))) as { title?: string };
      try {
        const branch = await this.runManager.withIdleSession(id, () => this.branchManager.openBranch(id, body.title));
        return c.json({ ok: true, branch, session: this.store.getSession(id) });
      } catch (err) {
        return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
      }
    });

    this.app.post('/api/v2/sessions/:id/branches/:branchId/commit', async (c) => {
      const id = c.req.param('id');
      const branchId = c.req.param('branchId');
      const body = (await c.req.json().catch(() => ({}))) as { summary?: string };
      try {
        const res = await this.runManager.withIdleSession(id, () => this.branchManager.commitBranch(id, branchId, body.summary));
        return c.json({ ok: true, ...res, session: this.store.getSession(id) });
      } catch (err) {
        return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
      }
    });

    this.app.post('/api/v2/sessions/:id/branches/:branchId/abort', async (c) => {
      const id = c.req.param('id');
      const branchId = c.req.param('branchId');
      const body = (await c.req.json().catch(() => ({}))) as { reason?: string };
      try {
        const res = await this.runManager.withIdleSession(id, () => {
          if (this.store.getSession(id)?.activeBranchId !== branchId) throw new Error('非当前探索分支');
          this.asyncCoordinator.killBranchTasks(id, branchId);
          return this.branchManager.abortBranch(id, branchId, body.reason);
        });
        return c.json({ ok: true, ...res, session: this.store.getSession(id) });
      } catch (err) {
        return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
      }
    });

    // Antigravity-Style Async Tasks & Reactive Wakeup Management
    this.app.get('/api/v2/sessions/:id/async-tasks', (c) => {
      const id = c.req.param('id');
      const session = this.store.getSession(id);
      if (!session) return c.json({ error: '会话不存在' }, 404);
      return c.json({
        tasks: this.asyncCoordinator.listTasks(id),
        pendingInbox: this.store.async.listPendingInbox(id),
      });
    });

    this.app.post('/api/v2/sessions/:id/async-tasks/:taskId/kill', (c) => {
      const id = c.req.param('id');
      const taskId = c.req.param('taskId');
      try {
        const task = this.asyncCoordinator.killTask(id, taskId, '用户在工作台手动终止');
        return c.json({ ok: true, task, session: this.store.getSession(id) });
      } catch (err) {
        return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
      }
    });

    // Deterministic Workspace Preset Scripts & Trace-Driven ROI Crystallizer (Iteration 3)
    this.app.get('/api/v2/sessions/:id/presets', async (c) => {
      const session = this.store.getSession(c.req.param('id'));
      if (!session) return c.json({ error: '会话不存在' }, 404);
      const wsPresets = await this.crystallizer.listPresets(session.workspaceDir);
      const bundlePresets = this.pluginBundleManager.listActiveBundlePresets();
      const merged = [...wsPresets];
      for (const bp of bundlePresets) {
        if (!merged.some((p) => p.name === bp.name)) merged.push(bp);
      }
      return c.json({ presets: merged });
    });

    // P0 Task Acceptance Contract Management
    this.app.get('/api/v2/sessions/:id/contract', (c) => {
      const id = c.req.param('id');
      const session = this.store.getSession(id);
      if (!session) return c.json({ error: '会话不存在' }, 404);
      return c.json({ contract: this.acceptanceContract.getContract(id) ?? null });
    });

    this.app.put('/api/v2/sessions/:id/contract', async (c) => {
      const id = c.req.param('id');
      const session = this.store.getSession(id);
      if (!session) return c.json({ error: '会话不存在' }, 404);
      const body = (await c.req.json().catch(() => ({}))) as {
        goal?: string;
        allowedPaths?: string[];
        forbiddenPaths?: string[];
        criteria?: string[];
        requiredFiles?: string[];
        verificationCommands?: string[];
        browserCheck?: {url:string;expected:string[]} | null;
      };
      try {
        const contract = this.acceptanceContract.upsertContract(id, body);
        return c.json({ ok: true, contract });
      } catch (error) {
        return c.json({error:error instanceof Error ? error.message : '验收条件无效'},400);
      }
    });

    this.app.delete('/api/v2/sessions/:id/contract', (c) => {
      const id = c.req.param('id');
      this.acceptanceContract.clearContract(id);
      return c.json({ ok: true });
    });

    // Standard Portable Plugin Bundles (Copy-and-Paste Directory / JSON Import & Export)
    this.app.get('/api/v2/plugin-bundles', (c) => {
      return c.json({
        pluginsDir: this.pluginBundleManager.pluginsRootDir,
        bundles: this.pluginBundleManager.listBundles(),
      });
    });

    this.app.post('/api/v2/plugin-bundles/import', async (c) => {
      try {
        const body = (await c.req.json()) as { bundle?: PortablePluginBundlePackage } | PortablePluginBundlePackage;
        const pkg = 'bundle' in body && body.bundle ? body.bundle : (body as PortablePluginBundlePackage);
        const loaded = await this.pluginBundleManager.importBundle(pkg);
        return c.json({ ok: true, bundle: loaded, epoch: this.kernel.currentEpoch });
      } catch (err) {
        return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
      }
    });

    this.app.get('/api/v2/plugin-bundles/:id/export', async (c) => {
      try {
        const id = decodeURIComponent(c.req.param('id'));
        const pkg = await this.pluginBundleManager.exportBundle(id);
        return c.json({ ok: true, bundle: pkg });
      } catch (err) {
        return c.json({ error: err instanceof Error ? err.message : String(err) }, 404);
      }
    });

    this.app.post('/api/v2/plugin-bundles/:id/toggle', async (c) => {
      try {
        const id = decodeURIComponent(c.req.param('id'));
        const body = (await c.req.json()) as { enabled: boolean };
        const bundle = await this.pluginBundleManager.toggleBundle(id, Boolean(body.enabled));
        return c.json({ ok: true, bundle, epoch: this.kernel.currentEpoch });
      } catch (err) {
        return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
      }
    });

    this.app.delete('/api/v2/plugin-bundles/:id', async (c) => {
      const id = decodeURIComponent(c.req.param('id'));
      await this.pluginBundleManager.deleteBundle(id);
      return c.json({ ok: true, epoch: this.kernel.currentEpoch });
    });

    this.app.post('/api/v2/sessions/:id/presets/:name/run', async (c) => {
      const id = c.req.param('id');
      const name = decodeURIComponent(c.req.param('name'));
      const session = this.store.getSession(id);
      if (!session) return c.json({ error: '会话不存在' }, 404);
      const body = (await c.req.json().catch(() => ({}))) as { async?: boolean };
      try {
        this.store.runtime.assertReconciled(id);
        this.store.workspace.assertNoRewrite(id);
        const out = await this.crystallizer.runPreset({
          sessionId: id,
          workspaceDir: session.workspaceDir,
          name,
          asyncOverride: body.async,
        });
        if (out.result.status === 'failed')
          return c.json({ error: '预设执行失败', ...out, session: this.store.getSession(id) }, 422);
        return c.json({ ok: !out.result.backgrounded, ...out, session: this.store.getSession(id) });
      } catch (err) {
        return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
      }
    });

    this.app.get('/api/v2/crystallizer/candidates', (c) => {
      const wsDir = c.req.query('workspaceDir');
      const status = c.req.query('status') as 'proposed' | 'materialized' | 'dismissed' | undefined;
      const workspaceHash = wsDir ? computeWorkspaceHash(wsDir) : undefined;
      return c.json({
        candidates: this.store.evolution.listCrystallizationCandidates({ workspaceHash, status }),
      });
    });

    this.app.post('/api/v2/crystallizer/scan', async (c) => {
      const body = (await c.req.json().catch(() => ({}))) as {
        workspaceDir?: string;
        sessionId?: string;
        minOccurrences?: number;
      };
      const wsDir =
        body.workspaceDir ||
        (body.sessionId ? this.store.getSession(body.sessionId)?.workspaceDir : undefined);
      if (!wsDir) return c.json({ error: '缺少 workspaceDir 或 sessionId' }, 400);
      const candidates = await this.crystallizer.scanWorkspaceTraces(wsDir, body.minOccurrences ?? 3);
      return c.json({ ok: true, candidates });
    });

    this.app.post('/api/v2/crystallizer/candidates/:id/materialize', async (c) => {
      const id = c.req.param('id');
      const body = (await c.req.json().catch(() => ({}))) as {
        workspaceDir?: string;
        sessionId?: string;
        name?: string;
      };
      const wsDir =
        body.workspaceDir ||
        (body.sessionId ? this.store.getSession(body.sessionId)?.workspaceDir : undefined);
      if (!wsDir) return c.json({ error: '缺少 workspaceDir 或 sessionId' }, 400);
      try {
        const res = await this.crystallizer.materializeCandidate(id, wsDir, body.name);
        return c.json({ ok: true, ...res });
      } catch (err) {
        return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
      }
    });

    this.app.post('/api/v2/crystallizer/candidates/:id/dismiss', (c) => {
      try {
        const candidate = this.crystallizer.dismissCandidate(c.req.param('id'));
        return c.json({ ok: true, candidate });
      } catch (err) {
        return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
      }
    });

    // Zero-Resident-Token Failure Immunity Cards Management
    this.app.get('/api/v2/immunity', (c) => {
      const wsDir = c.req.query('workspaceDir');
      const status = c.req.query('status') as 'candidate' | 'active' | 'deprecated' | undefined;
      const workspaceHash = wsDir ? computeWorkspaceHash(wsDir) : undefined;
      return c.json({
        cards: this.store.evolution.listImmunityCards({ workspaceHash, status }),
      });
    });

    this.app.patch('/api/v2/immunity/:id', async (c) => {
      const card = this.store.evolution.getImmunityCard(c.req.param('id'));
      if (!card) return c.json({ error: '免疫卡片不存在' }, 404);
      const body = (await c.req.json()) as {
        status?: 'candidate' | 'active' | 'deprecated';
        recommendedFix?: string;
        avoidAction?: string;
      };
      if (body.status && ['candidate', 'active', 'deprecated'].includes(body.status)) {
        card.status = body.status;
        if (body.status === 'active' && card.confidence < 0.75) card.confidence = 0.8;
      }
      if (body.recommendedFix !== undefined) card.recommendedFix = body.recommendedFix.trim();
      if (body.avoidAction !== undefined) card.avoidAction = body.avoidAction.trim();
      card.updatedAt = new Date().toISOString();
      this.store.evolution.saveImmunityCard(card);
      return c.json({ ok: true, card });
    });

    this.app.delete('/api/v2/immunity/:id', (c) => {
      this.store.evolution.deleteImmunityCard(c.req.param('id'));
      return c.json({ ok: true });
    });

    // Non-destructive Session Fork (tree-structured conversation + workspace branching)
    this.app.post('/api/v2/sessions/:id/fork', async (c) => {
      const session = this.store.getSession(c.req.param('id'));
      if (!session) return c.json({ error: '会话不存在' }, 404);
      try {
        this.store.runtime.assertReconciled(session.id);
        this.store.workspace.assertNoRewrite(session.id);
      } catch (error) { return c.json({error:String(error)},409); }
      const { messageId } = (await c.req.json().catch(() => ({}))) as { messageId?: string };
      const allMsgs = this.store.listMessages(session.id);
      const cutIdx = messageId ? allMsgs.findIndex((m) => m.id === messageId) : allMsgs.length - 1;
      if (messageId && cutIdx < 0) return c.json({ error: '消息不存在' }, 404);

      const keptMsgs = allMsgs.slice(0, cutIdx + 1);
      const newSessionId = newId('sess');
      const newWsDir = path.join(this.getDefaultWorkspacesRoot(), newSessionId);
      await fs.mkdir(newWsDir, { recursive: true });

      // Restore exact workspace snapshot at fork point (or current workspace if forking from latest)
      let restoredFromCheckpoint = false;
      const nextMsg = allMsgs[cutIdx + 1];
      const ckptId = nextMsg?.checkpointId ?? allMsgs.slice(cutIdx + 1).find((m) => m.checkpointId)?.checkpointId;
      if (ckptId) {
        const ckpt = this.store.getCheckpoint(ckptId);
        if (ckpt) {
          await restoreWorkspaceSnapshot(newWsDir, ckpt.snapshot, ckpt.workspaceTreeHash);
          restoredFromCheckpoint = true;
        }
      }
      if (!restoredFromCheckpoint && session.executionNodeId === this.config.runtimeId) {
        const snap = await captureWorkspaceSnapshot(session.workspaceDir);
        await restoreWorkspaceSnapshot(newWsDir, snap.workspaceSnapshot, snap.workspaceTreeHash);
      }

      const now = new Date().toISOString();
      const forked: ChatSession = {
        ...session,
        id: newSessionId,
        title: `${session.title}（分支）`,
        workspaceDir: newWsDir,
        executionNodeId: this.config.runtimeId,
        status: 'idle',
        createdAt: now,
        updatedAt: now,
      };
      this.store.saveSession(forked);
      for (const m of keptMsgs) {
        this.store.saveMessage({ ...m, id: newId('msg'), sessionId: newSessionId });
      }
      return c.json({
        ok: true,
        session: forked,
        messageCount: keptMsgs.length,
        restoredFromCheckpoint,
      });
    });

    // 6. Real Checkpoint Rewind (restores workspace files + branches chat cleanly)
    this.app.post('/api/v2/sessions/:id/rewind', async (c) => {
      const session = this.store.getSession(c.req.param('id'));
      if (!session) return c.json({ error: '会话不存在' }, 404);
      const { messageId } = (await c.req.json()) as { messageId: string };
      const messages = this.store.listMessages(session.id);
      const idx = messages.findIndex((m) => m.id === messageId);
      if (idx < 0) return c.json({ error: '消息不存在' }, 404);

      const targetMsg = messages[idx];
      // Find checkpoint associated with this assistant message or the next assistant message
      const ckptId =
        targetMsg.checkpointId ??
        messages.slice(idx).find((m) => m.checkpointId)?.checkpointId;

      let restoredFiles = false;
      if (ckptId) {
        const ckpt = this.store.getCheckpoint(ckptId);
        if (ckpt) {
          try {
            await restoreWorkspaceSnapshot(
              session.workspaceDir,
              ckpt.snapshot,
              ckpt.workspaceTreeHash,
              session.lastWorkspaceManifest,
            );
            restoredFiles = true;
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            if (/conflict|postimage|Incomplete/i.test(msg)) {
              return c.json({ error: `工作区存在外部修改冲突，已拒绝撤回以保护用户改动：${msg}` }, 409);
            }
            return c.json({ error: msg }, 400);
          }
        }
      }

      this.store.deleteMessagesFrom(session.id, messageId);
      const remaining = this.store.listMessages(session.id);
      if (
        session.compactedUpToMessageId &&
        !remaining.some((m) => m.id === session.compactedUpToMessageId)
      ) {
        session.compactedSummary = undefined;
        session.compactedUpToMessageId = undefined;
      }
      session.updatedAt = new Date().toISOString();
      this.store.saveSession(session);
      return c.json({ ok: true, restoredFiles, messages: remaining });
    });

    // Copy portable files and chat only. Historical checkpoints stay on their original node.
    this.app.get('/api/v2/sessions/:id/export-bundle', async (c) => {
      try {
        const bundle = await this.exportSessionBundle(c.req.param('id'));
        return c.json({ ok: true, bundle });
      } catch (err) {
        const error = err instanceof Error ? err.message : String(err);
        return c.json({ error }, error === '会话不存在' ? 404 : 409);
      }
    });

    this.app.post('/api/v2/handoff/import', async (c) => {
      try {
        const body = (await c.req.json()) as { bundle: SessionTransferBundle; titleSuffix?: string };
        if (!body.bundle) return c.json({ error: '缺少 bundle 数据' }, 400);
        const imported = await this.importSessionBundle(
          body.bundle,
          body.titleSuffix ?? `（接管自 ${body.bundle.sourceNodeName || '远程设备'}）`,
        );
        return c.json({ ok: true, ...imported });
      } catch (err) {
        return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
      }
    });

    this.app.post('/api/v2/sessions/:id/handoff', async (c) => {
      const session = this.store.getSession(c.req.param('id'));
      if (!session) return c.json({ error: '会话不存在' }, 404);
      const body = (await c.req.json().catch(() => ({}))) as {
        mode?: 'local_clone' | 'push_to_cloud';
        targetNodeId?: string;
        cloudUrl?: string;
        token?: string;
      };

      const linkCfg = this.cloudLink.getConfig();
      const targetCloudUrl = normalizeCloudHttpUrl(body.cloudUrl ?? linkCfg.cloudUrl);
      const shouldPushCloud =
        body.mode === 'push_to_cloud' ||
        (!body.mode && this.config.runtimeKind === 'local' && this.cloudLink.getStatus().state === 'connected');

      if (shouldPushCloud) {
        if (!targetCloudUrl) {
          return c.json({ error: '尚未配置云端服务器地址，请在「设置与设备」中连接云端' }, 400);
        }
        try {
          const bundle = await this.exportSessionBundle(session.id);
          const headers: Record<string, string> = { 'Content-Type': 'application/json' };
          const token = body.token?.trim() || linkCfg.token;
          if (token) headers.Authorization = `Bearer ${token}`;

          const res = await fetch(`${targetCloudUrl}/api/v2/handoff/import`, {
            method: 'POST',
            headers,
            body: JSON.stringify({ bundle }),
          });
          const data = (await res.json().catch(() => ({}))) as {
            ok?: boolean;
            session?: ChatSession;
            workspaceVerified?: boolean;
            transferMode?: string;
            fileCount?: number;
            messageCount?: number;
            importedToolCount?: number;
            error?: string;
          };
          if (!res.ok || !data.session || !data.workspaceVerified || data.transferMode !== 'workspace_copy') {
            return c.json({ error: data.error ?? `推送到云端失败 (${res.status})` }, 400);
          }
          return c.json({
            ok: true,
            mode: 'push_to_cloud',
            remoteUrl: targetCloudUrl,
            remoteSessionId: data.session.id,
            session: data.session,
            fileCount: data.fileCount ?? 0,
            messageCount: data.messageCount ?? 0,
            importedToolCount: data.importedToolCount ?? 0,
          });
        } catch (err) {
          return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
        }
      }

      let bundle;
      try { bundle = await this.exportSessionBundle(session.id); }
      catch (error) { return c.json({ error: String(error) }, 409); }
      const cloned = await this.importSessionBundle(bundle, '（已接管）');
      if (body.targetNodeId && body.targetNodeId !== this.config.runtimeId) {
        cloned.session.executionNodeId = body.targetNodeId;
        this.store.saveSession(cloned.session);
      }
      return c.json({
        ok: true,
        mode: 'local_clone',
        ...cloned,
      });
    });

    // 8. Real Workspace File Browser & Preview (supports both local and connected remote nodes!)
    this.app.get('/api/v2/sessions/:id/files', async (c) => {
      const session = this.store.getSession(c.req.param('id'));
      if (!session) return c.json({ error: '会话不存在' }, 404);
      if (session.executionNodeId !== this.config.runtimeId) {
        try {
          const remote = await this.dispatchToLocalNode<{
            workspaceDir: string;
            files: Array<{ path: string; size: number; modifiedAt: string }>;
          }>(session.executionNodeId, {
            type: 'remote.fs_list',
            workspaceDir: session.workspaceDir,
          });
          return c.json(remote);
        } catch (err) {
          return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
        }
      }
      const root = path.resolve(session.workspaceDir);
      const files: Array<{ path: string; size: number; modifiedAt: string }> = [];

      async function walk(dir: string, depth: number) {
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
      }

      await fs.mkdir(root, { recursive: true });
      await walk(root, 1);
      return c.json({ workspaceDir: root, files: files.sort((a, b) => a.path.localeCompare(b.path)) });
    });

    this.app.get('/api/v2/sessions/:id/file', async (c) => {
      const session = this.store.getSession(c.req.param('id'));
      if (!session) return c.json({ error: '会话不存在' }, 404);
      const rel = c.req.query('path') ?? '';
      if (session.executionNodeId !== this.config.runtimeId) {
        try {
          const remote = await this.dispatchToLocalNode<{ path: string; content: string }>(
            session.executionNodeId,
            {
              type: 'remote.fs_read',
              relPath: rel,
              workspaceDir: session.workspaceDir,
            },
          );
          return c.json(remote);
        } catch (err) {
          return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
        }
      }
      try {
        const abs = await safeResolveReal(session.workspaceDir, rel);
        const st = await fs.stat(abs);
        if (!st.isFile()) return c.json({ error: '目标不是常规文件' }, 400);
        if (st.size > 4 * 1024 * 1024) return c.json({ error: '文件过大，超过预览上限' }, 400);
        const content = await fs.readFile(abs, 'utf8');
        return c.json({ path: rel, content: content.slice(0, 100_000) });
      } catch (err) {
        const msg = err instanceof Error ? err.message : '';
        if (msg.includes('越界')) return c.json({ error: msg }, 400);
        return c.json({ error: '无法读取文件' }, 404);
      }
    });

    this.app.get('/api/v2/sessions/:id/workspace-context', async (c) => {
      const session = this.store.getSession(c.req.param('id'));
      if (!session) return c.json({ error: '会话不存在' }, 404);
      if (session.executionNodeId !== this.config.runtimeId) {
        return c.json({ rulesFile: null, skills: [] });
      }
      const ctx = await loadWorkspaceProjectContext(session.workspaceDir, this.config.dataDir);
      return c.json(ctx);
    });

    // 9. Unified Substrate Plugin Center + MCP Servers + Tools Workshop + Automations
    this.app.get('/api/v2/mcp/servers', (c) => {
      return c.json({ servers: this.mcpManager.listServers() });
    });

    this.app.post('/api/v2/mcp/servers', async (c) => {
      try {
        const body = (await c.req.json()) as McpServerConfigInput;
        const server = await this.mcpManager.upsertServer(body);
        return c.json({ ok: true, server });
      } catch (err) {
        return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
      }
    });

    this.app.post('/api/v2/mcp/servers/:id/toggle', async (c) => {
      try {
        const body = (await c.req.json()) as { enabled: boolean };
        const server = await this.mcpManager.toggleServer(c.req.param('id'), Boolean(body.enabled));
        return c.json({ ok: true, server });
      } catch (err) {
        return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
      }
    });

    this.app.post('/api/v2/mcp/servers/:id/refresh', async (c) => {
      try {
        const server = await this.mcpManager.refreshServer(c.req.param('id'));
        return c.json({ ok: true, server });
      } catch (err) {
        return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
      }
    });

    this.app.delete('/api/v2/mcp/servers/:id', async (c) => {
      await this.mcpManager.deleteServer(c.req.param('id'));
      return c.json({ ok: true });
    });

    // Scheduled Automations (Cron)
    this.app.get('/api/v2/automations', (c) => {
      return c.json({ jobs: this.store.listScheduledJobs() });
    });

    this.app.post('/api/v2/automations', async (c) => {
      try {
        const body = (await c.req.json()) as {
          name: string;
          cronExpression: string;
          prompt: string;
          workspaceDir?: string;
          providerId?: string;
          model?: string;
          enabled?: boolean;
        };
        const job = this.scheduler.createJob(body);
        return c.json({ ok: true, job });
      } catch (err) {
        return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
      }
    });

    this.app.patch('/api/v2/automations/:id', async (c) => {
      try {
        const body = (await c.req.json()) as {
          name?: string;
          cronExpression?: string;
          prompt?: string;
          enabled?: boolean;
          workspaceDir?: string;
        };
        const job = this.scheduler.updateJob(c.req.param('id'), body);
        return c.json({ ok: true, job });
      } catch (err) {
        return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
      }
    });

    this.app.post('/api/v2/automations/:id/run-now', async (c) => {
      try {
        const job = await this.scheduler.runJob(c.req.param('id'));
        return c.json({ ok: true, job });
      } catch (err) {
        return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
      }
    });

    this.app.delete('/api/v2/automations/:id', (c) => {
      this.store.deleteScheduledJob(c.req.param('id'));
      return c.json({ ok: true });
    });

    this.app.get('/api/v2/plugins', (c) => {
      return c.json({
        epoch: this.kernel.currentEpoch,
        plugins: this.pluginCenter.listPlugins(),
      });
    });

    this.app.post('/api/v2/plugins/:id/toggle', async (c) => {
      try {
        const id = decodeURIComponent(c.req.param('id'));
        const body = (await c.req.json()) as { enabled: boolean };
        const plugin = await this.pluginCenter.togglePlugin(id, Boolean(body.enabled));
        return c.json({ ok: true, plugin, epoch: this.kernel.currentEpoch });
      } catch (err) {
        return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
      }
    });

    this.app.get('/api/v2/plugins/vision-model/settings', c => c.json(this.pluginCenter.visionModels!.settings()));
    this.app.put('/api/v2/plugins/vision-model/settings', async c => {
      try {
        const body = await c.req.json<{providerId:string; model:string} | null>();
        if (this.pluginCenter.isEnabled('core:vision-model'))
          return c.json({error:'请先停用独立视觉模型，再更改配置'},409);
        return c.json(this.pluginCenter.visionModels!.save(body));
      } catch (error) {
        return c.json({error:error instanceof Error ? error.message : '保存视觉模型失败'},400);
      }
    });

    this.app.get('/api/v2/plugins/web-search/settings', (c) => {
      return c.json({ settings: this.pluginCenter.getWebSearchPublicSettings() });
    });

    this.app.put('/api/v2/plugins/web-search/settings', async (c) => {
      try {
        const body = (await c.req.json()) as {
          provider?: WebSearchProviderKind;
          apiKey?: string;
          baseUrl?: string;
        };
        const settings = this.pluginCenter.updateWebSearchSettings(body);
        return c.json({ ok: true, settings });
      } catch (err) {
        return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
      }
    });

    this.app.delete('/api/v2/plugins/web-search/settings', async (c) => {
      try {
        const settings = await this.pluginCenter.deleteWebSearchKey();
        return c.json({ ok: true, settings });
      } catch (err) {
        return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
      }
    });

    this.app.post('/api/v2/plugins/web-search/test', async (c) => {
      try {
        const body = (await c.req.json().catch(() => ({}))) as {
          provider?: WebSearchProviderKind;
          apiKey?: string;
          baseUrl?: string;
        };
        const res = await this.pluginCenter.testWebSearch(body);
        return c.json(res);
      } catch (err) {
        return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
      }
    });

    this.app.put('/api/v2/plugins/web-fetch/settings', async (c) => {
      try {
        const body = (await c.req.json()) as {
          mode?: WebFetchMode;
          deepseekBaseUrl?: string;
        };
        const settings = this.pluginCenter.updateWebFetchSettings(body);
        return c.json({ ok: true, settings });
      } catch (err) {
        return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
      }
    });

    this.app.put('/api/v2/plugins/terminal/settings', async (c) => {
      try {
        const body = (await c.req.json()) as {
          sandboxMode?: TerminalSandboxMode;
          networkIsolated?: boolean;
          failClosed?: boolean;
        };
        const settings = this.pluginCenter.updateTerminalSettings(body);
        return c.json({ ok: true, settings });
      } catch (err) {
        return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
      }
    });

    // Append-only Event Audit Log & Real Token/Cache Stats
    this.app.get('/api/v2/events', (c) => {
      const taskId = c.req.query('taskId') || undefined;
      const kind = c.req.query('kind') || undefined;
      const limit = Number(c.req.query('limit') ?? 100);
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1000) {
        return c.json({ error: 'limit must be an integer between 1 and 1000' }, 400);
      }
      const afterId = c.req.query('afterId');
      if (afterId !== undefined) {
        const page = this.store.replayEvents(afterId, taskId, kind, limit);
        if (!page) return c.json({ error: 'Unknown event cursor' }, 400);
        return c.json(page);
      }
      return c.json({
        events: this.store.listEvents({ taskId, kind, limit }),
        chain: this.store.verifyEventChain(),
        stats: this.store.getUsageStats(),
      });
    });

    // Declarative Profile Export / Import (zero secrets)
    this.app.get('/api/v2/profile/export', (c) => {
      const profile = exportDeclarativeProfile({
        runtimeName: this.config.runtimeName,
        store: this.store,
        pluginCenter: this.pluginCenter,
        mcpManager: this.mcpManager,
      });
      return c.json({ ok: true, profile });
    });

    this.app.post('/api/v2/profile/import', async (c) => {
      try {
        const body = (await c.req.json()) as { profile: DeclarativeOAgentProfile };
        const res = await importDeclarativeProfile({
          profile: body.profile,
          store: this.store,
          pluginCenter: this.pluginCenter,
          toolManager: this.toolManager,
          scheduler: this.scheduler,
        });
        return c.json({ ok: true, ...res });
      } catch (err) {
        return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
      }
    });

    this.app.get('/api/v2/tools', (c) => {
      return c.json({
        epoch: this.kernel.currentEpoch,
        tools: this.toolManager.listAllTools(),
        hotSwaps: this.kernel.getHotSwapHistory(),
      });
    });

    this.app.post('/api/v2/tools/create', async (c) => {
      try {
        const body = (await c.req.json()) as {
          name: string;
          description: string;
          sourceCode: string;
          sampleInput?: Record<string, unknown>;
          tier?: 'L1_FRAGMENT' | 'L3_RELEASE';
          permissions?: Partial<PermissionManifest>;
        };
        const res = await this.toolManager.createTool({
          name: body.name,
          description: body.description,
          sourceCode: body.sourceCode,
          sampleInput: body.sampleInput ?? {},
          tier: body.tier,
          permissions: body.permissions,
        });
        return c.json({
          ok: true,
          tool: res.tool,
          sampleOutput: res.sampleOutput,
          durationMs: res.durationMs,
        });
      } catch (err) {
        return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
      }
    });

    this.app.patch('/api/v2/tools/:id', async (c) => {
      try {
        const id = c.req.param('id');
        const body = (await c.req.json()) as {
          description?: string;
          sourceCode?: string;
          sampleInput?: Record<string, unknown>;
          permissions?: Partial<PermissionManifest>;
          note?: string;
        };
        const res = await this.toolManager.updateTool(id, body);
        return c.json({
          ok: true,
          tool: res.tool,
          sampleOutput: res.sampleOutput,
          durationMs: res.durationMs,
        });
      } catch (err) {
        return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
      }
    });

    this.app.post('/api/v2/tools/:id/test', async (c) => {
      try {
        const id = c.req.param('id');
        const body = (await c.req.json().catch(() => ({}))) as {
          input?: Record<string, unknown>;
          sourceCode?: string;
          permissions?: Partial<PermissionManifest>;
          sessionId?: string;
        };
        const session = body.sessionId ? this.store.getSession(body.sessionId) : undefined;
        const res = await this.toolManager.testTool(id, {
          input: body.input,
          sourceCode: body.sourceCode,
          permissions: body.permissions,
          workspaceDir: session?.workspaceDir,
        });
        return c.json(res);
      } catch (err) {
        return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
      }
    });

    this.app.post('/api/v2/tools/:id/promote', async (c) => {
      try {
        const id = c.req.param('id');
        const body = (await c.req.json().catch(() => ({}))) as {
          permissions?: Partial<PermissionManifest>;
          assertions?: ToolAssertion[];
        };
        const res = await this.toolManager.promoteTool(id, {
          permissions: body.permissions,
          assertions: body.assertions,
        });
        return c.json({ ok: true, tool: res.tool, replayPassed: res.replayPassed });
      } catch (err) {
        return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
      }
    });

    this.app.post('/api/v2/tools/:id/assertions', async (c) => {
      try {
        const id = c.req.param('id');
        const body = (await c.req.json()) as { assertions: ToolAssertion[] };
        this.toolManager.setAssertions(id, body.assertions);
        return c.json({ ok: true });
      } catch (err) {
        return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
      }
    });

    this.app.post('/api/v2/tools/:id/secrets', async (c) => {
      try {
        const id = c.req.param('id');
        const body = (await c.req.json()) as { name: string; value: string };
        this.toolManager.setSecret(id, body.name, body.value);
        return c.json({ ok: true });
      } catch (err) {
        return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
      }
    });

    this.app.post('/api/v2/tools/:id/toggle', async (c) => {
      try {
        const id = c.req.param('id');
        const body = (await c.req.json()) as { enabled: boolean };
        const tool = await this.toolManager.setEnabled(id, Boolean(body.enabled));
        return c.json({ ok: true, tool });
      } catch (err) {
        return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
      }
    });

    this.app.post('/api/v2/tools/:id/rollback', async (c) => {
      try {
        const id = c.req.param('id');
        const body = (await c.req.json()) as { version: string };
        if (!body.version) return c.json({ error: '请指定要回滚的目标版本号' }, 400);
        const tool = await this.toolManager.rollbackTool(id, body.version);
        return c.json({ ok: true, tool });
      } catch (err) {
        return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
      }
    });

    this.app.delete('/api/v2/tools/:id', async (c) => {
      await this.toolManager.deleteTool(c.req.param('id'));
      return c.json({ ok: true });
    });

    // 10. Experience Notes (Human-readable Memory / Wiki)
    this.app.get('/api/v2/notes', (c) => {
      return c.json({ notes: this.store.listNotes() });
    });

    this.app.post('/api/v2/notes', async (c) => {
      const body = (await c.req.json()) as Partial<ExperienceNote>;
      if (!body.title?.trim() || !body.content?.trim()) {
        return c.json({ error: '标题和内容不能为空' }, 400);
      }
      const now = new Date().toISOString();
      const constraints = body.envConstraints ?? {};
      const validList = (v: unknown) => v === undefined || (Array.isArray(v) && v.length <= 50 && v.every(x => typeof x === 'string' && x.trim() && x.length < 128));
      if (!validList(body.tags) || !validList(constraints.os) || !validList(constraints.requiredCapabilities) ||
          !validList(constraints.runtimeKind) || constraints.runtimeKind?.some(k => !['local','cloud'].includes(k))) {
        return c.json({ error: '标签和环境条件无效' }, 400);
      }
      const note: ExperienceNote = {
        envConstraints: constraints,
        id: body.id ?? newId('note'),
        title: body.title.trim(),
        tags: body.tags ?? [],
        content: body.content.trim(),
        sourceSessionId: body.sourceSessionId,
        enabled: body.enabled ?? true,
        createdAt: now,
        updatedAt: now,
      };
      this.store.saveNote(note);
      return c.json({ note: this.store.listNotes().find(n => n.id === note.id) });
    });

    this.app.post('/api/v2/sessions/:id/summarize-note', async (c) => {
      const session = this.store.getSession(c.req.param('id'));
      if (!session) return c.json({ error: '会话不存在' }, 404);
      const msgs = this.store.listMessages(session.id);
      if (msgs.length === 0) return c.json({ error: '会话暂无消息可总结' }, 400);

      let modelClient;
      try {
        modelClient = this.resolveModelClient(session.providerId);
      } catch (err) {
        return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
      }

      const transcript = msgs
        .slice(-16)
        .map((m) => `${m.role === 'user' ? '用户' : '助手'}: ${m.content.slice(0, 800)}`)
        .join('\n\n');

      const completion = await modelClient.complete({
        messages: [
          {
            role: 'system',
            content: '请从以下对话中提炼一条可复用的操作经验笔记（Markdown格式，包含关键步骤与避坑点，200字以内）。',
          },
          { role: 'user', content: transcript },
        ],
      });

      const now = new Date().toISOString();
      const note: ExperienceNote = {
        id: newId('note'),
        title: `${session.title} · 经验总结`,
        tags: ['自动总结'],
        content: completion.content.trim(),
        sourceSessionId: session.id,
        enabled: false,
        createdAt: now,
        updatedAt: now,
      };
      this.store.saveNote(note);
      return c.json({ note: this.store.listNotes().find(n => n.id === note.id) });
    });

    this.app.get('/api/v2/notes/:id/history', c => c.json({ history: this.store.noteHistory(c.req.param('id')) }));
    this.app.post('/api/v2/notes/:id/restore/:version', c => {
      const id = c.req.param('id');
      const prior = this.store.noteHistory(id).find(n => n.version === Number(c.req.param('version')));
      if (!prior) return c.json({ error: '找不到历史版本' }, 404);
      this.store.saveNote({ ...prior, updatedAt: new Date().toISOString() });
      return c.json({ note: this.store.listNotes().find(n => n.id === id) });
    });

    this.app.delete('/api/v2/notes/:id', (c) => {
      this.store.deleteNote(c.req.param('id'));
      return c.json({ ok: true });
    });

    // Serve built Web UI
    if (this.config.webDistDir) {
      this.app.use('/*', serveStatic({ root: this.config.webDistDir }));
      this.app.get('*', serveStatic({ path: path.join(this.config.webDistDir, 'index.html') }));
    }
  }
}

export type { CapabilityContract };
