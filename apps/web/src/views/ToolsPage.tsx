import { useEffect, useMemo, useState } from 'react';
import { Wrench } from 'lucide-react';
import type { MountedUiPanelView } from '@harness/api-contracts';
import { type McpServerStatusView, type SubstratePluginInfo, type ToolItem } from '../api';
import { ToolDetailPane, tierMeta } from '../components/ToolDetailPane';
import { SubagentRolesPane } from '../components/ecosystem/SubagentRolesPane';
import { A2APeersPane } from '../components/ecosystem/A2APeersPane';
import { PluginBundlesPane } from '../components/ecosystem/PluginBundlesPane';
import type { TopSection, ExtensionsSubTab, AgentsSubTab } from '../components/ecosystem/toolTabTypes';
import { ToolTabs } from '../components/ecosystem/ToolTabs';
import { ToolCreator } from '../components/ecosystem/ToolCreator';
import { BuiltinModules } from '../components/ecosystem/BuiltinModules';
import { McpInspector } from '../components/ecosystem/McpInspector';

export function ToolsPage({
  tools,
  plugins,
  mcpServers,
  mountedPanels = [],
  onRefresh,
  onToast,
}: {
  tools: ToolItem[];
  plugins: SubstratePluginInfo[];
  mcpServers: McpServerStatusView[];
  mountedPanels?: MountedUiPanelView[];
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
  const customTools = useMemo(() => tools.filter((t) => t.tier !== 'BUILTIN'), [tools]);

  const filteredTools = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return customTools;
    return customTools.filter(
      (t) => t.name.toLowerCase().includes(q) || t.description.toLowerCase().includes(q),
    );
  }, [customTools, search]);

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

  const selectedTool = customTools.find((t) => t.id === selectedToolId) ?? null;
  return (
    <div className="flex-1 flex flex-col min-h-0 h-full">
      <ToolTabs
        section={section}
        setSection={setSection}
        extTab={extTab}
        setExtTab={setExtTab}
        agentsTab={agentsTab}
        setAgentsTab={setAgentsTab}
        creating={creating}
        setCreating={setCreating}
        setCreatingMcp={setCreatingMcp}
        plugins={plugins}
        customTools={customTools}
        mcpServers={mcpServers}
        onRefresh={onRefresh}
        onToast={onToast}
      />

      {/* Tab 3: Agents & Collaboration */}
      {section === 'agents' ? (
        <div className="flex-1 overflow-y-auto">
          {agentsTab === 'roles' ? (
            <SubagentRolesPane
              onToast={onToast}
            />
          ) : (
            <A2APeersPane
              onToast={onToast}
            />
          )}
        </div>
      ) : section === 'mcp' ? (
        <McpInspector
          mcpServers={mcpServers}
          selectedMcpId={selectedMcpId}
          setSelectedMcpId={setSelectedMcpId}
          creatingMcp={creatingMcp}
          setCreatingMcp={setCreatingMcp}
          search={search}
          setSearch={setSearch}
          onRefresh={onRefresh}
          onToast={onToast}
        />
      ) : extTab === 'bundles' ? (
        /* Tab 1A: Unified Versioned Plugin Bundles */
        <PluginBundlesPane
          mountedPanels={mountedPanels}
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
        <BuiltinModules
          plugins={plugins}
          selectedPluginId={selectedPluginId}
          setSelectedPluginId={setSelectedPluginId}
          search={search}
          setSearch={setSearch}
          onRefresh={onRefresh}
          onToast={onToast}
        />
      )}
      <ToolCreator
        open={creating}
        setCreating={setCreating}
        setExtTab={setExtTab}
        onRefresh={onRefresh}
        onToast={onToast}
      />
    </div>
  );
}
