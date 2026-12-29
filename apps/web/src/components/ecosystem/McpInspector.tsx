import { useMemo } from 'react';
import { Plug, Plus, Search } from 'lucide-react';
import { type McpServerStatusView } from '../../api';
import { McpServerPane } from '../McpServerPane';

export function McpInspector({
  mcpServers, selectedMcpId, setSelectedMcpId, creatingMcp, setCreatingMcp, search, setSearch,
  onRefresh, onToast,
}: {
  mcpServers: McpServerStatusView[];
  selectedMcpId: string | null;
  setSelectedMcpId: (value: string | null) => void;
  creatingMcp: boolean;
  setCreatingMcp: (value: boolean) => void;
  search: string;
  setSearch: (value: string) => void;
  onRefresh: () => Promise<void>;
  onToast: (msg: string, err?: boolean) => void;
}) {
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

  const selectedMcp = mcpServers.find((m) => m.id === selectedMcpId) ?? null;

  return (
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
  );
}
