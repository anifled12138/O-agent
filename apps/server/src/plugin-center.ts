import { webFetchPortableSource } from './plugins/portable-web-fetch.js';
import { contextCompactorPlugin } from './plugins/context-compactor.js';
import { runtimeEnginePlugins, runtimeRegistry } from './plugins/runtime-engines.js';
import { bootstrapPlugin, interactionPlugin, planPlugin, subagentsPlugin, uiArtifactsPlugin, uiArtifactsPortableSource } from './plugins/meta-tools.js';
import type { VisionModels } from './plugins/vision-model.js';
import type { ApprovalBroker } from './approval.js';
import type { InteractionBroker } from './interaction.js';
import type { PluginBundleManager } from './plugin-bundle.js';
import { browserPlugin } from './plugins/browser.js';
import { visionBridgePlugin } from './plugins/vision-bridge.js';
import {
  createTerminalPlugin,
  createWebFetchPlugin,
  executeWebFetch,
  createWebSearchPlugin,
  createWorkspaceFsPlugin,
  createWorkspaceSearchPlugin,
  DEEPSEEK_FETCH_URL,
  DEEPSEEK_SEARCH_URL,
  detectBwrapAvailable,
  EXA_SEARCH_URL,
  executeWebSearch,
  TAVILY_SEARCH_URL,
  type KernelPlugin,
  type Microkernel,
  type TerminalSandboxConfig,
  type TerminalSandboxMode,
  type WebFetchConfig,
  type WebFetchMode,
  type WebSearchConfig,
  type WebSearchProviderKind,
} from '@harness/kernel';
import type { SecretVault } from '@harness/provider';
import { createProgressAdvisor, type RuntimeHookRegistry } from '@harness/runtime';
import type { HarnessStore } from './store.js';
import { createWorkspaceAttributionPlugin } from './plugins/workspace-attribution.js';
import { createBranchStagingPlugin, type BranchStagingManager } from './plugins/branch-staging.js';
import { wikiPlugin } from './plugins/domain-wiki.js';
import { recoveryPlugin } from './plugins/recovery-planner.js';
import { createFailureImmunityPlugin } from './plugins/failure-immunity.js';
import { createAsyncTasksPlugin, type AsyncTaskCoordinator } from './plugins/async-tasks.js';
import { createTraceCrystallizerPlugin, type TraceCrystallizerManager } from './plugins/trace-crystallizer.js';
import {
  createAcceptanceContractPlugin,
  type AcceptanceContractManager,
} from './plugins/acceptance-contract.js';
import { TRACK_PLUGIN_REGISTRARS } from './plugins/extensions/index.js';
import { withDeferredTools } from './plugins/extensions/track2-code-intel.js';
import { createToolSearchPlugin } from './plugins/tool-search.js';
import type { PortablePluginSource } from './plugin-registry/portable-source.js';
import { satisfiesVersion } from './plugins/extensions/track9-plugin-lifecycle.js';

export interface WebSearchPublicSettings {
  provider: WebSearchProviderKind;
  baseUrl: string;
  configured: boolean;
  hasDedicatedKey: boolean;
  usingSharedDeepSeekKey: boolean;
  keyHint?: string;
}

export interface WebFetchPublicSettings {
  mode: WebFetchMode;
  deepseekAvailable: boolean;
  deepseekBaseUrl: string;
}

export interface TerminalPublicSettings {
  sandboxMode: TerminalSandboxMode;
  networkIsolated: boolean;
  failClosed: boolean;
  bwrapAvailable: boolean;
  platform: string;
}

interface StoredWebSearchConfig {
  provider: WebSearchProviderKind;
  baseUrl?: string;
  encryptedApiKey?: string;
}

interface StoredWebFetchConfig {
  mode: WebFetchMode;
  deepseekBaseUrl?: string;
}

export interface SubstratePluginInfo {
  origin: 'system';
  version: string;
  id: string;
  name: string;
  description: string;
  category: 'workspace' | 'terminal' | 'web' | 'interaction' | 'runtime';
  enabled: boolean;
  lifecycleState?: 'mounted' | 'suspended' | 'unmounted';
  requires?: string[];
  replaceable: true;
  tools: string[];
  configurable?: boolean;
  requiresConfig?: boolean;
  configured?: boolean;
  webSearchSettings?: WebSearchPublicSettings;
  webFetchSettings?: WebFetchPublicSettings;
  terminalSettings?: TerminalPublicSettings;
}

export interface RegisteredPluginSpec {
  origin?: 'system';
  /** Independently released system version; legacy specs fall back to the host version. */
  version?: string;
  portableSource?: PortablePluginSource;
  id: string;
  name: string;
  description: string;
  category: SubstratePluginInfo['category'];
  defaultEnabled: boolean;
  requires?: string[];
  tools: string[];
  configurable?: boolean;
  requiresConfig?: boolean;
  factory: () => KernelPlugin;
}

function maskKeyHint(key: string): string | undefined {
  const clean = key.trim();
  if (!clean) return undefined;
  if (clean.length <= 8) return `${clean.slice(0, 2)}••••`;
  return `${clean.slice(0, 4)}••••${clean.slice(-4)}`;
}

/**
 * Everything-as-a-Plugin Unified Registry.
 * Every substrate capability family is mounted/unmounted dynamically on Microkernel via Scope/Disposer
 * and can be toggled, configured, or hot-replaced without touching the agent loop.
 */
export class PluginCenter {
  private readonly specs = new Map<string, RegisteredPluginSpec & { origin: 'system'; version: string }>();
  private lifecycle = Promise.resolve();

  constructor(
    private readonly kernel: Microkernel,
    private readonly store: HarnessStore,
    private readonly vault: SecretVault,
    private readonly runtimeHooks?: RuntimeHookRegistry,
    private readonly branchManager?: BranchStagingManager,
    private readonly asyncCoordinator?: AsyncTaskCoordinator,
    private readonly crystallizer?: TraceCrystallizerManager,
    private readonly acceptanceContract?: AcceptanceContractManager,
    private readonly runtimeKind: 'cloud' | 'local' = 'local',
    readonly visionModels?: VisionModels,
    private readonly extras?: {
      pluginBundleManager?: PluginBundleManager;
      approvalBroker?: ApprovalBroker;
      interactionBroker?: InteractionBroker;
      dataDir?: string;
    },
  ) {
    kernel.provideService(kernel.rootScope, 'host.web_fetch',
      (args: Parameters<typeof executeWebFetch>[0], ctx: Parameters<typeof executeWebFetch>[1]) =>
        executeWebFetch(args, ctx, () => this.resolveWebFetchConfig()));
    runtimeRegistry(kernel, store);
    for (const spec of runtimeEnginePlugins()) this.registerSpec(spec);

    this.registerSpec({
      id: 'core:workspace-fs',
      name: '工作区文件读写',
      description: '提供工作区目录浏览、分页读取、写入与精确编辑（自动生成行级 Diff 与撤回快照）。',
      category: 'workspace',
      defaultEnabled: true,
      tools: ['list_files', 'read_file', 'write_file', 'edit_file'],
      factory: () => createWorkspaceFsPlugin({ includeLegacyAlias: false }),
    });

    this.registerSpec({
      id: 'core:tool-search',
      name: '按需发现工具',
      description: '默认只展示核心工具，用 tool_search 查找并激活会话内的其他工具。',
      category: 'runtime',
      defaultEnabled: true,
      tools: ['tool_search'],
      factory: () => createToolSearchPlugin(() => this.specs.values()),
    });

    this.registerSpec({
      id: 'core:workspace-search',
      name: '代码与文件检索',
      description: '跨平台原生内容检索（grep_search）与通配符找文件（glob_files），Windows/Linux 行为完全一致。',
      category: 'workspace',
      defaultEnabled: true,
      tools: ['grep_search', 'glob_files'],
      factory: () => createWorkspaceSearchPlugin(),
    });

    this.registerSpec({
      id: 'core:terminal',
      name: '受控终端与后台进程',
      description:
        '执行前台命令与管理后台长驻进程；Linux 云端支持 bubblewrap (bwrap) OS 级文件系统/网络硬隔离与 Fail-Closed 安全策略。',
      category: 'terminal',
      defaultEnabled: true,
      configurable: true,
      tools: ['run_command', 'manage_process', 'start_background_command', 'read_background_output', 'stop_background_command'],
      factory: () => createTerminalPlugin(() => this.resolveTerminalConfig()),
    });

    this.registerSpec({
      id: 'core:web-search',
      name: '联网搜索',
      description: '支持 DeepSeek 官方搜索（自动复用 DeepSeek API Key）、Exa Search、Tavily 或自定义端点，返回带引用摘要的实时结果。',
      category: 'web',
      defaultEnabled: false,
      tools: ['web_search'],
      configurable: true,
      requiresConfig: true,
      factory: () => createWebSearchPlugin(() => this.resolveWebSearchConfig()),
    });

    this.registerSpec({
      id: 'core:web-fetch',
      version: '1.0.0',
      name: '网页正文抓取',
      description: '抓取公开网页并返回干净 Markdown / 文本（支持 DeepSeek Fetch 引擎与本地直连自动回退，内置内网 SSRF 防护）。',
      category: 'web',
      defaultEnabled: true,
      tools: ['web_fetch'],
      configurable: true,
      portableSource: webFetchPortableSource(),
      factory: () => createWebFetchPlugin(() => this.resolveWebFetchConfig()),
    });

    this.registerSpec({
      id: 'core:context-compactor',
      name: '上下文压缩',
      description: '按会话或模型阈值压缩早期对话，支持指定保留重点。预算受限时使用本地摘要，原始记录仍保留。',
      category: 'runtime',
      defaultEnabled: true,
      tools: ['compact_context'],
      factory: contextCompactorPlugin,
    });

    this.registerSpec({
      id: 'core:plan',
      name: '任务计划',
      description: '维护任务步骤、依赖和进度，在本地完成步骤时保存工作区检查点。',
      category: 'runtime',
      defaultEnabled: true,
      tools: ['update_plan'],
      factory: planPlugin,
    });

    this.registerSpec({
      id: 'core:interaction',
      name: '结构化用户反问',
      description: '允许助手在需求不明确时通过选项卡片向你反问确认（ask_user），避免盲目猜测。',
      category: 'interaction',
      defaultEnabled: true,
      tools: ['ask_user'],
      factory: interactionPlugin,
    });

    this.registerSpec({
      id: 'core:subagents',
      name: '子代理工具入口',
      description: '向主助手提供创建子代理（spawn_subagent）和发送消息（message_subagent）的工具，执行由子代理调度运行时负责。',
      category: 'runtime',
      defaultEnabled: true,
      tools: ['spawn_subagent', 'message_subagent'],
      factory: subagentsPlugin,
    });

    this.registerSpec({
      id: 'core:bootstrap',
      name: '能力自举引擎',
      description:
        '赋予助手现场编写 L1/L3 工具、自我检查与热修复源码、确定性回放固化升级、沉淀项目 Skill 与注册定时任务的完整自举闭环。',
      category: 'runtime',
      defaultEnabled: true,
      tools: ['manage_plugin', 'create_tool', 'inspect_tool', 'update_tool', 'promote_tool', 'save_skill', 'register_automation'],
      factory: bootstrapPlugin,
    });

    this.registerSpec({
      id: 'core:ui-artifacts',
      version: '1.0.0',
      portableSource: uiArtifactsPortableSource(),
      name: '交互式视图自举 (UI Artifact)',
      description:
        '允许助手在对话中现场生成受控沙箱 HTML/SVG/JS 交互式卡片（实验图表、数据筛选表、架构图等），无需改宿主机前端代码。',
      category: 'interaction',
      defaultEnabled: true,
      tools: ['render_ui'],
      factory: uiArtifactsPlugin,
    });

    if (this.runtimeHooks) {
      const hooks = this.runtimeHooks;
      this.registerSpec({
        id: 'core:domain-wiki', name: '领域知识检索',
        description: '按任务、操作系统与工具匹配启用的笔记，最多注入 3 条，合计不超过 3000 字符。关闭后停止注入。',
        category: 'runtime', defaultEnabled: true, tools: [],
        factory: () => wikiPlugin(this.store, this.runtimeKind),
      });
      this.registerSpec({
        id: 'core:recovery-planner', name: '自适应恢复',
        description: '依据历史失败、依赖范围和剩余预算提示修复方向，按需缩短失败日志。不会自动回滚文件。',
        category: 'runtime', defaultEnabled: true, tools: [],
        factory: () => recoveryPlugin(this.store, hooks),
      });
      this.registerSpec({
        id: 'core:progress-advisor',
        name: '长任务与重复操作提醒',
        description: '连续重复或长时间运行时提醒模型调整策略。关闭后仍保留强制熔断和显式预算。',
        category: 'runtime',
        defaultEnabled: true,
        tools: [],
        factory: () => ({
          id: 'core:progress-advisor',
          name: '长任务与重复操作提醒',
          setup: (_kernel, scope) => { hooks.register(createProgressAdvisor(), scope); },
        }),
      });
      this.registerSpec({
        id: 'core:workspace-attribution',
        name: '工作区读写归因与选择性恢复',
        description:
          '通过 Runtime 中间件自动记录每步真实文件读写依赖，支持交错 DAG 的文件+上下文联合局部恢复与冲突保护。',
        category: 'runtime',
        defaultEnabled: true,
        tools: [],
        factory: () =>
          createWorkspaceAttributionPlugin({
            store: this.store,
            hooks,
          }),
      });

      this.registerSpec({
        id: 'core:failure-immunity',
        name: '零常驻 Token 踩坑免疫库',
        description:
          '平时不占用 System Prompt，从真实失败→修复微闭环提炼条件化防坑卡片，按工具/错误指纹精准注入并支持反例自动降级。',
        category: 'runtime',
        defaultEnabled: true,
        tools: [],
        factory: () =>
          createFailureImmunityPlugin({
            store: this.store,
            hooks,
          }),
      });
    }

    if (this.branchManager) {
      const mgr = this.branchManager;
      this.registerSpec({
        id: 'core:branch-staging',
        name: '分支级 MVCC 资产隔离事务',
        description:
          '探索分支内暂存工具（BranchOverlay）、候选笔记与待提交定时任务（Outbox），验证合并时 Squash 入主干，放弃时原子回收且保留审计。',
        category: 'runtime',
        defaultEnabled: true,
        tools: [],
        factory: () => createBranchStagingPlugin(mgr),
      });
    }

    if (this.asyncCoordinator) {
      const coordinator = this.asyncCoordinator;
      this.registerSpec({
        id: 'core:async-tasks',
        name: '异步任务与响应式唤醒引擎',
        description:
          '支持长命令超时自动转后台、并行异步子代理与非阻塞定时唤醒，任务结束后自动合并通知并唤醒主 Agent，彻底消除轮询消耗。',
        category: 'runtime',
        defaultEnabled: true,
        tools: ['run_async_command', 'manage_task', 'schedule_timer'],
        factory: () => createAsyncTasksPlugin({ coordinator, store: this.store }),
      });
    }

    if (this.crystallizer) {
      const crys = this.crystallizer;
      this.registerSpec({
        id: 'core:trace-crystallizer',
        name: '预设脚本与轨迹 ROI 结晶引擎',
        description:
          '将工作区 `.o-agent/presets.json` 暴露为低 Token 确定性工具，并基于真实工具轨迹按 ROI 净收益公式自动识别可沉淀的 Preset 脚本与 Skill。',
        category: 'runtime',
        defaultEnabled: true,
        requires: ['core:async-tasks', 'service:async.coordinator'],
        tools: ['list_presets', 'run_preset'],
        factory: () => createTraceCrystallizerPlugin(crys),
      });
    }

    this.registerSpec({
      id: 'core:browser',
      name: '浏览器与人工接管',
      description: '在运行端启动独立 Chromium 实例。用户打开测试站点后，可在会话右侧预览、接管或交给 Agent 操作。',
      category: 'web',
      defaultEnabled: false,
      tools: ['browser_control'],
      factory: () => browserPlugin(this.runtimeKind === 'cloud'),
    });

    if (visionModels) this.registerSpec({
      id:'core:vision-model', name:'独立视觉模型', category:'runtime', tools:[],
      configurable:true, requiresConfig:true, defaultEnabled:false,
      description:'为纯文本主模型分析新上传的图片和单独授权的浏览器截图。优先使用主模型原生视觉，独立模型失败时可降级到本地 OCR。',
      factory:()=>visionModels.plugin(),
    });

    this.registerSpec({
      id: 'core:vision-bridge',
      name: '本地 OCR 视觉桥接',
      description: '仅对非视觉模型提取图片文字。Windows 使用系统 OCR，其他平台需安装 Tesseract。识别文字随对话发送给当前模型。',
      category: 'runtime',
      defaultEnabled: false,
      tools: [],
      factory: () => visionBridgePlugin(),
    });

    if (this.acceptanceContract && this.runtimeHooks) {
      const manager = this.acceptanceContract;
      const hooks = this.runtimeHooks;
      this.registerSpec({
        id: 'core:acceptance-contract',
        name: '任务验收契约与边界门禁',
        description:
          '管理显式任务验收契约（目标、允许/禁改路径边界、必需文件、可执行验证命令），写入前强制拦截违规修改并在交付前校验达标。',
        category: 'runtime',
        defaultEnabled: true,
        tools: ['set_acceptance_contract'],
        factory: () => createAcceptanceContractPlugin({ manager, hooks }),
      });
    }

    for (const registerExtension of TRACK_PLUGIN_REGISTRARS) {
      registerExtension({
        pluginCenter: this,
        kernel: this.kernel,
        store: this.store,
        vault: this.vault,
        runtimeHooks: this.runtimeHooks,
        runtimeKind: this.runtimeKind,
        pluginBundleManager: this.extras?.pluginBundleManager,
        approvalBroker: this.extras?.approvalBroker,
        interactionBroker: this.extras?.interactionBroker,
        dataDir: this.extras?.dataDir,
      });
    }
  }

  registerSpec(spec: RegisteredPluginSpec): void {
    const version = spec.version ?? process.env.O_AGENT_ENGINE_VERSION ?? '2.3.0';
    satisfiesVersion(version, version);
    spec = { ...spec, version };
    if (spec.id === 'core:subagent') {
      spec = { ...spec, name: '子代理调度运行时', tools: [],
        description: '负责角色调度与任务执行，工具由子代理工具入口提供。' + spec.description };
    }
    // Keep preset dependencies and acceptance gates mounted for existing sessions.
    // Only their tool schemas, like code intelligence, are opt-in.
    if (['core:web-fetch', 'core:patch', 'core:git', 'core:lsp', 'core:trace-crystallizer', 'core:acceptance-contract'].includes(spec.id)) {
      const { factory } = spec;
      spec = { ...spec, factory: () => withDeferredTools(factory()) };
    }
    this.specs.set(spec.id, { ...spec, origin: 'system', version });
  }

  getPortableSource(pluginId: string): PortablePluginSource | undefined {
    const source = this.specs.get(pluginId)?.portableSource;
    if (!source) return undefined;
    return { files: Object.fromEntries(Object.entries(source.files).map(([name, value]) =>
      [name, Buffer.isBuffer(value) ? Buffer.from(value) : value])), tools: structuredClone(source.tools) };
  }

  // Serialize lifecycle changes, including compensation, across dependent plugins.
  private async serialize<T>(change: () => Promise<T>): Promise<T> {
    const previous = this.lifecycle;
    let release!: () => void;
    this.lifecycle = new Promise<void>(resolve => { release = resolve; });
    await previous;
    try { return await change(); } finally { release(); }
  }

  private async unmount(id: string) {
    const { errors } = await this.kernel.unmountPlugin(id);
    if (errors.length) throw new AggregateError(errors, '插件卸载失败: ' + id);
    if (this.kernel.getPluginState(id) !== 'unmounted') throw new Error('插件卸载校验失败: ' + id);
  }

  private async restore(spec: RegisteredPluginSpec, state: ReturnType<Microkernel['getPluginState']>, error: unknown): Promise<never> {
    try {
      if (this.kernel.getPluginState(spec.id) !== 'unmounted') await this.unmount(spec.id);
      if (state !== 'unmounted') await this.kernel.mountPlugin(spec.factory());
      if (this.kernel.getPluginState(spec.id) !== state) throw new Error('插件恢复校验失败: ' + spec.id);
    } catch (rollback) {
      throw new AggregateError([error, rollback], '插件变更及回滚失败: ' + spec.id);
    }
    throw error;
  }

  async replacePlugin(pluginId: string, newFactory: () => KernelPlugin, newTools?: string[]): Promise<void> {
    return this.serialize(async () => {
      const spec = this.specs.get(pluginId);
      if (!spec) throw new Error(`插件不存在: ${pluginId}`);
      const state = this.kernel.getPluginState(pluginId);
      const candidate = newFactory();
      if (candidate.id !== pluginId) throw new Error('替换插件 ID 不匹配: ' + candidate.id);
      if (state !== 'unmounted') {
        try {
          await this.unmount(pluginId);
          await this.kernel.mountPlugin(candidate);
          if (this.kernel.getPluginState(pluginId) !== state) throw new Error('插件替换校验失败: ' + pluginId);
        } catch (error) {
          return this.restore(spec, state, error);
        }
      }
      this.specs.set(pluginId, { ...spec, factory: newFactory, tools: newTools ?? spec.tools });
    });
  }

  async init(): Promise<void> {
    // Auto-import EXA_API_KEY env var if user hasn't configured web-search yet
    const savedWeb = this.store.getSetting<StoredWebSearchConfig | null>('plugin_web_search_config', null);
    if (!savedWeb?.encryptedApiKey && process.env.EXA_API_KEY?.trim()) {
      this.store.setSetting('plugin_web_search_config', {
        provider: 'exa',
        baseUrl: 'https://api.exa.ai/search',
        encryptedApiKey: this.vault.encrypt(process.env.EXA_API_KEY.trim()),
      } satisfies StoredWebSearchConfig);
    }

    const enabledMap = this.store.getSetting<Record<string, boolean>>('substrate_plugins_enabled', {});
    for (const spec of this.specs.values()) {
      let shouldEnable =
        enabledMap[spec.id] !== undefined ? Boolean(enabledMap[spec.id]) : spec.defaultEnabled;
      if (spec.id === 'core:web-search' && !this.getWebSearchPublicSettings().configured) {
        shouldEnable = false;
      }
      if (spec.id === 'core:vision-model' && !this.visionModels?.settings().selected) shouldEnable = false;
      if (shouldEnable) {
        await this.kernel.mountPlugin(spec.factory());
      }
    }
  }

  isEnabled(pluginId: string): boolean {
    return this.kernel.getPluginState(pluginId) === 'mounted';
  }

  listPlugins(): SubstratePluginInfo[] {
    const wsPublic = this.getWebSearchPublicSettings();
    const wfPublic = this.getWebFetchPublicSettings();
    const termPublic = this.getTerminalPublicSettings();
    return Array.from(this.specs.values()).map((spec) => {
      const lifecycleState = this.kernel.getPluginState(spec.id);
      return {
        id: spec.id,
        version: spec.version,
        origin: spec.origin,
        name: spec.name,
        description: spec.description,
        category: spec.category,
        enabled: lifecycleState === 'mounted',
        lifecycleState,
        requires: spec.requires ? [...spec.requires] : undefined,
        replaceable: true,
        tools: lifecycleState === 'mounted' ? this.kernel.listPluginTools(spec.id) : [...spec.tools],
        configurable: spec.configurable,
        requiresConfig: spec.requiresConfig,
        configured: spec.id === 'core:vision-model' ? !!this.visionModels?.settings().selected : spec.id === 'core:web-search' ? wsPublic.configured : true,
        webSearchSettings: spec.id === 'core:web-search' ? wsPublic : undefined,
        webFetchSettings: spec.id === 'core:web-fetch' ? wfPublic : undefined,
        terminalSettings: spec.id === 'core:terminal' ? termPublic : undefined,
      };
    });
  }

  async togglePlugin(pluginId: string, enabled: boolean): Promise<SubstratePluginInfo> {
    return this.serialize(() => this.applyToggle(pluginId, enabled));
  }

  private async applyToggle(pluginId: string, enabled: boolean): Promise<SubstratePluginInfo> {
    const spec = this.specs.get(pluginId);
    if (!spec) throw new Error(`插件不存在: ${pluginId}`);
    if (enabled && pluginId === 'core:web-search' && !this.getWebSearchPublicSettings().configured) {
      throw new Error('请先配置联网搜索 API Key，再启用该插件');
    }

    const state = this.kernel.getPluginState(pluginId);
    const changed = enabled !== (state !== 'unmounted');
    try {
      if (changed) {
        if (enabled) await this.kernel.mountPlugin(spec.factory());
        else await this.unmount(pluginId);
      }
      // Dependencies may suspend a configured plugin until its providers return.
      if ((this.kernel.getPluginState(pluginId) !== 'unmounted') !== enabled)
        throw new Error('插件运行状态校验失败: ' + pluginId);
      const key = 'substrate_plugins_enabled';
      this.store.withSessionWrite(() => {
        const current = this.store.getSetting<Record<string, boolean>>(key, {});
        this.store.setSetting(key, { ...current, [pluginId]: enabled });
        if (this.store.getSetting<Record<string, boolean>>(key, {})[pluginId] !== enabled)
          throw new Error('插件启用设置写入校验失败: ' + pluginId);
      });
    } catch (error) {
      if (changed) return this.restore(spec, state, error);
      throw error;
    }
    return this.listPlugins().find(p => p.id === pluginId)!;
  }

  private findSharedDeepSeekKey(): string {
    const providers = this.store.listProviders();
    const ds = providers.find(
      (p) =>
        p.encryptedApiKey &&
        (p.kind === 'deepseek' || p.baseUrl.toLowerCase().includes('api.deepseek.com')),
    );
    if (!ds?.encryptedApiKey) return '';
    try {
      return this.vault.decrypt(ds.encryptedApiKey).trim();
    } catch {
      return '';
    }
  }

  private defaultUrlForSearchProvider(provider: WebSearchProviderKind): string {
    if (provider === 'deepseek') return DEEPSEEK_SEARCH_URL;
    if (provider === 'tavily') return TAVILY_SEARCH_URL;
    return EXA_SEARCH_URL;
  }

  private resolveWebSearchConfig(): WebSearchConfig & {
    hasDedicatedKey: boolean;
    usingSharedDeepSeekKey: boolean;
  } {
    const saved = this.store.getSetting<StoredWebSearchConfig | null>('plugin_web_search_config', null);
    const sharedDsKey = this.findSharedDeepSeekKey();
    const provider: WebSearchProviderKind =
      saved?.provider === 'deepseek' ||
      saved?.provider === 'exa' ||
      saved?.provider === 'tavily' ||
      saved?.provider === 'custom'
        ? saved.provider
        : sharedDsKey
          ? 'deepseek'
          : 'exa';

    const dedicatedKey = saved?.encryptedApiKey ? this.vault.decrypt(saved.encryptedApiKey).trim() : '';
    const usingSharedDeepSeekKey = provider === 'deepseek' && !dedicatedKey && Boolean(sharedDsKey);
    const apiKey = dedicatedKey || (usingSharedDeepSeekKey ? sharedDsKey : '');

    return {
      provider,
      apiKey,
      baseUrl: saved?.baseUrl?.trim() || this.defaultUrlForSearchProvider(provider),
      hasDedicatedKey: Boolean(dedicatedKey),
      usingSharedDeepSeekKey,
    };
  }

  getWebSearchPublicSettings(): WebSearchPublicSettings {
    const cfg = this.resolveWebSearchConfig();
    return {
      provider: cfg.provider,
      baseUrl: cfg.baseUrl ?? this.defaultUrlForSearchProvider(cfg.provider),
      configured: Boolean(cfg.apiKey),
      hasDedicatedKey: cfg.hasDedicatedKey,
      usingSharedDeepSeekKey: cfg.usingSharedDeepSeekKey,
      keyHint: maskKeyHint(cfg.apiKey),
    };
  }

  private resolveTerminalConfig(): TerminalSandboxConfig {
    const saved = this.store.getSetting<Partial<TerminalSandboxConfig> | null>('plugin_terminal_config', null);
    const sandboxMode: TerminalSandboxMode =
      saved?.sandboxMode === 'bwrap' || saved?.sandboxMode === 'host' || saved?.sandboxMode === 'auto'
        ? saved.sandboxMode
        : 'auto';
    return {
      sandboxMode,
      networkIsolated: Boolean(saved?.networkIsolated),
      failClosed: Boolean(saved?.failClosed),
    };
  }

  getTerminalPublicSettings(): TerminalPublicSettings {
    const cfg = this.resolveTerminalConfig();
    return {
      ...cfg,
      bwrapAvailable: detectBwrapAvailable(),
      platform: process.platform,
    };
  }

  updateTerminalSettings(input: Partial<TerminalSandboxConfig>): TerminalPublicSettings {
    const prev = this.resolveTerminalConfig();
    const next: TerminalSandboxConfig = {
      sandboxMode:
        input.sandboxMode === 'bwrap' || input.sandboxMode === 'host' || input.sandboxMode === 'auto'
          ? input.sandboxMode
          : prev.sandboxMode,
      networkIsolated:
        input.networkIsolated !== undefined ? Boolean(input.networkIsolated) : prev.networkIsolated,
      failClosed: input.failClosed !== undefined ? Boolean(input.failClosed) : prev.failClosed,
    };
    this.store.setSetting('plugin_terminal_config', next);
    return this.getTerminalPublicSettings();
  }

  private resolveWebFetchConfig(): WebFetchConfig {
    const saved = this.store.getSetting<StoredWebFetchConfig | null>('plugin_web_fetch_config', null);
    const searchSaved = this.store.getSetting<StoredWebSearchConfig | null>('plugin_web_search_config', null);
    const dedicatedDs =
      searchSaved?.provider === 'deepseek' && searchSaved.encryptedApiKey
        ? this.vault.decrypt(searchSaved.encryptedApiKey).trim()
        : '';
    const deepseekApiKey = dedicatedDs || this.findSharedDeepSeekKey();
    const mode: WebFetchMode =
      saved?.mode === 'deepseek' || saved?.mode === 'direct' || saved?.mode === 'auto'
        ? saved.mode
        : 'auto';
    return {
      mode,
      runtimeKind: this.runtimeKind,
      deepseekApiKey: deepseekApiKey || undefined,
      deepseekBaseUrl: saved?.deepseekBaseUrl?.trim() || DEEPSEEK_FETCH_URL,
    };
  }

  getWebFetchPublicSettings(): WebFetchPublicSettings {
    const cfg = this.resolveWebFetchConfig();
    return {
      mode: cfg.mode,
      deepseekAvailable: Boolean(cfg.deepseekApiKey),
      deepseekBaseUrl: cfg.deepseekBaseUrl || DEEPSEEK_FETCH_URL,
    };
  }

  updateWebFetchSettings(input: { mode?: WebFetchMode; deepseekBaseUrl?: string }): WebFetchPublicSettings {
    const prev = this.store.getSetting<StoredWebFetchConfig | null>('plugin_web_fetch_config', null);
    const mode: WebFetchMode =
      input.mode === 'auto' || input.mode === 'deepseek' || input.mode === 'direct'
        ? input.mode
        : prev?.mode ?? 'auto';
    const deepseekBaseUrl =
      input.deepseekBaseUrl !== undefined
        ? input.deepseekBaseUrl.trim() || DEEPSEEK_FETCH_URL
        : prev?.deepseekBaseUrl || DEEPSEEK_FETCH_URL;
    this.store.setSetting('plugin_web_fetch_config', {
      mode,
      deepseekBaseUrl,
    } satisfies StoredWebFetchConfig);
    return this.getWebFetchPublicSettings();
  }

  updateWebSearchSettings(input: {
    provider?: WebSearchProviderKind;
    apiKey?: string;
    baseUrl?: string;
  }): WebSearchPublicSettings {
    const prev = this.store.getSetting<StoredWebSearchConfig | null>('plugin_web_search_config', null);
    const provider: WebSearchProviderKind =
      input.provider === 'deepseek' ||
      input.provider === 'exa' ||
      input.provider === 'tavily' ||
      input.provider === 'custom'
        ? input.provider
        : prev?.provider ?? 'deepseek';
    const defaultUrl = this.defaultUrlForSearchProvider(provider);
    const baseUrl =
      input.baseUrl !== undefined
        ? input.baseUrl.trim() || defaultUrl
        : prev?.provider !== provider
          ? defaultUrl
          : prev?.baseUrl || defaultUrl;

    let encryptedApiKey = prev?.encryptedApiKey;
    if (input.apiKey !== undefined && input.apiKey.trim()) {
      encryptedApiKey = this.vault.encrypt(input.apiKey.trim());
    }

    this.store.setSetting('plugin_web_search_config', {
      provider,
      baseUrl,
      encryptedApiKey,
    } satisfies StoredWebSearchConfig);
    return this.getWebSearchPublicSettings();
  }

  async deleteWebSearchKey(): Promise<WebSearchPublicSettings> {
    if (this.kernel.getPluginState('core:web-search') !== 'unmounted') {
      throw new Error('请先停用「联网搜索」插件，再清除已保存的 API Key');
    }
    const prev = this.store.getSetting<StoredWebSearchConfig | null>('plugin_web_search_config', null);
    this.store.setSetting('plugin_web_search_config', {
      provider: prev?.provider ?? 'deepseek',
      baseUrl: prev?.baseUrl,
      encryptedApiKey: undefined,
    } satisfies StoredWebSearchConfig);
    return this.getWebSearchPublicSettings();
  }

  async testWebSearch(override?: {
    provider?: WebSearchProviderKind;
    apiKey?: string;
    baseUrl?: string;
  }): Promise<{ ok: true; provider: string; resultCount: number; latencyMs: number; sampleTitle?: string }> {
    const current = this.resolveWebSearchConfig();
    const provider = override?.provider ?? current.provider;
    const savedBase =
      provider === current.provider ? current.baseUrl : this.defaultUrlForSearchProvider(provider);
    const targetBase = override?.baseUrl?.trim() || savedBase;
    const sameBase =
      !override?.baseUrl?.trim() ||
      override.baseUrl.trim().replace(/\/+$/, '') === (savedBase || '').replace(/\/+$/, '');
    let apiKey = override?.apiKey?.trim() || '';
    if (!apiKey && sameBase) {
      if (provider === current.provider) {
        apiKey = current.apiKey;
      } else if (provider === 'deepseek') {
        apiKey = this.findSharedDeepSeekKey();
      }
    }
    const cfg: WebSearchConfig = {
      provider,
      apiKey,
      baseUrl: targetBase,
    };
    const started = performance.now();
    const res = await executeWebSearch(cfg, 'Model Context Protocol specification', 3);
    return {
      ok: true,
      provider: res.provider,
      resultCount: res.results.length,
      latencyMs: Math.round(performance.now() - started),
      sampleTitle: res.results[0]?.title,
    };
  }
}
