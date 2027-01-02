import os from 'node:os';
import path from 'node:path';
import { promises as fs } from 'node:fs';
import { newId, type RuntimeNodeInfo } from '@harness/protocol';
import { Microkernel } from '@harness/kernel';
import {
  allowsEffort,
  createModelClient,
  inferModelDefaults,
  initModelCatalogCache,
  keyOptional,
  SecretVault,
} from '@harness/provider';
import { BootstrapEngine } from '@harness/bootstrap';
import { RuntimeHookRegistry, SteeringQueue } from '@harness/runtime';
import { ApprovalBroker } from './approval.js';
import { HarnessStore, type ChatSession } from './store.js';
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
import type { ServerRouteContext, StoredCloudLinkSetting } from './routes/index.js';
import type { SessionTransferBundle } from './app-session-transfer.js';
import { providerApiKey } from './store-providers.js';

export interface ServerConfig {
  confirmExtensionAccess?: (detail: string, code?: string) => Promise<boolean>;
  dataDir: string;
  webDistDir?: string;
  runtimeId: string;
  runtimeName: string;
  runtimeKind: 'cloud' | 'local';
  authToken?: string;
  masterSecret: string;
  fallbackMasterSecrets?: string[];
}

export abstract class ServerBootstrap {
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
  protected readonly ephemeralPluginsDir?: string;

  abstract getSelfNodeInfo(): RuntimeNodeInfo;
  abstract exportSessionBundle(sessionId: string): Promise<SessionTransferBundle>;
  protected abstract buildRemoteToolExecutor(session: ChatSession): ReturnType<ServerRouteContext['buildRemoteToolExecutor']>;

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
        listSessions: () => this.store.listSessions().filter(s => s.executionNodeId === this.config.runtimeId)
          .map(({ id, title, updatedAt, status, messageCount, planSteps }) =>
            ({ id, title, updatedAt, status, messageCount, planSteps: planSteps.map(({ id }) => ({ id })) })),
        sessionContext: sid => this.runManager.withIdleSession(sid, async () => {
          const session = this.store.getSession(sid);
          if (!session || session.executionNodeId !== this.config.runtimeId || session.activeBranchId ||
              this.store.runtime.getActiveLease(sid) || this.store.async.listRunningTasks(sid).length)
            throw new Error('源设备会话不可用或仍在运行');
          this.store.runtime.assertReconciled(sid);
          this.store.workspace.assertNoRewrite(sid);
          return {
            id: sid, title: session.title, workspaceDir: session.workspaceDir, summary: session.compactedSummary,
            messages: this.store.listMessages(sid).filter(m => m.role === 'user' || m.role === 'assistant')
              .map(({ role, content, createdAt }) => ({ role, content, createdAt })),
          };
        }),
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
        this.store.createSession(session);
      }
      const modelClient = this.resolveModelClient(session.providerId, session.model);
      let finalReply = '';
      let finalRunStatus: import('@harness/protocol').RunStatus | undefined;
      let runError: unknown = null;
      const activeRun = this.runManager.startRun(session.id, async ({ signal, emit, runId }) => {
        try {
          const msg = await runRealAgentTurn({
            runId,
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
    this.crystallizer = new TraceCrystallizerManager(this.store, this.asyncCoordinator, this.kernel);
    this.acceptanceContract = new AcceptanceContractManager(this.store);
    const pluginsRootDir =
      this.config.dataDir === ':memory:'
        ? path.join(os.tmpdir(), `o-agent-plugins-${this.config.runtimeId}-${newId('plug')}`)
        : path.join(this.config.dataDir, 'plugins');
    if (this.config.dataDir === ':memory:') {
      this.ephemeralPluginsDir = pluginsRootDir;
    }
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

    this.wireDispatchers();
  }

  private wireDispatchers() {
    this.runManager.suspension = {
      get: id => this.store.getSetting<boolean>('async-stop:' + id, false),
      set: (id, stopped) => {
        const key = 'async-stop:' + id;
        this.store.setSetting(key, stopped);
        if (this.store.getSetting(key, !stopped) !== stopped) throw new Error('Stop persistence failed');
      },
    };
    this.asyncCoordinator.setTaskEventListener((id, event) => this.runManager.broadcastEvent(id, event));
    const dispatch = (sessionId: string, content: string, inboxIds: string[], wakeup: boolean) => {
      const session = this.store.getSession(sessionId);
      if (!session || this.store.runtime.pendingEffects(sessionId).length || this.store.runtime.getActiveLease(sessionId) ||
          (wakeup && !this.kernel.services.has('async.coordinator'))) return;
      const modelClient = this.resolveModelClient(session.providerId, session.model);
      this.runManager.startRun(sessionId, async ({ signal, emit, runId }) => {
        if (wakeup) emit({ type: 'wakeup_triggered', sessionId, summary: '后台任务通知 ' + inboxIds.length });
        await runRealAgentTurn({
          runId,
          interactive: true,
          ...(wakeup && { taskMode: 'continue' as const, initialGuidance: content }),
          session,
          userContent: wakeup ? '继续当前任务' : content,
          inboxIds,
          modelClient,
          kernel: this.kernel,
          bootstrap: this.bootstrap,
          toolManager: this.toolManager,
          branchManager: this.branchManager,
          asyncCoordinator: this.asyncCoordinator,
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
    };
    this.asyncCoordinator.setWakeupDispatcher(async (id, prompt, ids) => dispatch(id, prompt, ids, true));
    this.runManager.setFollowUpDispatcher(async (id, content, inboxId) => dispatch(id, content, [inboxId], false));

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
  }

  protected async initialize(options?: { readOnly?: boolean; resumeInbox?: boolean }): Promise<void> {
    if (!options?.readOnly) {
      await this.store.workspace.resumeRewrites();
      this.store.runtime.recoverOrphanedRunsOnBoot(this.config.runtimeId);
      this.store.async.recoverOrphanedTasksOnBoot(this.config.runtimeId);
      if (this.config.dataDir !== ':memory:') {
        await initModelCatalogCache({
          cacheFilePath: path.join(this.config.dataDir, 'model-catalog-cache.json'),
        });
      }
    }
    await this.pluginCenter.init();
    await this.pluginBundleManager.init();
    await this.mcpManager.init();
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

  getDefaultWorkspacesRoot(): string {
    const configured = process.env.HARNESS_WORKSPACES_DIR?.trim();
    if (configured && this.config.dataDir !== ':memory:') {
      if (!path.isAbsolute(configured)) throw new Error('HARNESS_WORKSPACES_DIR 需要绝对路径');
      return path.resolve(configured);
    }
    return this.config.dataDir === ':memory:'
      ? path.join(os.tmpdir(), 'o-agent-workspaces')
      : path.join(this.config.dataDir, 'workspaces');
  }

  protected resolveModelClient(providerId?: string | null, modelOverride?: string | null, effort?: string) {
    const providers = this.store.listProviders();
    const picked = (providerId ? providers.find((p) => p.id === providerId) : undefined) ?? providers[0];
    if (!picked) {
      throw new Error('还没有配置大模型 API，请先点击左下角「设置与设备」添加模型密钥。');
    }
    if (!keyOptional(picked.kind, picked.baseUrl) && !picked.encryptedApiKey) {
      throw new Error(`模型 "${picked.name}" 尚未填写 API Key，请在「设置与设备」中补充。`);
    }
    const apiKey = providerApiKey(picked, this.vault);
    const activeModel = modelOverride?.trim() || picked.model || picked.enabledModels[0];
    const matchedOpt =
      picked.models.find((m) => m.id === activeModel) ??
      this.store.modelPolicy(picked.kind, picked.baseUrl, {
        ...inferModelDefaults(activeModel, picked.kind),
        id: activeModel,
        enabled: true,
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
      limits: matchedOpt.limits,
      effort: effort ?? matchedOpt.effort,
      apiKey,
    });
  }
}
