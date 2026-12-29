import { useEffect, useMemo, useState } from 'react';
import {
  ArrowUpCircle,
  Blocks,
  Bot,
  Network,
  Package,
  Plug,
  Plus,
  Search,
  ShieldCheck,
  Sparkles,
  Wrench,
  X,
} from 'lucide-react';
import type { MountedUiPanelView } from '@harness/api-contracts';
import { apiFetch, type McpServerStatusView, type SubstratePluginInfo, type ToolItem } from '../api';
import { pluginLifecycleApi } from '../services/platformApi';
import { ToolDetailPane, tierMeta } from '../components/ToolDetailPane';
import { SubstratePluginPane } from '../components/SubstratePluginPane';
import { McpServerPane } from '../components/McpServerPane';
import { SubagentRolesPane } from '../components/ecosystem/SubagentRolesPane';
import { A2APeersPane } from '../components/ecosystem/A2APeersPane';
import { PluginBundlesPane } from '../components/ecosystem/PluginBundlesPane';

const L1_TEMPLATE_CODE = `(input) => {
  const nums = Array.isArray(input.values) ? input.values.map(Number).filter(Number.isFinite) : [];
  if (nums.length === 0) return { count: 0, mean: 0, max: null, min: null };
  const sum = nums.reduce((a, b) => a + b, 0);
  return {
    count: nums.length,
    mean: Number((sum / nums.length).toFixed(4)),
    max: Math.max(...nums),
    min: Math.min(...nums),
  };
}`;

const L3_TEMPLATE_CODE = `async (input, broker) => {
  const target = String(input.path || 'README.md');
  const content = await broker.fs.read(target);
  const lines = content.split(/\\r?\\n/);
  return { path: target, lineCount: lines.length, preview: lines.slice(0, 5).join('\\n') };
}`;

function parseList(text: string): string[] {
  return text
    .split(/[\n,，]/)
    .map((s) => s.trim())
    .filter(Boolean);
}

type TopSection = 'extensions' | 'mcp' | 'agents';
type ExtensionsSubTab = 'bundles' | 'builtin' | 'legacy';
type AgentsSubTab = 'roles' | 'a2a';

export function ToolsPage({
  tools,
  plugins,
  mcpServers,
  mountedPanels = [],
  contractMock = false,
  onToggleContractMock = () => {},
  onRefresh,
  onToast,
}: {
  tools: ToolItem[];
  plugins: SubstratePluginInfo[];
  mcpServers: McpServerStatusView[];
  mountedPanels?: MountedUiPanelView[];
  contractMock?: boolean;
  onToggleContractMock?: () => void;
  onRefresh: () => Promise<void>;
  onToast: (msg: string, err?: boolean) => void;
}) {
  const [section, setSection] = useState<TopSection>('extensions');
  const [extTab, setExtTab] = useState<ExtensionsSubTab>('builtin');
  const [agentsTab, setAgentsTab] = useState<AgentsSubTab>('roles');

  const [search, setSearch] = useState('');
  const [selectedPluginId, setSelectedPluginId] = useState<string | null>(null);
  const [selectedToolId, setSelectedToolId] = useState<string | null>(null);
  const [selectedMcpId, setSelectedMcpId] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [creatingMcp, setCreatingMcp] = useState(false);
  const [migratingLegacy, setMigratingLegacy] = useState(false);

  // Create form state (creates versioned PluginBundle by default)
  const [newTier, setNewTier] = useState<'L1_FRAGMENT' | 'L3_RELEASE'>('L1_FRAGMENT');
  const [name, setName] = useState('');
  const [desc, setDesc] = useState('');
  const [code, setCode] = useState(L1_TEMPLATE_CODE);
  const [sample, setSample] = useState('{\n  "values": [10, 20, 30, 42]\n}');
  const [fsReadText, setFsReadText] = useState('.');
  const [fsWriteText, setFsWriteText] = useState('');
  const [hostsText, setHostsText] = useState('');
  const [busy, setBusy] = useState(false);

  const customTools = useMemo(() => tools.filter((t) => t.tier !== 'BUILTIN'), [tools]);

  const filteredTools = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return customTools;
    return customTools.filter(
      (t) => t.name.toLowerCase().includes(q) || t.description.toLowerCase().includes(q),
    );
  }, [customTools, search]);

  const filteredPlugins = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return plugins;
    return plugins.filter(
      (p) =>
        p.name.toLowerCase().includes(q) ||
        p.id.toLowerCase().includes(q) ||
        p.description.toLowerCase().includes(q) ||
        p.tools.some((t) => t.toLowerCase().includes(q)),
    );
  }, [plugins, search]);

  const filteredMcp = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return mcpServers;
    return mcpServers.filter(
      (m) =>
        m.name.toLowerCase().includes(q) ||
        m.tools.some(
          (t) => t.name.toLowerCase().includes(q) || t.registeredName.toLowerCase().includes(q),
        ),
    );
  }, [mcpServers, search]);

  useEffect(() => {
    if (!selectedPluginId || !plugins.some((p) => p.id === selectedPluginId)) {
      setSelectedPluginId(plugins[0]?.id ?? null);
    }
  }, [plugins, selectedPluginId]);

  useEffect(() => {
    if (!selectedToolId || !customTools.some((t) => t.id === selectedToolId)) {
      setSelectedToolId(customTools[0]?.id ?? null);
    }
  }, [customTools, selectedToolId]);

  useEffect(() => {
    if (!selectedMcpId || !mcpServers.some((m) => m.id === selectedMcpId)) {
      setSelectedMcpId(mcpServers[0]?.id ?? null);
    }
  }, [mcpServers, selectedMcpId]);

  const selectedPlugin = plugins.find((p) => p.id === selectedPluginId) ?? null;
  const selectedTool = customTools.find((t) => t.id === selectedToolId) ?? null;
  const selectedMcp = mcpServers.find((m) => m.id === selectedMcpId) ?? null;

  function applyTemplate(tier: 'L1_FRAGMENT' | 'L3_RELEASE') {
    setNewTier(tier);
    if (tier === 'L1_FRAGMENT') {
      setCode(L1_TEMPLATE_CODE);
      setSample('{\n  "values": [10, 20, 30, 42]\n}');
    } else {
      setCode(L3_TEMPLATE_CODE);
      setSample('{\n  "path": "notes.txt"\n}');
      setFsReadText('.');
      setFsWriteText('');
      setHostsText('');
    }
  }

  async function handleCreate() {
    if (!name.trim()) return;
    setBusy(true);
    try {
      const sampleInput = JSON.parse(sample || '{}') as Record<string, unknown>;
      await apiFetch<{ tool?: ToolItem; durationMs?: number }>('/api/v2/tools/create', {
        method: 'POST',
        body: JSON.stringify({
          name: name.trim(),
          description: desc.trim() || name.trim(),
          sourceCode: code,
          sampleInput,
          tier: newTier,
          asBundle: true,
          permissions:
            newTier === 'L3_RELEASE'
              ? {
                  fsReadPaths: parseList(fsReadText),
                  fsWritePaths: parseList(fsWriteText),
                  netHttpsHosts: parseList(hostsText),
                  timeoutMs: 5000,
                }
              : undefined,
        }),
      });
      setCreating(false);
      setName('');
      setDesc('');
      await onRefresh();
      setExtTab('bundles');
      onToast(`扩展工具 "${name.trim()}" 已通过沙箱校验并纳入版本化插件包管理`);
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), true);
    } finally {
      setBusy(false);
    }
  }

  async function handleMigrateLegacyTools() {
    setMigratingLegacy(true);
    try {
      const res = await pluginLifecycleApi.migrateLegacyTools();
      onToast(`已将 ${res.migrated} 个旧工具无损升级为版本化插件包（跳过 ${res.skipped} 个）`);
      await onRefresh();
      setExtTab('bundles');
    } catch (err) {
      onToast(err instanceof Error ? err.message : '迁移失败', true);
    } finally {
      setMigratingLegacy(false);
    }
  }

  return (
    <div className="flex-1 flex flex-col min-h-0 h-full">
      {/* Unified 3-Tab Top Bar (Zero Duplicate Plugin Tabs) */}
      <div className="min-h-11 px-4 py-1.5 border-b border-zinc-200/80 dark:border-zinc-800/90 bg-white dark:bg-[#131317] flex flex-wrap items-center justify-between gap-2 shrink-0">
        <div className="inline-flex items-center gap-1 p-0.5 rounded-lg bg-zinc-100 dark:bg-zinc-900 text-xs">
          <button
            type="button"
            onClick={() => {
              setSection('extensions');
              setCreating(false);
            }}
            className={`inline-flex items-center gap-1.5 px-3 py-1 rounded-md font-medium transition ${
              section === 'extensions'
                ? 'bg-white dark:bg-zinc-800 text-zinc-900 dark:text-zinc-100 shadow-2xs'
                : 'text-zinc-500 hover:text-zinc-800 dark:hover:text-zinc-200'
            }`}
          >
            <Package className="w-3.5 h-3.5" />
            插件与扩展
          </button>
          <button
            type="button"
            onClick={() => {
              setSection('mcp');
              setCreatingMcp(false);
            }}
            className={`inline-flex items-center gap-1.5 px-3 py-1 rounded-md font-medium transition ${
              section === 'mcp'
                ? 'bg-white dark:bg-zinc-800 text-zinc-900 dark:text-zinc-100 shadow-2xs'
                : 'text-zinc-500 hover:text-zinc-800 dark:hover:text-zinc-200'
            }`}
          >
            <Plug className="w-3.5 h-3.5" />
            MCP 服务 ({mcpServers.length})
          </button>
          <button
            type="button"
            onClick={() => setSection('agents')}
            className={`inline-flex items-center gap-1.5 px-3 py-1 rounded-md font-medium transition ${
              section === 'agents'
                ? 'bg-white dark:bg-zinc-800 text-zinc-900 dark:text-zinc-100 shadow-2xs'
                : 'text-zinc-500 hover:text-zinc-800 dark:hover:text-zinc-200'
            }`}
          >
            <Bot className="w-3.5 h-3.5" />
            代理与协作
          </button>
        </div>

        {/* Context-Specific Right Actions */}
        {section === 'extensions' && (
          <div className="flex flex-wrap items-center gap-1.5 text-xs">
            <div className="inline-flex items-center gap-0.5 p-0.5 rounded-lg bg-zinc-100 dark:bg-zinc-900">
              <button
                type="button"
                onClick={() => {
                  setExtTab('builtin');
                  setCreating(false);
                }}
                className={`px-2.5 py-1 rounded-md font-medium transition ${
                  extTab === 'builtin' && !creating
                    ? 'bg-white dark:bg-zinc-800 text-zinc-900 dark:text-zinc-100 shadow-2xs'
                    : 'text-zinc-500 hover:text-zinc-800 dark:hover:text-zinc-200'
                }`}
              >
                内置模块 ({plugins.length})
              </button>
              <button
                type="button"
                onClick={() => {
                  setExtTab('bundles');
                  setCreating(false);
                }}
                className={`px-2.5 py-1 rounded-md font-medium transition ${
                  extTab === 'bundles' && !creating
                    ? 'bg-white dark:bg-zinc-800 text-zinc-900 dark:text-zinc-100 shadow-2xs'
                    : 'text-zinc-500 hover:text-zinc-800 dark:hover:text-zinc-200'
                }`}
              >
                扩展插件包与版本
              </button>
              {customTools.length > 0 && (
                <button
                  type="button"
                  onClick={() => {
                    setExtTab('legacy');
                    setCreating(false);
                  }}
                  className={`px-2.5 py-1 rounded-md font-medium transition ${
                    extTab === 'legacy' && !creating
                      ? 'bg-white dark:bg-zinc-800 text-zinc-900 dark:text-zinc-100 shadow-2xs'
                      : 'text-zinc-500 hover:text-zinc-800 dark:hover:text-zinc-200'
                  }`}
                >
                  旧单工具 ({customTools.length})
                </button>
              )}
            </div>

            {customTools.length > 0 && (
              <button
                type="button"
                disabled={migratingLegacy}
                onClick={() => void handleMigrateLegacyTools()}
                className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg border border-indigo-200 dark:border-indigo-800 text-indigo-600 dark:text-indigo-300 hover:bg-indigo-50 dark:hover:bg-indigo-950/30 font-medium disabled:opacity-40"
              >
                <ArrowUpCircle className="w-3.5 h-3.5" />
                {migratingLegacy ? '升级中...' : '升级旧工具为插件包'}
              </button>
            )}

            <button
              type="button"
              onClick={() => setCreating(true)}
              className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-zinc-900 dark:bg-zinc-100 text-white dark:text-zinc-900 font-medium hover:opacity-90 transition"
            >
              <Plus className="w-3.5 h-3.5" />
              新建扩展工具
            </button>
          </div>
        )}

        {section === 'agents' && (
          <div className="inline-flex items-center gap-0.5 p-0.5 rounded-lg bg-zinc-100 dark:bg-zinc-900 text-xs">
            <button
              type="button"
              onClick={() => setAgentsTab('roles')}
              className={`inline-flex items-center gap-1 px-2.5 py-1 rounded-md font-medium transition ${
                agentsTab === 'roles'
                  ? 'bg-white dark:bg-zinc-800 text-zinc-900 dark:text-zinc-100 shadow-2xs'
                  : 'text-zinc-500 hover:text-zinc-800 dark:hover:text-zinc-200'
              }`}
            >
              <Bot className="w-3.5 h-3.5" />
              子代理角色库
            </button>
            <button
              type="button"
              onClick={() => setAgentsTab('a2a')}
              className={`inline-flex items-center gap-1 px-2.5 py-1 rounded-md font-medium transition ${
                agentsTab === 'a2a'
                  ? 'bg-white dark:bg-zinc-800 text-zinc-900 dark:text-zinc-100 shadow-2xs'
                  : 'text-zinc-500 hover:text-zinc-800 dark:hover:text-zinc-200'
              }`}
            >
              <Network className="w-3.5 h-3.5" />
              A2A 外部代理
            </button>
          </div>
        )}
      </div>

      {/* Tab 3: Agents & Collaboration */}
      {section === 'agents' ? (
        <div className="flex-1 overflow-y-auto">
          {agentsTab === 'roles' ? (
            <SubagentRolesPane
              contractMock={contractMock}
              onToggleContractMock={onToggleContractMock}
              onToast={onToast}
            />
          ) : (
            <A2APeersPane
              contractMock={contractMock}
              onToggleContractMock={onToggleContractMock}
              onToast={onToast}
            />
          )}
        </div>
      ) : section === 'mcp' ? (
        /* Tab 2: Dedicated MCP Servers */
        <div className="flex-1 flex min-h-0">
          <aside className="w-72 shrink-0 border-r border-zinc-200 dark:border-zinc-800 bg-zinc-50/50 dark:bg-zinc-950/40 flex flex-col min-h-0">
            <div className="p-3.5 border-b border-zinc-200 dark:border-zinc-800 space-y-2.5">
              <div className="flex items-center justify-between">
                <h1 className="text-sm font-semibold text-zinc-900 dark:text-zinc-100">外部 MCP 服务</h1>
                <button
                  type="button"
                  onClick={() => setCreatingMcp(true)}
                  className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-zinc-900 dark:bg-zinc-100 text-white dark:text-zinc-900 text-xs font-medium hover:opacity-90 transition"
                >
                  <Plus className="w-3.5 h-3.5" />
                  接入 MCP
                </button>
              </div>
              <div className="relative">
                <Search className="w-3.5 h-3.5 text-zinc-400 absolute left-2.5 top-1/2 -translate-y-1/2" />
                <input
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                  placeholder="搜索 MCP 服务或工具..."
                  className="w-full rounded-xl border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 pl-8 pr-2.5 py-1.5 text-xs focus:outline-none focus:border-zinc-400 dark:focus:border-zinc-600"
                />
              </div>
            </div>

            <div className="flex-1 overflow-y-auto p-2.5 space-y-1">
              {filteredMcp.length === 0 ? (
                <div className="px-3 py-6 rounded-xl border border-dashed border-zinc-200 dark:border-zinc-800 text-center text-xs text-zinc-400 leading-relaxed">
                  暂未挂载 MCP 服务。点击右上角「接入 MCP」挂载外部 stdio 或 HTTP MCP Server。
                </div>
              ) : (
                filteredMcp.map((m) => {
                  const isSelected = !creatingMcp && selectedMcpId === m.id;
                  return (
                    <button
                      key={m.id}
                      type="button"
                      onClick={() => {
                        setCreatingMcp(false);
                        setSelectedMcpId(m.id);
                      }}
                      className={`w-full text-left px-3 py-2.5 rounded-xl transition space-y-0.5 ${
                        isSelected
                          ? 'bg-white dark:bg-zinc-900 shadow-2xs ring-1 ring-zinc-200 dark:ring-zinc-700 text-zinc-900 dark:text-zinc-100'
                          : 'text-zinc-600 dark:text-zinc-400 hover:bg-zinc-200/40 dark:hover:bg-zinc-900/60'
                      }`}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="inline-flex items-center gap-1.5 min-w-0">
                          <span
                            className={`w-1.5 h-1.5 rounded-full shrink-0 ${
                              m.status === 'connected'
                                ? 'bg-emerald-500'
                                : m.status === 'error'
                                  ? 'bg-rose-500'
                                  : 'bg-zinc-300 dark:bg-zinc-700'
                            }`}
                          />
                          <Plug className="w-3.5 h-3.5 text-indigo-400 shrink-0" />
                          <span className="text-xs font-medium truncate">{m.name}</span>
                        </span>
                        <span className="text-[10px] font-mono text-zinc-400 shrink-0">
                          {m.tools.length} 工具
                        </span>
                      </div>
                    </button>
                  );
                })
              )}
            </div>
          </aside>

          <div className="flex-1 min-w-0 flex flex-col min-h-0 bg-white dark:bg-[#141417]">
            {creatingMcp || selectedMcp ? (
              <McpServerPane
                server={selectedMcp}
                isCreating={creatingMcp}
                onCancelCreate={() => setCreatingMcp(false)}
                onSaved={async (id) => {
                  setCreatingMcp(false);
                  await onRefresh();
                  setSelectedMcpId(id);
                }}
                onDeleted={async () => {
                  setSelectedMcpId(null);
                  await onRefresh();
                }}
                onRefresh={onRefresh}
                onToast={onToast}
              />
            ) : (
              <div className="flex-1 flex flex-col items-center justify-center gap-3 text-xs text-zinc-400">
                <Plug className="w-8 h-8 text-zinc-300 dark:text-zinc-700" />
                <div>选择左侧 MCP 服务查看配置与工具，或点击「接入 MCP」新增服务。</div>
              </div>
            )}
          </div>
        </div>
      ) : creating ? (
        /* Create New Versioned Extension Tool */
        <div className="flex-1 overflow-y-auto p-6 bg-white dark:bg-[#141417]">
          <div className="max-w-2xl mx-auto space-y-5">
            <div className="flex items-center justify-between">
              <div>
                <h2 className="text-base font-semibold text-zinc-900 dark:text-zinc-100">新建扩展工具插件包</h2>
                <p className="text-xs text-zinc-500 dark:text-zinc-400 mt-0.5">
                  创建后自动通过 AST 安全审计与沙箱试跑，直接纳入统一 PluginBundle 版本管理（支持多版本归档、权限 Diff 与一键回滚）。
                </p>
              </div>
              <button
                type="button"
                onClick={() => setCreating(false)}
                className="p-1.5 rounded-lg text-zinc-400 hover:text-zinc-700 dark:hover:text-zinc-200"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
              <button
                type="button"
                onClick={() => applyTemplate('L1_FRAGMENT')}
                className={`text-left rounded-xl border p-3.5 transition space-y-1 ${
                  newTier === 'L1_FRAGMENT'
                    ? 'border-indigo-500 bg-indigo-50/50 dark:bg-indigo-950/30'
                    : 'border-zinc-200 dark:border-zinc-800 hover:border-zinc-300 dark:hover:border-zinc-700'
                }`}
              >
                <div className="flex items-center gap-1.5 text-xs font-semibold text-zinc-900 dark:text-zinc-100">
                  <Sparkles className="w-3.5 h-3.5 text-amber-500" />
                  纯函数工具 (L1)
                </div>
                <p className="text-[11px] text-zinc-500 leading-relaxed">
                  零 I/O 隔离 Worker，适合数据清洗、文本解析、指标统计与格式转换。
                </p>
              </button>
              <button
                type="button"
                onClick={() => applyTemplate('L3_RELEASE')}
                className={`text-left rounded-xl border p-3.5 transition space-y-1 ${
                  newTier === 'L3_RELEASE'
                    ? 'border-indigo-500 bg-indigo-50/50 dark:bg-indigo-950/30'
                    : 'border-zinc-200 dark:border-zinc-800 hover:border-zinc-300 dark:hover:border-zinc-700'
                }`}
              >
                <div className="flex items-center gap-1.5 text-xs font-semibold text-zinc-900 dark:text-zinc-100">
                  <ShieldCheck className="w-3.5 h-3.5 text-emerald-500" />
                  受控插件 (L3 Broker)
                </div>
                <p className="text-[11px] text-zinc-500 leading-relaxed">
                  通过零信任代理访问白名单内的工作区文件或 HTTPS 接口（自动防越界/SSRF）。
                </p>
              </button>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label className="block text-xs font-medium text-zinc-600 dark:text-zinc-300 mb-1">工具英文名</label>
                <input
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  placeholder="例如 calc_metrics"
                  className="w-full rounded-xl border border-zinc-200 dark:border-zinc-800 bg-zinc-50 dark:bg-zinc-900 px-3 py-2 text-xs font-mono"
                />
              </div>
              <div>
                <label className="block text-xs font-medium text-zinc-600 dark:text-zinc-300 mb-1">一句话用途说明</label>
                <input
                  value={desc}
                  onChange={(e) => setDesc(e.target.value)}
                  placeholder="例如：计算数组均值、最大值与最小值"
                  className="w-full rounded-xl border border-zinc-200 dark:border-zinc-800 bg-zinc-50 dark:bg-zinc-900 px-3 py-2 text-xs"
                />
              </div>
            </div>

            <div>
              <label className="block text-xs font-medium text-zinc-600 dark:text-zinc-300 mb-1">
                工具源码（{newTier === 'L3_RELEASE' ? 'async (input, broker) => ({ ... })' : '(input) => ({ ... })'}）
              </label>
              <textarea
                value={code}
                onChange={(e) => setCode(e.target.value)}
                rows={8}
                spellCheck={false}
                className="w-full rounded-xl border border-zinc-200 dark:border-zinc-800 bg-zinc-950 text-emerald-300 p-3.5 text-xs font-mono leading-relaxed"
              />
            </div>

            <div>
              <label className="block text-xs font-medium text-zinc-600 dark:text-zinc-300 mb-1">验证输入 (JSON)</label>
              <textarea
                value={sample}
                onChange={(e) => setSample(e.target.value)}
                rows={3}
                spellCheck={false}
                className="w-full rounded-xl border border-zinc-200 dark:border-zinc-800 bg-zinc-50 dark:bg-zinc-900 p-2.5 text-xs font-mono"
              />
            </div>

            {newTier === 'L3_RELEASE' && (
              <div className="rounded-xl border border-zinc-200 dark:border-zinc-800 bg-zinc-50/70 dark:bg-zinc-900/50 p-4 grid grid-cols-1 sm:grid-cols-3 gap-3 text-xs">
                <div>
                  <label className="block text-zinc-500 mb-1">允许读路径</label>
                  <input
                    value={fsReadText}
                    onChange={(e) => setFsReadText(e.target.value)}
                    placeholder="."
                    className="w-full rounded-lg border border-zinc-200 dark:border-zinc-700 bg-white dark:bg-zinc-950 px-2.5 py-1.5 font-mono"
                  />
                </div>
                <div>
                  <label className="block text-zinc-500 mb-1">允许写路径</label>
                  <input
                    value={fsWriteText}
                    onChange={(e) => setFsWriteText(e.target.value)}
                    placeholder="留空只读"
                    className="w-full rounded-lg border border-zinc-200 dark:border-zinc-700 bg-white dark:bg-zinc-950 px-2.5 py-1.5 font-mono"
                  />
                </div>
                <div>
                  <label className="block text-zinc-500 mb-1">允许 HTTPS 域名</label>
                  <input
                    value={hostsText}
                    onChange={(e) => setHostsText(e.target.value)}
                    placeholder="留空断网"
                    className="w-full rounded-lg border border-zinc-200 dark:border-zinc-700 bg-white dark:bg-zinc-950 px-2.5 py-1.5 font-mono"
                  />
                </div>
              </div>
            )}

            <div className="flex justify-end gap-2 pt-2">
              <button
                type="button"
                onClick={() => setCreating(false)}
                className="px-4 py-2 rounded-xl border border-zinc-200 dark:border-zinc-800 text-xs text-zinc-600 dark:text-zinc-300"
              >
                取消
              </button>
              <button
                type="button"
                disabled={busy || !name.trim()}
                onClick={() => void handleCreate()}
                className="px-4 py-2 rounded-xl bg-indigo-600 hover:bg-indigo-500 text-white text-xs font-medium disabled:opacity-40 transition"
              >
                {busy ? '正在沙箱测试...' : '测试并安装为插件包'}
              </button>
            </div>
          </div>
        </div>
      ) : extTab === 'bundles' ? (
        /* Tab 1A: Unified Versioned Plugin Bundles */
        <PluginBundlesPane
          mountedPanels={mountedPanels}
          contractMock={contractMock}
          onToggleContractMock={onToggleContractMock}
          onRefreshGlobal={onRefresh}
          onToast={onToast}
        />
      ) : extTab === 'legacy' ? (
        /* Tab 1C: Legacy Single-File Tools (with upgrade path) */
        <div className="flex-1 flex min-h-0">
          <aside className="w-72 shrink-0 border-r border-zinc-200 dark:border-zinc-800 bg-zinc-50/50 dark:bg-zinc-950/40 flex flex-col min-h-0">
            <div className="p-3.5 border-b border-zinc-200 dark:border-zinc-800 space-y-2">
              <div className="text-xs font-semibold text-zinc-900 dark:text-zinc-100">旧单脚本工具</div>
              <p className="text-[11px] text-zinc-500 leading-relaxed">
                建议点击右上角「升级旧工具为插件包」，升级后自动获得多版本历史、权限 Diff 与一键回滚。
              </p>
            </div>
            <div className="flex-1 overflow-y-auto p-2.5 space-y-1">
              {filteredTools.map((t) => {
                const badge = tierMeta(t.tier);
                const enabled = t.enabled !== false;
                return (
                  <button
                    key={t.id}
                    type="button"
                    onClick={() => setSelectedToolId(t.id)}
                    className={`w-full text-left px-3 py-2.5 rounded-xl transition space-y-1 ${
                      selectedToolId === t.id
                        ? 'bg-white dark:bg-zinc-900 shadow-2xs ring-1 ring-zinc-200 dark:ring-zinc-700'
                        : 'hover:bg-zinc-200/40 dark:hover:bg-zinc-900/60'
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="inline-flex items-center gap-1.5 min-w-0">
                        <span
                          className={`w-1.5 h-1.5 rounded-full shrink-0 ${
                            enabled ? 'bg-emerald-500' : 'bg-zinc-300 dark:bg-zinc-700'
                          }`}
                        />
                        <Wrench className="w-3 h-3 text-zinc-400 shrink-0" />
                        <span className="font-mono text-xs font-medium text-zinc-900 dark:text-zinc-100 truncate">
                          {t.name}
                        </span>
                      </span>
                      <span className={`text-[10px] px-1.5 py-0.5 rounded-full shrink-0 ${badge.cls}`}>
                        {t.tier === 'L1_FRAGMENT' ? 'L1' : t.tier === 'L2_CAPSULE' ? 'L2' : 'L3'}
                      </span>
                    </div>
                    <div className="text-[11px] text-zinc-500 dark:text-zinc-400 truncate pl-3">
                      {t.description}
                    </div>
                  </button>
                );
              })}
            </div>
          </aside>

          <div className="flex-1 min-w-0 flex flex-col min-h-0 bg-white dark:bg-[#141417]">
            {selectedTool ? (
              <ToolDetailPane
                tool={selectedTool}
                onRefresh={onRefresh}
                onDeleted={() => setSelectedToolId(null)}
                onToast={onToast}
              />
            ) : (
              <div className="flex-1 flex items-center justify-center text-xs text-zinc-400">
                已无旧单脚本工具，全部扩展均已由统一插件包管理。
              </div>
            )}
          </div>
        </div>
      ) : (
        /* Tab 1B: Built-in Core Substrate Modules */
        <div className="flex-1 flex min-h-0">
          <aside className="w-72 shrink-0 border-r border-zinc-200 dark:border-zinc-800 bg-zinc-50/50 dark:bg-zinc-950/40 flex flex-col min-h-0">
            <div className="p-3.5 border-b border-zinc-200 dark:border-zinc-800 space-y-2.5">
              <div className="text-xs font-semibold text-zinc-900 dark:text-zinc-100">内置核心模块</div>
              <div className="relative">
                <Search className="w-3.5 h-3.5 text-zinc-400 absolute left-2.5 top-1/2 -translate-y-1/2" />
                <input
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                  placeholder="搜索内置模块或工具名..."
                  className="w-full rounded-xl border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 pl-8 pr-2.5 py-1.5 text-xs focus:outline-none focus:border-zinc-400 dark:focus:border-zinc-600"
                />
              </div>
            </div>

            <div className="flex-1 overflow-y-auto p-2.5 space-y-1">
              {filteredPlugins.map((p) => {
                const isSelected = selectedPluginId === p.id;
                return (
                  <button
                    key={p.id}
                    type="button"
                    onClick={() => setSelectedPluginId(p.id)}
                    className={`w-full text-left px-3 py-2.5 rounded-xl transition space-y-1 ${
                      isSelected
                        ? 'bg-white dark:bg-zinc-900 shadow-2xs ring-1 ring-zinc-200 dark:ring-zinc-700 text-zinc-900 dark:text-zinc-100'
                        : 'text-zinc-600 dark:text-zinc-400 hover:bg-zinc-200/40 dark:hover:bg-zinc-900/60'
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="inline-flex items-center gap-1.5 min-w-0">
                        <span
                          className={`w-1.5 h-1.5 rounded-full shrink-0 ${
                            p.enabled ? 'bg-emerald-500' : 'bg-zinc-300 dark:bg-zinc-700'
                          }`}
                        />
                        <Blocks className="w-3.5 h-3.5 text-zinc-400 shrink-0" />
                        <span className="text-xs font-medium truncate">{p.name}</span>
                      </span>
                      <span className="text-[10px] font-mono text-zinc-400 shrink-0">
                        {p.tools.length} 工具
                      </span>
                    </div>
                    {p.tools.length > 0 && (
                      <div className="text-[10px] font-mono text-zinc-400 truncate pl-3">
                        {p.tools.join(', ')}
                      </div>
                    )}
                  </button>
                );
              })}
            </div>
          </aside>

          <div className="flex-1 min-w-0 flex flex-col min-h-0 bg-white dark:bg-[#141417]">
            {selectedPlugin ? (
              <SubstratePluginPane plugin={selectedPlugin} onRefresh={onRefresh} onToast={onToast} />
            ) : (
              <div className="flex-1 flex items-center justify-center text-xs text-zinc-400">
                请从左侧选择一个内置核心模块查看详情与配置。
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
