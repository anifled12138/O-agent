import type {
  BackupExportSummary,
  InboundTriggerView,
  MountedUiPanelView,
  NotificationChannelView,
  NotificationLogEntry,
  PluginBundleLifecycleSummary,
  PluginKvItem,
  PluginPublicSettingsView,
  RuntimeLogEntry,
  RuntimeOpsMetrics,
} from '@harness/api-contracts';

/**
 * Self-contained sandbox_html demo plugin used ONLY in `?mock=1` Contract Preview mode.
 * Demonstrates the real `MessageChannel` JSON-RPC bridge (`o-agent-ui-bridge/v1`), live theme sync,
 * own-tool invocation, plugin-scoped KV persistence, and auto-resize.
 */
export const PREVIEW_SANDBOX_PLUGIN_HTML = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<style>
  :root {
    --oa-bg: #ffffff;
    --oa-surface: #f4f4f5;
    --oa-border: #e4e4e7;
    --oa-text: #18181b;
    --oa-muted: #71717a;
    --oa-accent: #4f46e5;
  }
  [data-theme="dark"] {
    --oa-bg: #111114;
    --oa-surface: #18181c;
    --oa-border: #27272a;
    --oa-text: #f4f4f5;
    --oa-muted: #a1a1aa;
    --oa-accent: #818cf8;
  }
  * { box-sizing: border-box; }
  body {
    margin: 0;
    padding: 16px;
    font: 13px/1.5 -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
    background: var(--oa-bg);
    color: var(--oa-text);
  }
  .card {
    background: var(--oa-surface);
    border: 1px solid var(--oa-border);
    border-radius: 12px;
    padding: 14px;
    margin-bottom: 12px;
  }
  .row { display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-wrap: wrap; }
  .badge {
    font-size: 11px;
    padding: 2px 8px;
    border-radius: 999px;
    background: rgba(79,70,229,0.14);
    color: var(--oa-accent);
    font-weight: 600;
  }
  button {
    border: 1px solid var(--oa-border);
    background: var(--oa-bg);
    color: var(--oa-text);
    border-radius: 8px;
    padding: 6px 12px;
    font-size: 12px;
    font-weight: 500;
    cursor: pointer;
  }
  button.primary {
    background: var(--oa-accent);
    border-color: var(--oa-accent);
    color: #fff;
  }
  input {
    border: 1px solid var(--oa-border);
    background: var(--oa-bg);
    color: var(--oa-text);
    border-radius: 8px;
    padding: 6px 10px;
    font-size: 12px;
    flex: 1;
  }
  table { width: 100%; border-collapse: collapse; font-size: 12px; margin-top: 8px; }
  th, td { text-align: left; padding: 6px 8px; border-bottom: 1px solid var(--oa-border); }
  th { color: var(--oa-muted); font-weight: 500; }
  .muted { color: var(--oa-muted); font-size: 11px; }
</style>
</head>
<body>
  <div class="card">
    <div class="row">
      <strong>CSV 数据透视台（零信任沙箱插件）</strong>
      <span class="badge" id="status">连接宿主机桥接中...</span>
    </div>
    <p class="muted" id="ctx">等待宿主机注入上下文...</p>
    <div class="row" style="margin-top:10px;">
      <button class="primary" id="btn-run">调用本插件分析工具</button>
      <button id="btn-prompt">预填对话指令</button>
      <button id="btn-toast">发送宿主通知</button>
    </div>
  </div>
  <div class="card">
    <div class="row" style="margin-bottom:8px;">
      <strong>插件私有 KV 存储</strong>
      <span class="muted" id="kv-state">未读取</span>
    </div>
    <div class="row">
      <input id="kv-input" placeholder="输入筛选条件并写入插件私有 KV..." />
      <button id="btn-kv">写入 KV</button>
    </div>
  </div>
  <div class="card" id="result-card" style="display:none;">
    <strong>工具返回结果</strong>
    <table>
      <thead><tr><th>指标列</th><th>均值</th><th>异常数</th></tr></thead>
      <tbody id="tbody"></tbody>
    </table>
  </div>
<script>
(() => {
  let port = null;
  let seq = 0;
  const pending = new Map();

  function rpc(method, params) {
    return new Promise((resolve, reject) => {
      if (!port) return reject(new Error('Bridge not ready'));
      const id = 'rpc_' + (++seq);
      pending.set(id, { resolve, reject });
      port.postMessage({ protocol: 'o-agent-ui-bridge/v1', id, method, params });
    });
  }

  function reportHeight() {
    if (!port) return;
    const h = Math.ceil(document.documentElement.scrollHeight);
    rpc('host.resize', { height: h }).catch(() => {});
  }

  window.addEventListener('message', (ev) => {
    const msg = ev.data;
    if (!msg || msg.protocol !== 'o-agent-ui-bridge/v1' || msg.type !== 'bridge:init' || !ev.ports?.[0]) return;
    port = ev.ports[0];
    port.onmessage = (pev) => {
      const data = pev.data;
      if (!data || data.protocol !== 'o-agent-ui-bridge/v1') return;
      if (data.type === 'host:theme') {
        document.documentElement.setAttribute('data-theme', data.theme === 'dark' ? 'dark' : 'light');
        return;
      }
      const p = pending.get(data.id);
      if (p) {
        pending.delete(data.id);
        if (data.ok) p.resolve(data.result);
        else p.reject(new Error(data.error || 'RPC failed'));
      }
    };
    port.postMessage({ protocol: 'o-agent-ui-bridge/v1', type: 'bridge:ready', nonce: msg.nonce });
    document.getElementById('status').textContent = '已安全握手 (sandbox=allow-scripts)';
    rpc('host.getContext').then((ctx) => {
      document.documentElement.setAttribute('data-theme', ctx.theme === 'dark' ? 'dark' : 'light');
      document.getElementById('ctx').textContent =
        '插件 ' + ctx.pluginId + ' v' + ctx.version + ' | 当前会话: ' + (ctx.sessionTitle || '未打开会话');
      reportHeight();
    });
    rpc('plugin.kv.get', { key: 'saved_filter' }).then((item) => {
      if (item && item.value) {
        document.getElementById('kv-input').value = String(item.value);
        document.getElementById('kv-state').textContent = '已从插件私有 KV 恢复';
      }
    }).catch(() => {});
  });

  if (typeof ResizeObserver !== 'undefined') {
    new ResizeObserver(() => reportHeight()).observe(document.body);
  }

  document.getElementById('btn-run').addEventListener('click', async () => {
    const res = await rpc('plugin.invokeTool', { toolName: 'analyze_csv', args: { file: 'sales_q4.csv' } });
    const rows = (res && res.output && res.output.rows) || [];
    document.getElementById('tbody').innerHTML = rows.map(r =>
      '<tr><td>' + r.col + '</td><td>' + r.mean + '</td><td>' + r.outliers + '</td></tr>'
    ).join('');
    document.getElementById('result-card').style.display = 'block';
    reportHeight();
  });

  document.getElementById('btn-kv').addEventListener('click', async () => {
    const val = document.getElementById('kv-input').value.trim();
    await rpc('plugin.kv.set', { key: 'saved_filter', value: val || 'outliers > 0' });
    document.getElementById('kv-state').textContent = '已写入 (' + new Date().toLocaleTimeString() + ')';
  });

  document.getElementById('btn-toast').addEventListener('click', () => {
    rpc('host.toast', { message: '来自零信任沙箱插件 CSV 透视台的实时通知' });
  });

  document.getElementById('btn-prompt').addEventListener('click', () => {
    rpc('host.requestChatPrompt', { prompt: '请使用 analyze_csv 对工作区 sales_q4.csv 做异常值归因并生成修复建议' });
  });
})();
</script>
</body>
</html>`;

const nowIso = () => new Date().toISOString();

export const platformPreviewStore = {
  panels: [
    {
      pluginId: 'ext.csv-studio',
      pluginName: 'CSV 交互透视台',
      version: '1.2.0',
      panelId: 'csv-workspace',
      title: 'CSV 透视台',
      icon: 'Table2',
      slot: 'sidebar_nav',
      renderMode: 'sandbox_html',
      permissions: [
        'read_session_meta',
        'invoke_own_tools',
        'read_own_kv',
        'write_own_kv',
        'notify_toast',
        'request_chat_prompt',
      ],
      defaultHeight: 460,
    },
    {
      pluginId: 'ext.repo-pulse',
      pluginName: '仓库健康脉冲',
      version: '1.0.2',
      panelId: 'drawer-pulse',
      title: '健康脉冲',
      icon: 'Gauge',
      slot: 'right_drawer_tab',
      renderMode: 'declarative',
      permissions: ['read_session_meta', 'invoke_own_tools', 'notify_toast'],
      declarativeSchema: {
        title: '仓库健康脉冲（原生声明式动态面板）',
        description: '由 plugin.json 声明式 Schema 热挂载，无需加载 iframe，原生 React 渲染。',
        refreshTool: 'scan_repo_pulse',
        blocks: [
          {
            kind: 'stats',
            items: [
              { label: '类型健康度', value: '100%', tone: 'success' },
              { label: '待处理 TODO', value: '3', tone: 'warning' },
              { label: '大文件告警', value: '0', tone: 'neutral' },
            ],
          },
          {
            kind: 'table',
            columns: ['模块', '变更密度', '风险评级'],
            rows: [
              ['apps/web', '高', '低'],
              ['apps/server', '中', '低'],
              ['packages/protocol', '冻结', '安全'],
            ],
          },
          {
            kind: 'actions',
            actions: [
              {
                id: 'scan',
                label: '重新扫描仓库指标',
                toolName: 'scan_repo_pulse',
                variant: 'primary',
              },
            ],
          },
        ],
      },
    },
    {
      pluginId: 'ext.repo-pulse',
      pluginName: '仓库健康脉冲',
      version: '1.0.2',
      panelId: 'topbar-pulse',
      title: '构建健康 100%',
      icon: 'ShieldCheck',
      slot: 'topbar_widget',
      renderMode: 'declarative',
      permissions: ['read_session_meta'],
    },
    {
      pluginId: 'ext.csv-studio',
      pluginName: 'CSV 交互透视台',
      version: '1.2.0',
      panelId: 'csv-drawer',
      title: 'CSV 透视',
      icon: 'Table2',
      slot: 'right_drawer_tab',
      renderMode: 'sandbox_html',
      permissions: [
        'read_session_meta',
        'invoke_own_tools',
        'read_own_kv',
        'write_own_kv',
        'notify_toast',
        'request_chat_prompt',
      ],
      matchToolNames: ['analyze_csv'],
      defaultHeight: 380,
    },
  ] as MountedUiPanelView[],

  kv: new Map<string, Map<string, PluginKvItem>>([
    [
      'ext.csv-studio',
      new Map([
        [
          'saved_filter',
          {
            key: 'saved_filter',
            value: 'outliers > 0 && region == "APAC"',
            byteSize: 38,
            updatedAt: nowIso(),
          },
        ],
      ]),
    ],
  ]),

  lifecycles: [
    {
      id: 'ext.csv-studio',
      name: 'CSV 交互透视台',
      activeVersion: '1.2.0',
      engineVersion: '>=2.2.0 <3.0.0',
      compatible: true,
      pendingUpgrade: {
        version: '1.3.0',
        installedAt: nowIso(),
        permissionDiff: {
          hasEscalation: true,
          addedFsReadPaths: [],
          addedFsWritePaths: ['exports/'],
          addedNetHttpsHosts: ['api.data-validator.example'],
          addedSecretNames: ['VALIDATOR_API_KEY'],
          tierUpgrades: [{ toolName: 'analyze_csv', from: 'L1_FRAGMENT', to: 'L3_RELEASE' }],
          addedUiPermissions: [{ panelId: 'csv-workspace', permissions: ['open_workspace_file'] }],
          summary: 'v1.3.0 新增工作区写入目录 exports/、外网域名访问及 L3 工具权限，需审批后切换。',
        },
      },
      versions: [
        {
          pluginId: 'ext.csv-studio',
          version: '1.3.0',
          digestSha256: 'e91f8b4a0c327d5f991a0e4471b208c55a3041b8e2f6a9901d83c65e4120ab77',
          engineVersion: '>=2.2.0 <3.0.0',
          status: 'pending_approval',
          installedAt: nowIso(),
          isActive: false,
          changelog: '新增一键导出报表到 exports/ 并接入远程校验接口',
        },
        {
          pluginId: 'ext.csv-studio',
          version: '1.2.0',
          digestSha256: '4a72c18e93f0b6127c4439a0082d9e771b54f2c3a11e68904f2a773c18b4e901',
          engineVersion: '>=2.2.0 <3.0.0',
          status: 'active',
          installedAt: new Date(Date.now() - 86_400_000 * 2).toISOString(),
          isActive: true,
          changelog: '支持明暗主题自动同步与插件私有 KV 筛选保存',
        },
        {
          pluginId: 'ext.csv-studio',
          version: '1.1.0',
          digestSha256: '9f33120c7d8814a2b56e7094128c55a0e76b33219f004d2a8c19e7765a44b012',
          engineVersion: '>=2.2.0 <3.0.0',
          status: 'archived',
          installedAt: new Date(Date.now() - 86_400_000 * 9).toISOString(),
          isActive: false,
          changelog: '首个支持右侧抽屉挂载的版本',
        },
      ],
      hasSettingsSchema: true,
      kvBytesUsed: 4280,
      kvQuotaBytes: 5 * 1024 * 1024,
    },
    {
      id: 'ext.repo-pulse',
      name: '仓库健康脉冲',
      activeVersion: '1.0.2',
      engineVersion: '>=2.2.0 <3.0.0',
      compatible: true,
      versions: [
        {
          pluginId: 'ext.repo-pulse',
          version: '1.0.2',
          digestSha256: '1c8b44e0a7729d53f108c2294b71a60e33f904c18827e5d00a9431f6c802b114',
          engineVersion: '>=2.2.0 <3.0.0',
          status: 'active',
          installedAt: new Date(Date.now() - 86_400_000).toISOString(),
          isActive: true,
          changelog: '增加顶栏状态徽章与声明式指标卡片',
        },
      ],
      hasSettingsSchema: true,
      kvBytesUsed: 640,
      kvQuotaBytes: 5 * 1024 * 1024,
    },
  ] as PluginBundleLifecycleSummary[],

  settings: new Map<string, PluginPublicSettingsView>([
    [
      'ext.csv-studio',
      {
        pluginId: 'ext.csv-studio',
        schema: [
          {
            key: 'maxRows',
            label: '最大预览行数',
            type: 'number',
            description: '避免超大 CSV 阻塞界面渲染',
            default: 500,
            min: 50,
            max: 10000,
          },
          {
            key: 'delimiter',
            label: '默认分隔符',
            type: 'enum',
            default: 'auto',
            options: [
              { label: '自动识别', value: 'auto' },
              { label: '逗号 (,)', value: ',' },
              { label: '制表符 (Tab)', value: '\t' },
            ],
          },
          {
            key: 'autoSaveFilter',
            label: '自动保存筛选条件到私有 KV',
            type: 'boolean',
            default: true,
          },
          {
            key: 'validatorToken',
            label: '外部校验服务密钥',
            type: 'secret',
            description: '使用 SecretVault AES-256-GCM 加密入库，界面绝不回传明文',
            placeholder: 'sk_live_...',
          },
        ],
        values: { maxRows: 500, delimiter: 'auto', autoSaveFilter: true },
        secretHints: { validatorToken: { configured: true, hint: 'sk_l••••9f2a' } },
        updatedAt: nowIso(),
      },
    ],
    [
      'ext.repo-pulse',
      {
        pluginId: 'ext.repo-pulse',
        schema: [
          {
            key: 'warnTodoCount',
            label: 'TODO 数量警告阈值',
            type: 'number',
            default: 10,
            min: 1,
            max: 500,
          },
          {
            key: 'ignoreGlob',
            label: '忽略路径模式',
            type: 'string',
            default: 'dist/**,coverage/**',
          },
        ],
        values: { warnTodoCount: 10, ignoreGlob: 'dist/**,coverage/**' },
        secretHints: {},
        updatedAt: nowIso(),
      },
    ],
  ]),

  channels: [
    {
      id: 'ch_feishu_ops',
      name: '飞书研发告警群',
      kind: 'feishu',
      enabled: true,
      events: ['approval_required', 'run_failed', 'budget_exhausted', 'run_completed'],
      targetSummary: 'open.feishu.cn/open-apis/bot/v2/hook/••••8a1f',
      hasSecret: true,
      lastSentAt: new Date(Date.now() - 18 * 60_000).toISOString(),
      createdAt: new Date(Date.now() - 86_400_000 * 3).toISOString(),
      updatedAt: nowIso(),
    },
    {
      id: 'ch_tg_me',
      name: 'Telegram 个人 Bot',
      kind: 'telegram',
      enabled: true,
      events: ['approval_required', 'question_required', 'run_failed'],
      targetSummary: 'Chat ID: 6182••••94',
      hasSecret: true,
      lastSentAt: new Date(Date.now() - 42 * 60_000).toISOString(),
      createdAt: new Date(Date.now() - 86_400_000 * 2).toISOString(),
      updatedAt: nowIso(),
    },
    {
      id: 'ch_wecom_bot',
      name: '企业微信值守机器人',
      kind: 'wecom',
      enabled: true,
      events: ['run_completed', 'cron_failed'],
      targetSummary: 'qyapi.weixin.qq.com/cgi-bin/webhook/send?key=••••4c90',
      hasSecret: true,
      createdAt: new Date(Date.now() - 86_400_000).toISOString(),
      updatedAt: nowIso(),
    },
  ] as NotificationChannelView[],

  notificationLogs: [
    {
      id: 'nlog_1',
      channelId: 'ch_feishu_ops',
      channelName: '飞书研发告警群',
      event: 'approval_required',
      status: 'sent',
      summary: '已发送远程审批卡片（run_command: npm run deploy:staging）',
      createdAt: new Date(Date.now() - 18 * 60_000).toISOString(),
    },
    {
      id: 'nlog_2',
      channelId: 'ch_tg_me',
      channelName: 'Telegram 个人 Bot',
      event: 'run_completed',
      status: 'sent',
      summary: '夜间构建回归任务已完成（10/10 通过）',
      createdAt: new Date(Date.now() - 42 * 60_000).toISOString(),
    },
  ] as NotificationLogEntry[],

  triggers: [
    {
      id: 'trg_gh_pr',
      name: 'GitHub PR 自动代码审查',
      kind: 'github_webhook',
      enabled: true,
      workspaceDir: '/srv/repos/o-agent',
      promptTemplate: '收到 GitHub PR 事件，请只读检查变更风险并给出审查结论。',
      webhookPath: '/hooks/trg_gh_pr',
      hasSecret: true,
      lastTriggeredAt: new Date(Date.now() - 3 * 3600_000).toISOString(),
      triggerCount: 14,
      createdAt: new Date(Date.now() - 86_400_000 * 5).toISOString(),
      updatedAt: nowIso(),
    },
    {
      id: 'trg_watch_sql',
      name: '数据库迁移脚本监听检查',
      kind: 'file_watch',
      enabled: true,
      workspaceDir: 'D:\\agent-harness',
      promptTemplate: '检测到 migrations/*.sql 变动，请校验幂等性与回滚脚本。',
      hasSecret: false,
      watchGlobs: ['migrations/**/*.sql'],
      debounceMs: 2500,
      triggerCount: 4,
      createdAt: new Date(Date.now() - 86_400_000 * 2).toISOString(),
      updatedAt: nowIso(),
    },
  ] as InboundTriggerView[],

  metrics(): RuntimeOpsMetrics {
    return {
      generatedAt: nowIso(),
      uptimeSec: 18_420,
      memoryMb: { rss: 214, heapUsed: 96 },
      activeRuns: 1,
      pendingApprovals: 0,
      pendingQuestions: 0,
      promptTokens24h: 100_000,
      cachedPromptTokens24h: 74_000,
      completionTokens24h: 14_200,
      totalTokens24h: 114_200,
      cacheHitRate24h: 0.74,
      promptTokens7d: 420_000,
      cachedPromptTokens7d: 319_000,
      completionTokens7d: 62_900,
      totalTokens7d: 482_900,
      cacheHitRate7d: 319_000 / 420_000,
      usageByModel: [
        {
          providerId: 'prov_deepseek',
          model: 'deepseek-v4-pro',
          runs: 19,
          promptTokens: 312_000,
          cachedPromptTokens: 241_000,
          completionTokens: 48_400,
          totalTokens: 360_400,
          cacheHitRate: 241_000 / 312_000,
        },
        {
          providerId: 'prov_anthropic',
          model: 'claude-sonnet-4-6',
          runs: 6,
          promptTokens: 108_000,
          cachedPromptTokens: 78_000,
          completionTokens: 14_500,
          totalTokens: 122_500,
          cacheHitRate: 78_000 / 108_000,
        },
      ],
      subprocesses: [
        {
          kind: 'browser',
          id: 'sess_preview_browser',
          label: 'Chromium Headless (127.0.0.1:5173)',
          sessionId: 'sess_demo',
          status: 'running',
          uptimeSec: 410,
          pid: 18420,
          recyclable: true,
        },
        {
          kind: 'mcp',
          id: 'mcp_github',
          label: 'MCP Stdio: github-server',
          status: 'connected',
          uptimeSec: 18_400,
          pid: 14208,
          recyclable: true,
        },
        {
          kind: 'async_task',
          id: 'task_dev_srv',
          label: 'npm run dev (后台服务)',
          sessionId: 'sess_demo',
          status: 'running',
          uptimeSec: 920,
          pid: 22190,
          recyclable: true,
        },
      ],
    };
  },

  logs: [
    {
      id: 'log_1',
      timestamp: new Date(Date.now() - 60_000).toISOString(),
      level: 'info',
      module: 'ops.notifier',
      message: '已向飞书研发告警群推送远程审批通知（签名校验已附加）',
    },
    {
      id: 'log_2',
      timestamp: new Date(Date.now() - 180_000).toISOString(),
      level: 'info',
      module: 'ui-plugins',
      message: '已签发沙箱能力票据 /plugin-ui/[REDACTED]/ui/index.html (ext.csv-studio@1.2.0)',
    },
    {
      id: 'log_3',
      timestamp: new Date(Date.now() - 420_000).toISOString(),
      level: 'warn',
      module: 'ops.webhooks',
      message: '拦截 1 次签名无效的入站 Webhook 请求 (trigger=trg_gh_pr, status=401)',
    },
  ] as RuntimeLogEntry[],

  backups: [
    {
      backupId: 'bkp_20261229_0400',
      createdAt: new Date(Date.now() - 4 * 3600_000).toISOString(),
      archivePath: 'backups/o-agent-backup-20261229-0400',
      sizeBytes: 18_432_000,
      engineVersion: '2.3.0',
      filesCount: 24,
      sha256: 'c7d82a91e4f05518a20b34c91f7822e014d9a3b6c01189f4e7220a81c5f9b032',
      verified: true,
    },
  ] as BackupExportSummary[],
};
