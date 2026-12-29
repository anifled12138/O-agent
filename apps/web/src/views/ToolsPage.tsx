import { useEffect, useMemo, useState } from 'react';
import { Blocks, Bot, Network, Package, Plug, Plus, Search, Sparkles, ShieldCheck, Wrench, X } from 'lucide-react';
import type { MountedUiPanelView } from '@harness/api-contracts';
import { apiFetch, type McpServerStatusView, type SubstratePluginInfo, type ToolItem } from '../api';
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
  const [section, setSection] = useState<'workshop' | 'bundles' | 'agents' | 'a2a'>('workshop');
  const [search, setSearch] = useState('');
  const [selectedKind, setSelectedKind] = useState<'plugin' | 'tool' | 'mcp'>('plugin');
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [creatingMcp, setCreatingMcp] = useState(false);

  // Create form state
  const [newTier, setNewTier] = useState<'L1_FRAGMENT' | 'L3_RELEASE'>('L1_FRAGMENT');
  const [name, setName] = useState('');
  const [desc, setDesc] = useState('');
  const [code, setCode] = useState(L1_TEMPLATE_CODE);
  const [sample, setSample] = useState('{\n  "values": [10, 20, 30, 42]\n}');
  const [fsReadText, setFsReadText] = useState('.');
  const [fsWriteText, setFsWriteText] = useState('');
  const [hostsText, setHostsText] = useState('');
  const [busy, setBusy] = useState(false);

  const filteredTools = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return tools;
    return tools.filter(
      (t) => t.name.toLowerCase().includes(q) || t.description.toLowerCase().includes(q),
    );
  }, [tools, search]);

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
        m.tools.some((t) => t.name.toLowerCase().includes(q) || t.registeredName.toLowerCase().includes(q)),
    );
  }, [mcpServers, search]);

  const customTools = filteredTools.filter((t) => t.tier !== 'BUILTIN');

  useEffect(() => {
    if (creating || creatingMcp) return;
    if (selectedKind === 'tool' && selectedId && tools.some((t) => t.id === selectedId)) return;
    if (selectedKind === 'plugin' && selectedId && plugins.some((p) => p.id === selectedId)) return;
    if (selectedKind === 'mcp' && selectedId && mcpServers.some((m) => m.id === selectedId)) return;
    const firstCustom = tools.find((t) => t.tier !== 'BUILTIN');
    if (firstCustom) {
      setSelectedKind('tool');
      setSelectedId(firstCustom.id);
    } else if (plugins.length > 0) {
      setSelectedKind('plugin');
      setSelectedId(plugins[0].id);
    }
  }, [tools, plugins, mcpServers, selectedId, selectedKind, creating, creatingMcp]);

  const selectedTool = selectedKind === 'tool' ? tools.find((t) => t.id === selectedId) ?? null : null;
  const selectedPlugin = selectedKind === 'plugin' ? plugins.find((p) => p.id === selectedId) ?? null : null;
  const selectedMcp = selectedKind === 'mcp' ? mcpServers.find((m) => m.id === selectedId) ?? null : null;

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
      const res = await apiFetch<{ tool: ToolItem; durationMs: number }>('/api/v2/tools/create', {
        method: 'POST',
        body: JSON.stringify({
          name: name.trim(),
          description: desc.trim() || name.trim(),
          sourceCode: code,
          sampleInput,
          tier: newTier,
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
      setSelectedKind('tool');
      setSelectedId(res.tool.id);
      onToast(`工具 "${res.tool.name}" 已通过沙箱测试并永久热挂载（${res.durationMs}ms）`);
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), true);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="flex-1 flex flex-col min-h-0 h-full">
      {/* Ecosystem Top Switcher */}
      <div className="h-11 px-4 border-b border-zinc-200/80 dark:border-zinc-800/90 bg-white dark:bg-[#131317] flex items-center justify-between shrink-0">
        <div className="inline-flex items-center gap-1 p-0.5 rounded-lg bg-zinc-100 dark:bg-zinc-900 text-xs">
          <button
            type="button"
            onClick={() => setSection('workshop')}
            className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md font-medium transition ${
              section === 'workshop'
                ? 'bg-white dark:bg-zinc-800 text-zinc-900 dark:text-zinc-100 shadow-2xs'
                : 'text-zinc-500 hover:text-zinc-800 dark:hover:text-zinc-200'
            }`}
          >
            <Wrench className="w-3.5 h-3.5" />
            工具、插件与 MCP
          </button>
          <button
            type="button"
            onClick={() => setSection('bundles')}
            className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md font-medium transition ${
              section === 'bundles'
                ? 'bg-white dark:bg-zinc-800 text-zinc-900 dark:text-zinc-100 shadow-2xs'
                : 'text-zinc-500 hover:text-zinc-800 dark:hover:text-zinc-200'
            }`}
          >
            <Package className="w-3.5 h-3.5" />
            插件包与版本
          </button>
          <button
            type="button"
            onClick={() => setSection('agents')}
            className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md font-medium transition ${
              section === 'agents'
                ? 'bg-white dark:bg-zinc-800 text-zinc-900 dark:text-zinc-100 shadow-2xs'
                : 'text-zinc-500 hover:text-zinc-800 dark:hover:text-zinc-200'
            }`}
          >
            <Bot className="w-3.5 h-3.5" />
            子代理角色库
          </button>
          <button
            type="button"
            onClick={() => setSection('a2a')}
            className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md font-medium transition ${
              section === 'a2a'
                ? 'bg-white dark:bg-zinc-800 text-zinc-900 dark:text-zinc-100 shadow-2xs'
                : 'text-zinc-500 hover:text-zinc-800 dark:hover:text-zinc-200'
            }`}
          >
            <Network className="w-3.5 h-3.5" />
            A2A 外部代理
          </button>
        </div>
      </div>

      {section === 'bundles' ? (
        <PluginBundlesPane
          mountedPanels={mountedPanels}
          contractMock={contractMock}
          onToggleContractMock={onToggleContractMock}
          onRefreshGlobal={onRefresh}
          onToast={onToast}
        />
      ) : section === 'agents' ? (
        <div className="flex-1 overflow-y-auto">
          <SubagentRolesPane
            contractMock={contractMock}
            onToggleContractMock={onToggleContractMock}
            onToast={onToast}
          />
        </div>
      ) : section === 'a2a' ? (
        <div className="flex-1 overflow-y-auto">
          <A2APeersPane
            contractMock={contractMock}
            onToggleContractMock={onToggleContractMock}
            onToast={onToast}
          />
        </div>
      ) : (
    <div className="flex-1 flex min-h-0">
      {/* Left Master Sidebar */}
      <aside className="w-72 shrink-0 border-r border-zinc-200 dark:border-zinc-800 bg-zinc-50/50 dark:bg-zinc-950/40 flex flex-col min-h-0">
        <div className="p-3.5 border-b border-zinc-200 dark:border-zinc-800 space-y-2.5">
          <div className="flex items-center justify-between">
            <h1 className="text-sm font-semibold text-zinc-900 dark:text-zinc-100">工具与扩展工坊</h1>
            <div className="flex items-center gap-1">
              <button
                type="button"
                onClick={() => {
                  setCreating(false);
                  setCreatingMcp(true);
                }}
                className="inline-flex items-center gap-1 px-2 py-1 rounded-lg border border-zinc-200 dark:border-zinc-700 text-zinc-700 dark:text-zinc-200 text-xs font-medium hover:bg-zinc-100 dark:hover:bg-zinc-800 transition"
                title="接入外部 MCP 服务"
              >
                <Plug className="w-3 h-3" />
                MCP
              </button>
              <button
                type="button"
                onClick={() => {
                  setCreatingMcp(false);
                  setCreating(true);
                }}
                className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-zinc-900 dark:bg-zinc-100 text-white dark:text-zinc-900 text-xs font-medium hover:opacity-90 transition"
              >
                <Plus className="w-3.5 h-3.5" />
                新建
              </button>
            </div>
          </div>
          <div className="relative">
            <Search className="w-3.5 h-3.5 text-zinc-400 absolute left-2.5 top-1/2 -translate-y-1/2" />
            <input
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="搜索工具名或用途..."
              className="w-full rounded-xl border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 pl-8 pr-2.5 py-1.5 text-xs focus:outline-none focus:border-zinc-400 dark:focus:border-zinc-600"
            />
          </div>
        </div>

        <div className="flex-1 overflow-y-auto p-2.5 space-y-4">
          {/* Custom & Agent Self-Bootstrapped Tools */}
          <div className="space-y-1">
            <div className="px-2 text-[11px] font-medium text-zinc-400 flex items-center justify-between">
              <span>自举与自定义工具</span>
              <span>{customTools.length}</span>
            </div>
            {customTools.length === 0 ? (
              <div className="px-2.5 py-4 rounded-xl border border-dashed border-zinc-200 dark:border-zinc-800 text-[11px] text-zinc-400 leading-relaxed">
                还没有自定义工具。点右上角「新建」，或在对话中让助手现场编写并挂载工具。
              </div>
            ) : (
              customTools.map((t) => {
                const isSelected = !creating && selectedId === t.id;
                const badge = tierMeta(t.tier);
                const enabled = t.enabled !== false;
                return (
                  <button
                    key={t.id}
                    type="button"
                    onClick={() => {
                      setCreating(false);
                      setCreatingMcp(false);
                      setSelectedKind('tool');
                      setSelectedId(t.id);
                    }}
                    className={`w-full text-left px-3 py-2.5 rounded-xl transition space-y-1 ${
                      !creating && selectedKind === 'tool' && selectedId === t.id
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
              })
            )}
          </div>

          {/* Replaceable Substrate Plugins (Everything-as-a-Plugin) */}
          <div className="space-y-1">
            <div className="px-2 text-[11px] font-medium text-zinc-400 flex items-center justify-between">
              <span>基座插件（可启停 / 替换）</span>
              <span>{filteredPlugins.length}</span>
            </div>
            {filteredPlugins.map((p) => {
              const isSelected = !creating && selectedKind === 'plugin' && selectedId === p.id;
              return (
                <button
                  key={p.id}
                  type="button"
                  onClick={() => {
                    setCreating(false);
                    setCreatingMcp(false);
                    setSelectedKind('plugin');
                    setSelectedId(p.id);
                  }}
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
                  <div className="text-[10px] font-mono text-zinc-400 truncate pl-3">
                    {p.tools.join(' · ')}
                  </div>
                </button>
              );
            })}
          </div>
          {/* External MCP Servers (Mounted as Standard Kernel Plugins) */}
          <div className="space-y-1">
            <div className="px-2 text-[11px] font-medium text-zinc-400 flex items-center justify-between">
              <span>外部 MCP 服务</span>
              <span>{filteredMcp.length}</span>
            </div>
            {filteredMcp.length === 0 ? (
              <div className="px-2.5 py-2.5 rounded-xl border border-dashed border-zinc-200 dark:border-zinc-800 text-[11px] text-zinc-400">
                点击上方「MCP」可挂载外部 stdio / HTTP MCP Server。
              </div>
            ) : (
              filteredMcp.map((m) => {
                const isSelected = !creating && !creatingMcp && selectedKind === 'mcp' && selectedId === m.id;
                return (
                  <button
                    key={m.id}
                    type="button"
                    onClick={() => {
                      setCreating(false);
                      setCreatingMcp(false);
                      setSelectedKind('mcp');
                      setSelectedId(m.id);
                    }}
                    className={`w-full text-left px-3 py-2 rounded-xl transition space-y-0.5 ${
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
                      <span className="text-[10px] font-mono text-zinc-400 shrink-0">{m.tools.length}</span>
                    </div>
                  </button>
                );
              })
            )}
          </div>
        </div>
      </aside>

      {/* Right Detail / Create Pane */}
      <div className="flex-1 min-w-0 flex flex-col min-h-0 bg-white dark:bg-[#141417]">
        {creating ? (
          <div className="flex-1 overflow-y-auto p-6">
            <div className="max-w-2xl space-y-5">
              <div className="flex items-center justify-between">
                <div>
                  <h2 className="text-base font-semibold text-zinc-900 dark:text-zinc-100">新建自定义工具</h2>
                  <p className="text-xs text-zinc-500 dark:text-zinc-400 mt-0.5">
                    创建后自动通过安全审计与沙箱试跑、永久持久化并热挂载，助手在对话中可直接调用。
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

              {/* Tier / Template Selector */}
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
                  {busy ? '正在沙箱测试...' : '测试并热挂载'}
                </button>
              </div>
            </div>
          </div>
        ) : creatingMcp || selectedMcp ? (
          <McpServerPane
            server={selectedMcp}
            isCreating={creatingMcp}
            onCancelCreate={() => setCreatingMcp(false)}
            onSaved={async (id) => {
              setCreatingMcp(false);
              await onRefresh();
              setSelectedKind('mcp');
              setSelectedId(id);
            }}
            onDeleted={async () => {
              setSelectedId(null);
              await onRefresh();
            }}
            onRefresh={onRefresh}
            onToast={onToast}
          />
        ) : selectedPlugin ? (
          <SubstratePluginPane plugin={selectedPlugin} onRefresh={onRefresh} onToast={onToast} />
        ) : selectedTool ? (
          <ToolDetailPane
            tool={selectedTool}
            onRefresh={onRefresh}
            onDeleted={() => setSelectedId(null)}
            onToast={onToast}
          />
        ) : (
          <div className="flex-1 flex items-center justify-center text-xs text-zinc-400">
            请从左侧选择一个工具查看详情，或点击「新建」创建一个工具。
          </div>
        )}
      </div>
    </div>
      )}
    </div>
  );
}
