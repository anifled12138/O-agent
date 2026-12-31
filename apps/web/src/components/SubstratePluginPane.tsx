import { canOverride, usePluginRegistry } from '../services/usePluginRegistry';
import { VisionModelSettings } from './VisionModelSettings';
import { OcrBridgeSettings } from './OcrBridgeSettings';
import { useEffect, useState } from 'react';
import {
  Blocks,
  Globe,
  KeyRound,
  Zap,
  Trash2,
  CheckCircle2,
  AlertCircle,
  Loader2,
  Save,
  GitFork,
  RotateCcw,
  Wrench,
} from 'lucide-react';
import { apiFetch, type SubstratePluginInfo } from '../api';

type SearchProviderKey = 'deepseek' | 'exa' | 'tavily' | 'custom';

const PROVIDER_DEFAULTS: Record<SearchProviderKey, { label: string; url: string; hint: string }> = {
  deepseek: {
    label: 'DeepSeek 官方搜索（推荐 / 与大模型共用 Key）',
    url: 'https://api.deepseek.com/v1/tools/search',
    hint: '自动复用「模型与供应商」中已配置的 DeepSeek API Key，支持 site:/after:/lang: 搜索语法（5元/1000次成功请求，无结果不计费）',
  },
  exa: {
    label: 'Exa Search（原项目同款）',
    url: 'https://api.exa.ai/search',
    hint: '在 dashboard.exa.ai 获取 API Key（带免费试用额度，支持高光摘要）',
  },
  tavily: {
    label: 'Tavily Search',
    url: 'https://api.tavily.com/search',
    hint: '在 app.tavily.com 获取 tvly-... API Key',
  },
  custom: {
    label: '自定义 Exa 兼容搜索端点',
    url: 'https://api.exa.ai/search',
    hint: '可指向任意自建或中转的搜索接口',
  },
};

export function SubstratePluginPane({
  plugin,
  onRefresh,
  onToast,
}: {
  plugin: SubstratePluginInfo;
  onRefresh: () => Promise<void>;
  onToast: (msg: string, err?: boolean) => void;
}) {
  const [busy, setBusy] = useState(false);
  const [testing, setTesting] = useState(false);
  const { registry, refreshRegistry, operate } = usePluginRegistry(onRefresh);
  const registryMeta = registry?.data.find(item => item.id === plugin.id);
  const forks = registry?.data.filter(item => item.origin === 'custom' && item.forkOf === plugin.id &&
    item.lifecycle !== 'uninstalled');

  useEffect(() => {
    void refreshRegistry();
  }, [plugin.id, plugin.enabled, refreshRegistry]);

  async function handleSystemLifecycleOp(action: 'fork' | 'override' | 'restore_system' | 'enable' | 'disable', forkId?: string) {
    if (!registryMeta) return;
    setBusy(true);
    try {
      await operate(registryMeta, action, forkId);
      onToast({
        fork: `已将系统插件 ${plugin.name} 派生为可编辑自定义副本`,
        override: `已启用自定义覆盖 ${forkId}`,
        restore_system: `已恢复系统插件 ${plugin.name} 默认实现`,
        enable: `已启用基座插件「${plugin.name}」`,
        disable: `已停用基座插件「${plugin.name}」`,
      }[action]);
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), true);
    } finally {
      setBusy(false);
    }
  }

  const enabled = registryMeta?.desiredState === 'enabled';

  // Web search / fetch / terminal specific config state
  const ws = plugin.webSearchSettings;
  const wf = plugin.webFetchSettings;
  const term = plugin.terminalSettings;
  const [provider, setProvider] = useState<SearchProviderKey>(ws?.provider ?? 'deepseek');
  const [baseUrl, setBaseUrl] = useState(ws?.baseUrl ?? PROVIDER_DEFAULTS.deepseek.url);
  const [apiKey, setApiKey] = useState('');
  const [fetchMode, setFetchMode] = useState<'auto' | 'deepseek' | 'direct'>(wf?.mode ?? 'auto');
  const [termMode, setTermMode] = useState<'auto' | 'bwrap' | 'host'>(term?.sandboxMode ?? 'auto');
  const [termNetIso, setTermNetIso] = useState(Boolean(term?.networkIsolated));
  const [termFailClosed, setTermFailClosed] = useState(Boolean(term?.failClosed));
  const [testResult, setTestResult] = useState<{
    ok: boolean;
    message: string;
  } | null>(null);

  useEffect(() => {
    if (ws) {
      setProvider(ws.provider);
      setBaseUrl(ws.baseUrl);
    }
    if (wf) {
      setFetchMode(wf.mode);
    }
    if (term) {
      setTermMode(term.sandboxMode);
      setTermNetIso(term.networkIsolated);
      setTermFailClosed(term.failClosed);
    }
    setApiKey('');
    setTestResult(null);
  }, [plugin.id, ws?.provider, ws?.baseUrl, ws?.configured, wf?.mode, term?.sandboxMode, term?.networkIsolated, term?.failClosed]);

  async function handleSaveTerminal(patch: {
    sandboxMode?: 'auto' | 'bwrap' | 'host';
    networkIsolated?: boolean;
    failClosed?: boolean;
  }) {
    const prevMode = termMode;
    const prevNet = termNetIso;
    const prevFc = termFailClosed;
    const nextMode = patch.sandboxMode ?? termMode;
    const nextNet = patch.networkIsolated ?? termNetIso;
    const nextFc = patch.failClosed ?? termFailClosed;
    setTermMode(nextMode);
    setTermNetIso(nextNet);
    setTermFailClosed(nextFc);
    setBusy(true);
    try {
      await apiFetch('/api/v2/plugins/terminal/settings', {
        method: 'PUT',
        body: JSON.stringify({ sandboxMode: nextMode, networkIsolated: nextNet, failClosed: nextFc }),
      });
      await onRefresh();
      onToast('已更新终端 OS 级沙箱安全策略');
    } catch (err) {
      setTermMode(prevMode);
      setTermNetIso(prevNet);
      setTermFailClosed(prevFc);
      onToast(err instanceof Error ? err.message : String(err), true);
    } finally {
      setBusy(false);
    }
  }

  async function handleSaveWebFetch(nextMode: 'auto' | 'deepseek' | 'direct') {
    const prevMode = fetchMode;
    setFetchMode(nextMode);
    setBusy(true);
    try {
      await apiFetch('/api/v2/plugins/web-fetch/settings', {
        method: 'PUT',
        body: JSON.stringify({ mode: nextMode }),
      });
      await onRefresh();
      onToast('已更新网页抓取驱动模式');
    } catch (err) {
      setFetchMode(prevMode);
      onToast(err instanceof Error ? err.message : String(err), true);
    } finally {
      setBusy(false);
    }
  }

  async function handleSaveWebSearch() {
    setBusy(true);
    try {
      await apiFetch('/api/v2/plugins/web-search/settings', {
        method: 'PUT',
        body: JSON.stringify({
          provider,
          baseUrl: baseUrl.trim(),
          apiKey: apiKey.trim() || undefined,
        }),
      });
      setApiKey('');
      await onRefresh();
      onToast('已加密保存联网搜索配置');
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), true);
    } finally {
      setBusy(false);
    }
  }

  async function handleClearKey() {
    setBusy(true);
    try {
      await apiFetch('/api/v2/plugins/web-search/settings', { method: 'DELETE' });
      await onRefresh();
      onToast('已清除联网搜索 API Key');
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), true);
    } finally {
      setBusy(false);
    }
  }

  async function handleTestWebSearch() {
    setTesting(true);
    setTestResult(null);
    try {
      const res = await apiFetch<{
        ok: true;
        provider: string;
        resultCount: number;
        latencyMs: number;
        sampleTitle?: string;
      }>('/api/v2/plugins/web-search/test', {
        method: 'POST',
        body: JSON.stringify({
          provider,
          baseUrl: baseUrl.trim(),
          apiKey: apiKey.trim() || undefined,
        }),
      });
      setTestResult({
        ok: true,
        message: `${res.provider} 连接成功（${res.latencyMs}ms，返回 ${res.resultCount} 条结果${
          res.sampleTitle ? `，如：${res.sampleTitle}` : ''
        }）`,
      });
    } catch (err) {
      setTestResult({
        ok: false,
        message: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setTesting(false);
    }
  }

  return (
    <div className="flex-1 overflow-y-auto p-6">
      <div className="max-w-2xl space-y-6">
        {/* Header */}
        <div className="flex items-start justify-between gap-4 pb-4 border-b border-zinc-200 dark:border-zinc-800">
          <div className="flex items-start gap-3">
            <div className="p-2.5 rounded-2xl bg-zinc-100 dark:bg-zinc-800 text-zinc-700 dark:text-zinc-200">
              {plugin.category === 'web' ? <Globe className="w-5 h-5" /> : <Blocks className="w-5 h-5" />}
            </div>
            <div className="space-y-1">
              <div className="flex items-center gap-2 flex-wrap">
                <h2 className="text-base font-semibold text-zinc-900 dark:text-zinc-100">{plugin.name}</h2>
                <span className="font-mono text-[11px] px-2 py-0.5 rounded-full bg-zinc-100 dark:bg-zinc-800 text-zinc-500">
                  {plugin.id}
                </span>
                <span className="text-[11px] px-2 py-0.5 rounded-full bg-zinc-100 dark:bg-zinc-800 text-zinc-600 dark:text-zinc-300">
                  系统插件
                </span>
                {registryMeta?.hasUserOverride && (
                  <span className="text-[11px] px-2 py-0.5 rounded-full bg-zinc-100 text-zinc-700 dark:bg-zinc-800 dark:text-zinc-200">
                    已自定义覆盖
                  </span>
                )}
                {registryMeta?.lifecycle === 'degraded' && (
                  <span className="text-[11px] px-2 py-0.5 rounded-full bg-rose-500/12 text-rose-700 dark:text-rose-300">
                    运行降级
                  </span>
                )}
                {plugin.lifecycleState === 'suspended' && (
                  <span className="text-[11px] px-2 py-0.5 rounded-full bg-amber-500/15 text-amber-700 dark:text-amber-300 font-medium">
                    级联挂起（等待上游依赖）
                  </span>
                )}
              </div>
              {registryMeta && (
                <div className="flex flex-wrap items-center gap-1.5 pt-1">
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => void handleSystemLifecycleOp('fork')}
                    className="inline-flex items-center gap-1 px-2 py-1 rounded-lg border border-zinc-200 dark:border-zinc-700 text-[11px] text-zinc-700 dark:text-zinc-200 hover:bg-zinc-100 dark:hover:bg-zinc-800 disabled:opacity-40 transition"
                  >
                    <GitFork className="w-3 h-3" />
                    派生自定义副本
                  </button>
                  {registryMeta.hasUserOverride && (
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => void handleSystemLifecycleOp('restore_system')}
                      className="inline-flex items-center gap-1 px-2 py-1 rounded-lg border border-zinc-200 dark:border-zinc-700 text-[11px] text-zinc-700 dark:text-zinc-200 hover:bg-zinc-100 dark:hover:bg-zinc-800 disabled:opacity-40 transition"
                    >
                      <RotateCcw className="w-3 h-3" />
                      恢复系统默认
                    </button>
                  )}
                </div>
              )}
              {registry && !registryMeta && (
                <p role="alert" className="text-xs">
                  {registry.source === 'live' ? '注册表中未找到此插件' : registry.error}
                  <button type="button" className="ml-2 underline" onClick={() => void refreshRegistry()}>重试</button>
                </p>
              )}
              {registryMeta && forks?.map(fork => (
                <div key={fork.id} className="flex flex-wrap items-center gap-2 pt-1 text-[11px] text-zinc-600 dark:text-zinc-300">
                  <span>{fork.name} v{fork.version}</span>
                  <code className="break-all">{fork.id}</code>
                  <span>{fork.lifecycle}</span>
                  {registryMeta.overrideBundleId === fork.id ? <span>当前覆盖</span> : (
                    <button type="button" disabled={busy || !canOverride(registryMeta, fork)}
                      onClick={() => void handleSystemLifecycleOp('override', fork.id)}
                      className="rounded-lg border border-zinc-200 px-2 py-1 hover:bg-zinc-100 dark:border-zinc-700 dark:hover:bg-zinc-800 disabled:opacity-40">
                      启用自定义覆盖
                    </button>
                  )}
                </div>
              ))}
              {plugin.requires && plugin.requires.length > 0 && (
                <div className="text-[11px] font-mono text-zinc-400">
                  声明依赖：{plugin.requires.join(', ')}
                </div>
              )}
              <p className="text-xs text-zinc-500 dark:text-zinc-400 leading-relaxed">{plugin.description}</p>
            </div>
          </div>

          <button
            type="button"
            disabled={busy || !registryMeta}
            onClick={() => void handleSystemLifecycleOp(enabled ? 'disable' : 'enable')}
            className={`px-3.5 py-1.5 rounded-xl text-xs font-medium border transition shrink-0 ${
              enabled
                ? 'border-emerald-200 dark:border-emerald-500/30 bg-emerald-50 dark:bg-emerald-950/30 text-emerald-700 dark:text-emerald-300'
                : 'border-zinc-200 dark:border-zinc-700 bg-zinc-100 dark:bg-zinc-900 text-zinc-600 dark:text-zinc-300 hover:bg-zinc-200/70'
            }`}
          >
            {!registryMeta ? '状态待确认' : enabled ? '已启用（点击停用）' : '已停用（点击启用）'}
          </button>
        </div>

        {plugin.id === 'core:vision-model' && <VisionModelSettings enabled={plugin.enabled} refresh={onRefresh}/>}
        {plugin.id === 'core:vision-bridge' && <OcrBridgeSettings onRefresh={onRefresh} onToast={onToast} />}
        {plugin.tools.length > 0 && (
        /* Tools exposed by this plugin */
        <div className="space-y-2">
          <div className="text-xs font-medium text-zinc-500">该插件向内核注册的工具原语</div>
          <div className="flex flex-wrap gap-2">
            {plugin.tools.map((t) => (
              <span
                key={t}
                className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg border border-zinc-200 dark:border-zinc-800 bg-zinc-50 dark:bg-zinc-900 font-mono text-xs text-zinc-700 dark:text-zinc-200"
              >
                <Wrench className="w-3 h-3 text-zinc-400" />
                {t}
              </span>
            ))}
          </div>
          <p className="text-[11px] text-zinc-400 leading-relaxed">
            所有基座能力均基于微内核 Scope 动态挂载。停用本插件后，对应工具会立即从活跃注册表卸载，你可以用自举工具或外部插件注册同名实现无缝替换。
          </p>
        </div>

        )}
        {/* Web Search Configuration Card (Exa / Tavily / Custom) */}
        {plugin.id === 'core:web-search' && (
          <div className="rounded-2xl border border-zinc-200 dark:border-zinc-800 bg-zinc-50/70 dark:bg-zinc-900/50 p-5 space-y-4">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2 text-xs font-semibold text-zinc-800 dark:text-zinc-100">
                <KeyRound className="w-4 h-4 text-zinc-500" />
                搜索引擎与密钥
              </div>
              {ws?.configured ? (
                <span className="text-[11px] font-mono px-2 py-0.5 rounded-full bg-emerald-500/15 text-emerald-700 dark:text-emerald-300">
                  {ws.usingSharedDeepSeekKey
                    ? `自动复用 DeepSeek 密钥 (${ws.keyHint})`
                    : `已配置独立密钥 (${ws.keyHint})`}
                </span>
              ) : (
                <span className="text-[11px] px-2 py-0.5 rounded-full bg-amber-500/15 text-amber-700 dark:text-amber-300">
                  未配置密钥
                </span>
              )}
            </div>

            <div className="space-y-3 text-xs">
              <div>
                <label className="block text-zinc-500 mb-1">搜索引擎驱动（可随时替换）</label>
                <select
                  value={provider}
                  onChange={(e) => {
                    const next = e.target.value as SearchProviderKey;
                    setProvider(next);
                    setBaseUrl(PROVIDER_DEFAULTS[next].url);
                  }}
                  className="w-full rounded-xl border border-zinc-200 dark:border-zinc-700 bg-white dark:bg-zinc-950 px-3 py-2 text-xs"
                >
                  {Object.entries(PROVIDER_DEFAULTS).map(([k, info]) => (
                    <option key={k} value={k}>
                      {info.label}
                    </option>
                  ))}
                </select>
                <div className="text-[11px] text-zinc-400 mt-1">{PROVIDER_DEFAULTS[provider].hint}</div>
              </div>

              <div>
                <label className="block text-zinc-500 mb-1">搜索接口地址</label>
                <input
                  value={baseUrl}
                  onChange={(e) => setBaseUrl(e.target.value)}
                  className="w-full rounded-xl border border-zinc-200 dark:border-zinc-700 bg-white dark:bg-zinc-950 px-3 py-2 font-mono text-xs"
                />
              </div>

              <div>
                <label className="block text-zinc-500 mb-1">
                  {provider === 'deepseek'
                    ? '独立 DeepSeek API Key（可选：留空则自动复用已配置的 DeepSeek 模型密钥）'
                    : 'API Key（AES-256-GCM 加密存储，接口永不回传明文）'}
                </label>
                <input
                  type="password"
                  value={apiKey}
                  onChange={(e) => setApiKey(e.target.value)}
                  placeholder={
                    provider === 'deepseek' && ws?.usingSharedDeepSeekKey
                      ? `已自动复用 DeepSeek 供应商密钥 ${ws.keyHint}（无需重复填写）`
                      : ws?.configured
                        ? `已保存 ${ws.keyHint}，留空保持不变`
                        : '粘贴 API Key'
                  }
                  className="w-full rounded-xl border border-zinc-200 dark:border-zinc-700 bg-white dark:bg-zinc-950 px-3 py-2 font-mono text-xs"
                />
              </div>

              <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => void handleSaveWebSearch()}
                    className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-zinc-900 dark:bg-zinc-100 text-white dark:text-zinc-900 text-xs font-medium disabled:opacity-40"
                  >
                    <Save className="w-3.5 h-3.5" />
                    保存配置
                  </button>
                  <button
                    type="button"
                    disabled={testing || (!ws?.configured && !apiKey.trim())}
                    onClick={() => void handleTestWebSearch()}
                    className="inline-flex items-center gap-1.5 px-3 py-2 rounded-xl border border-zinc-200 dark:border-zinc-700 bg-white dark:bg-zinc-950 text-xs text-zinc-700 dark:text-zinc-200 hover:bg-zinc-100 dark:hover:bg-zinc-800 disabled:opacity-40"
                    title="测试连接会向搜索接口发起 1 次真实检索请求"
                  >
                    {testing ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Zap className="w-3.5 h-3.5" />}
                    测试连接
                  </button>
                </div>

                {ws?.hasDedicatedKey && (
                  <button
                    type="button"
                    disabled={busy || plugin.enabled}
                    onClick={() => void handleClearKey()}
                    className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg text-[11px] text-rose-600 dark:text-rose-400 hover:bg-rose-50 dark:hover:bg-rose-950/30 disabled:opacity-40"
                    title={plugin.enabled ? '需先停用插件才可清除独立密钥' : '清除已保存的独立密钥'}
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                    清除独立密钥
                  </button>
                )}
              </div>

              {testResult && (
                <div
                  className={`rounded-xl px-3 py-2.5 border text-xs flex items-start gap-2 ${
                    testResult.ok
                      ? 'bg-emerald-50/70 dark:bg-emerald-950/30 border-emerald-200 dark:border-emerald-800/60 text-emerald-800 dark:text-emerald-200'
                      : 'bg-rose-50/80 dark:bg-rose-950/30 border-rose-200 dark:border-rose-800/60 text-rose-700 dark:text-rose-300'
                  }`}
                >
                  {testResult.ok ? (
                    <CheckCircle2 className="w-4 h-4 shrink-0 mt-0.5" />
                  ) : (
                    <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
                  )}
                  <span>{testResult.message}</span>
                </div>
              )}

              <p className="text-[11px] text-zinc-400 leading-relaxed">
                提示：保存 API Key（或使用自动复用的 DeepSeek 密钥）后，点击右上角「启用」即可让助手在对话中使用 <code className="font-mono">web_search</code>。测试连接会发起 1 次真实检索请求。
              </p>
            </div>
          </div>
        )}

        {/* Web Fetch Driver Card (Auto DeepSeek Markdown / DeepSeek only / Direct free) */}
        {plugin.id === 'core:web-fetch' && wf && (
          <div className="rounded-2xl border border-zinc-200 dark:border-zinc-800 bg-zinc-50/70 dark:bg-zinc-900/50 p-5 space-y-3 text-xs">
            <div className="flex items-center justify-between">
              <span className="font-semibold text-zinc-800 dark:text-zinc-100">网页正文抓取引擎</span>
              <span
                className={`text-[11px] px-2 py-0.5 rounded-full ${
                  wf.deepseekAvailable
                    ? 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'
                    : 'bg-zinc-200 dark:bg-zinc-800 text-zinc-500'
                }`}
              >
                {wf.deepseekAvailable ? 'DeepSeek Fetch 可用（已复用密钥）' : '未配置 DeepSeek 密钥，当前使用本地直连'}
              </span>
            </div>

            <div className="grid grid-cols-1 gap-2">
              {[
                {
                  key: 'auto' as const,
                  title: '自动模式（推荐）',
                  desc: '优先调用 DeepSeek Fetch 获取高质量 Markdown 正文；失败或未配密钥时自动回退到本地直连抓取。',
                },
                {
                  key: 'deepseek' as const,
                  title: '仅 DeepSeek Fetch API',
                  desc: '强制走 DeepSeek 官方抓取接口（5 元 / 1000 次成功请求），不消耗本机出口带宽。',
                },
                {
                  key: 'direct' as const,
                  title: '仅本地直连抓取（免费）',
                  desc: '直接从本机/服务器发起 HTTP 请求并提取正文，零额外 API 费用。',
                },
              ].map((opt) => (
                <button
                  key={opt.key}
                  type="button"
                  disabled={busy}
                  onClick={() => void handleSaveWebFetch(opt.key)}
                  className={`text-left rounded-xl border p-3 transition space-y-0.5 ${
                    fetchMode === opt.key
                      ? 'border-zinc-900 dark:border-zinc-100 bg-zinc-100/70 dark:bg-zinc-800/70'
                      : 'border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-950 hover:border-zinc-300 dark:hover:border-zinc-700'
                  }`}
                >
                  <div className="font-medium text-zinc-900 dark:text-zinc-100">{opt.title}</div>
                  <div className="text-[11px] text-zinc-500 dark:text-zinc-400">{opt.desc}</div>
                </button>
              ))}
            </div>
          </div>
        )}
        {/* Terminal OS-Level Sandbox Card (Linux bubblewrap + Fail-Closed) */}
        {plugin.id === 'core:terminal' && term && (
          <div className="rounded-2xl border border-zinc-200 dark:border-zinc-800 bg-zinc-50/70 dark:bg-zinc-900/50 p-5 space-y-3.5 text-xs">
            <div className="flex items-center justify-between gap-2">
              <span className="font-semibold text-zinc-800 dark:text-zinc-100">OS 级命令隔离沙箱 (bubblewrap)</span>
              <span
                className={`text-[11px] px-2 py-0.5 rounded-full ${
                  term.bwrapAvailable
                    ? 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'
                    : 'bg-zinc-200 dark:bg-zinc-800 text-zinc-500'
                }`}
              >
                {term.bwrapAvailable
                  ? 'Linux bwrap 已就绪'
                  : `当前系统 (${term.platform}) 未启用 bwrap`}
              </span>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
              {[
                { key: 'auto' as const, title: '自动隔离（推荐）', desc: 'Linux 有 bwrap 时自动隔离；否则走宿主审批' },
                { key: 'bwrap' as const, title: '强制 bwrap', desc: '仅允许 bwrap 沙箱，缺失即拒绝执行 (Fail-Closed)' },
                { key: 'host' as const, title: '宿主机模式', desc: '直接使用本机 Shell（遵循对话权限档位审批）' },
              ].map((opt) => (
                <button
                  key={opt.key}
                  type="button"
                  disabled={busy}
                  onClick={() => void handleSaveTerminal({ sandboxMode: opt.key })}
                  className={`text-left rounded-xl border p-3 transition space-y-1 ${
                    termMode === opt.key
                      ? 'border-zinc-900 dark:border-zinc-100 bg-zinc-100/70 dark:bg-zinc-800/70'
                      : 'border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-950'
                  }`}
                >
                  <div className="font-medium text-zinc-900 dark:text-zinc-100">{opt.title}</div>
                  <div className="text-[11px] text-zinc-500 leading-snug">{opt.desc}</div>
                </button>
              ))}
            </div>

            <div className="flex flex-wrap items-center gap-4 pt-1">
              <label className="inline-flex items-center gap-2 cursor-pointer text-zinc-600 dark:text-zinc-300">
                <input
                  type="checkbox"
                  checked={termNetIso}
                  onChange={(e) => void handleSaveTerminal({ networkIsolated: e.target.checked })}
                />
                bwrap 断网隔离（`--unshare-net`）
              </label>
              <label className="inline-flex items-center gap-2 cursor-pointer text-zinc-600 dark:text-zinc-300">
                <input
                  type="checkbox"
                  checked={termFailClosed}
                  onChange={(e) => void handleSaveTerminal({ failClosed: e.target.checked })}
                />
                严格 Fail-Closed（无沙箱时拒绝降级）
              </label>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
