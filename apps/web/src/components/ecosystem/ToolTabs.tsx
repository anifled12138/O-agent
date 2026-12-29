import { useState } from 'react';
import { ArrowUpCircle, Bot, Network, Package, Plug, Plus } from 'lucide-react';
import { type McpServerStatusView, type SubstratePluginInfo, type ToolItem } from '../../api';
import { pluginLifecycleApi } from '../../services/platformApi';
import type { TopSection, ExtensionsSubTab, AgentsSubTab } from './toolTabTypes';

export function ToolTabs({
  section, setSection, extTab, setExtTab, agentsTab, setAgentsTab, creating, setCreating,
  setCreatingMcp, plugins, customTools, mcpServers, onRefresh, onToast,
}: {
  section: TopSection;
  setSection: (value: TopSection) => void;
  extTab: ExtensionsSubTab;
  setExtTab: (value: ExtensionsSubTab) => void;
  agentsTab: AgentsSubTab;
  setAgentsTab: (value: AgentsSubTab) => void;
  creating: boolean;
  setCreating: (value: boolean) => void;
  setCreatingMcp: (value: boolean) => void;
  plugins: SubstratePluginInfo[];
  customTools: ToolItem[];
  mcpServers: McpServerStatusView[];
  onRefresh: () => Promise<void>;
  onToast: (msg: string, err?: boolean) => void;
}) {
  const [migratingLegacy, setMigratingLegacy] = useState(false);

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
  );
}
