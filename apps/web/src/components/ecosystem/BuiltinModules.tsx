import { useMemo } from 'react';
import { Blocks, Search } from 'lucide-react';
import { type SubstratePluginInfo } from '../../api';
import { SubstratePluginPane } from '../SubstratePluginPane';

export function BuiltinModules({
  plugins, selectedPluginId, setSelectedPluginId, search, setSearch, onRefresh, onToast,
}: {
  plugins: SubstratePluginInfo[];
  selectedPluginId: string | null;
  setSelectedPluginId: (value: string | null) => void;
  search: string;
  setSearch: (value: string) => void;
  onRefresh: () => Promise<void>;
  onToast: (msg: string, err?: boolean) => void;
}) {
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

  const selectedPlugin = plugins.find((p) => p.id === selectedPluginId) ?? null;
  return (
    <div className="flex-1 flex min-h-0">
      <aside className="w-72 shrink-0 border-r border-zinc-200 dark:border-zinc-800 bg-zinc-50/50 dark:bg-zinc-950/40 flex flex-col min-h-0">
        <div className="p-3.5 border-b border-zinc-200 dark:border-zinc-800 space-y-2.5">
          <div className="flex items-center justify-between">
            <div className="text-xs font-semibold text-zinc-900 dark:text-zinc-100">系统插件</div>
            <span className="text-[10px] px-1.5 py-0.5 rounded-full bg-zinc-100 dark:bg-zinc-800 text-zinc-500">
              可停用 / 可覆写
            </span>
          </div>
          <div className="relative">
            <Search className="w-3.5 h-3.5 text-zinc-400 absolute left-2.5 top-1/2 -translate-y-1/2" />
            <input
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="搜索系统插件或工具名..."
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
            请从左侧选择一个系统插件查看详情、生命周期与自定义覆写选项。
          </div>
        )}
      </div>
    </div>
  );
}
