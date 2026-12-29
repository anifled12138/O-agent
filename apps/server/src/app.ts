import { timingSafeEqual } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { promises as fs } from 'node:fs';
import { Hono } from 'hono';
import { cors } from 'hono/cors';
import type { WebSocket } from 'ws';
import {
  newId,
  type CapabilityContract,
  type RuntimeNodeInfo,
  type WsControlMessage,
} from '@harness/protocol';
import { Microkernel } from '@harness/kernel';
import {
  allowsEffort,
  createModelClient,
  defaultWindow,
  inferModelDefaults,
  keyOptional,
  SecretVault,
} from '@harness/provider';
import { BootstrapEngine } from '@harness/bootstrap';
import { captureWorkspaceSnapshot, restoreWorkspaceSnapshot } from '@harness/dag';
import { RuntimeHookRegistry, SteeringQueue } from '@harness/runtime';
import { ApprovalBroker } from './approval.js';
import {
  HarnessStore,
  type ChatSession,
  type ExperienceNote,
  type StoredCustomTool,
  type StoredMessage,
} from './store.js';
import { runIsolatedSubagentTurn, runRealAgentTurn } from './agent-runner.js';
import { AsyncTaskCoordinator } from './plugins/async-tasks.js';
import { TraceCrystallizerManager } from './plugins/trace-crystallizer.js';
import { AcceptanceContractManager } from './plugins/acceptance-contract.js';
import { PluginBundleManager } from './plugin-bundle.js';
import { ToolWorkshopManager } from './tool-manager.js';
import { PluginCenter } from './plugin-center.js';
import { McpManager } from './mcp-manager.js';
import { CronScheduler } from './scheduler.js';
import { InteractionBroker } from './interaction.js';
import { ActiveRunManager } from './run-manager.js';
import { CloudLinkClient, type CloudLinkConfig } from './cloud-link.js';
import { BranchStagingManager } from './plugins/branch-staging.js';
import { VisionModels } from './plugins/vision-model.js';
import {
  API_ROUTE_REGISTRARS,
  registerStaticWebRoutes,
  type ConnectedLocalNode,
  type LocalNodeDispatchPayload,
  type ServerRouteContext,
  type StoredCloudLinkSetting,
} from './routes/index.js';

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

/**
 * Production O-Agent Server Control Plane.
 * All HTTP/SSE endpoints live in modular route files under `apps/server/src/routes/*`
 * so parallel development tracks never collide on this composition root.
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
            interactionEnabled: false,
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
    this.pluginBundleManager = new PluginBundleManager(this.kernel, this.store, pluginsRootDir, this.vault);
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
      new VisionModels(this.store, (provider, model) => this.resolveModelClient(provider, model)),
      {
        pluginBundleManager: this.pluginBundleManager,
        approvalBroker: this.approvalBroker,
        interactionBroker: this.interactionBroker,
        dataDir: this.config.dataDir,
      },
    );

    // Reactive Wakeup Dispatcher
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
    this.runManager.onIdle = (id) => {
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
        if (
          !this.store.runtime.getActiveLease(id) &&
          this.store.getSession(id) &&
          !this.store.runtime.pendingEffects(id).length
        ) {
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
    payload: LocalNodeDispatchPayload,
    timeoutMs = 30_000,
  ): Promise<T> {
    const entry = this.localNodes.get(nodeId);
    if (!entry || entry.info.status === 'offline' || entry.ws.readyState !== 1) {
      return Promise.reject(new Error(`目标设备 "${nodeId}" 当前离线，请确认本地桌面端已连接云端`));
    }
    if (
      entry.info.sessionTransfer !== true &&
      (payload.type === 'remote.list_sessions' || payload.type === 'remote.export_session')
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
    if (
      session.activeBranchId ||
      this.store.runtime.getActiveLease(sessionId) ||
      this.store.async.listRunningTasks(sessionId).length
    ) {
      throw new Error('请先结束运行、后台任务和探索分支');
    }
    return this.runManager.withIdleSession(sessionId, async () => {
      const snap = await captureWorkspaceSnapshot(session.workspaceDir, true);
      this.store.runtime.assertReconciled(sessionId);
      const latest = this.store.getSession(sessionId);
      if (
        !latest ||
        latest.activeBranchId ||
        latest.updatedAt !== session.updatedAt ||
        this.store.async.listRunningTasks(sessionId).length ||
        this.store.runtime.getActiveLease(sessionId)
      ) {
        throw new Error('会话在复制期间发生变更，请重试');
      }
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
          planSteps: session.planSteps.map((s) => ({ ...s, checkpointId: undefined })),
          permissionProfile: session.permissionProfile,
          compactedSummary: session.compactedSummary,
          model: session.model,
        },
        messages: this.store.listMessages(session.id).map((m) => ({ ...m, checkpointId: undefined })),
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
    if (bundle.bundleVersion !== 3 || bundle.mode !== 'workspace_copy') {
      throw new Error('不支持旧版迁移包，请升级源设备并重新导出');
    }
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
      planSteps: Array.isArray(bundle.session?.planSteps)
        ? bundle.session.planSteps.map((step) => ({ ...step, checkpointId: undefined }))
        : [],
      createdAt: now,
      updatedAt: now,
    };
    this.store.saveSession(handedSession);

    const msgs = Array.isArray(bundle.messages) ? bundle.messages : [];
    for (const m of msgs) {
      this.store.saveMessage({ ...m, checkpointId: undefined, id: newId('msg'), sessionId: newSessionId });
    }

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
    if (!keyOptional(picked.kind, picked.baseUrl) && !picked.encryptedApiKey) {
      throw new Error(`模型 "${picked.name}" 尚未填写 API Key，请在「设置与设备」中补充。`);
    }
    const apiKey = picked.encryptedApiKey ? this.vault.decrypt(picked.encryptedApiKey) : undefined;
    const activeModel = modelOverride?.trim() || picked.model || picked.enabledModels[0];
    const matchedOpt =
      picked.models.find((m) => m.id === activeModel) ??
      this.store.modelPolicy(picked.kind, picked.baseUrl, {
        ...inferModelDefaults(activeModel),
        id: activeModel,
        enabled: true,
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

    const routeCtx: ServerRouteContext = {
      config: this.config,
      extraOrigins,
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
      localNodes: this.localNodes,
      getSelfNodeInfo: () => this.getSelfNodeInfo(),
      getDefaultWorkspacesRoot: () => this.getDefaultWorkspacesRoot(),
      isValidAuthToken: (candidate) => this.isValidAuthToken(candidate),
      dispatchToLocalNode: (nodeId, payload, timeoutMs) => this.dispatchToLocalNode(nodeId, payload, timeoutMs),
      buildRemoteToolExecutor: (session) => this.buildRemoteToolExecutor(session),
      exportSessionBundle: (sessionId) => this.exportSessionBundle(sessionId),
      importSessionBundle: (bundle, titleSuffix) => this.importSessionBundle(bundle, titleSuffix),
      resolveModelClient: (providerId, modelOverride, effort) =>
        this.resolveModelClient(providerId, modelOverride, effort),
    };

    for (const register of API_ROUTE_REGISTRARS) {
      register(this.app, routeCtx);
    }
    registerStaticWebRoutes(this.app, routeCtx);
  }
}

export type { CapabilityContract };
