import { useState } from 'react';
import { Plug, RefreshCw, Trash2, Wrench, AlertCircle, CheckCircle2, Plus, X } from 'lucide-react';
import { apiFetch, type McpServerStatusView } from '../api';

export function McpServerPane({
  server,
  isCreating,
  onCancelCreate,
  onSaved,
  onDeleted,
  onRefresh,
  onToast,
}: {
  server: McpServerStatusView | null;
  isCreating: boolean;
  onCancelCreate: () => void;
  onSaved: (id: string) => Promise<void>;
  onDeleted: () => Promise<void>;
  onRefresh: () => Promise<void>;
  onToast: (msg: string, err?: boolean) => void;
}) {
  const [name, setName] = useState('');
  const [transport, setTransport] = useState<'stdio' | 'http'>('stdio');
  const [command, setCommand] = useState('npx');
  const [argsText, setArgsText] = useState('-y @modelcontextprotocol/server-memory');
  const [url, setUrl] = useState('');
  const [headerKey, setHeaderKey] = useState('');
  const [headerVal, setHeaderVal] = useState('');
  const [busy, setBusy] = useState(false);

  async function handleCreate() {
    if (!name.trim()) return;
    setBusy(true);
    try {
      const args = argsText
        .trim()
        .split(/\s+/)
        .filter(Boolean);
      const headers =
        headerKey.trim() && headerVal.trim() ? { [headerKey.trim()]: headerVal.trim() } : undefined;
      const res = await apiFetch<{ server: McpServerStatusView }>('/api/v2/mcp/servers', {
        method: 'POST',
        body: JSON.stringify({
          name: name.trim(),
          transport,
          command: transport === 'stdio' ? command.trim() : undefined,
          args: transport === 'stdio' ? args : undefined,
          url: transport === 'http' ? url.trim() : undefined,
          headers: transport === 'http' ? headers : undefined,
          enabled: true,
        }),
      });
      setName('');
      setHeaderKey('');
      setHeaderVal('');
      await onSaved(res.server.id);
      onToast(`MCP 服务「${res.server.name}」已挂载（发现 ${res.server.tools.length} 个工具）`);
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), true);
    } finally {
      setBusy(false);
    }
  }

  async function handleToggle() {
    if (!server) return;
    setBusy(true);
    try {
      await apiFetch(`/api/v2/mcp/servers/${server.id}/toggle`, {
        method: 'POST',
        body: JSON.stringify({ enabled: !server.enabled }),
      });
      await onRefresh();
      onToast(!server.enabled ? `已启用 MCP 服务「${server.name}」` : `已停用 MCP 服务「${server.name}」`);
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), true);
    } finally {
      setBusy(false);
    }
  }

  async function handleSyncTools() {
    if (!server) return;
    setBusy(true);
    try {
      const res = await apiFetch<{ server: McpServerStatusView }>(`/api/v2/mcp/servers/${server.id}/refresh`, {
        method: 'POST',
      });
      await onRefresh();
      onToast(`已重新同步工具列表（共 ${res.server.tools.length} 个工具）`);
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), true);
    } finally {
      setBusy(false);
    }
  }

  async function handleDelete() {
    if (!server) return;
    setBusy(true);
    try {
      await apiFetch(`/api/v2/mcp/servers/${server.id}`, { method: 'DELETE' });
      await onDeleted();
      onToast(`已卸载 MCP 服务「${server.name}」`);
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), true);
    } finally {
      setBusy(false);
    }
  }

  if (isCreating) {
    return (
      <div className="flex-1 overflow-y-auto p-6">
        <div className="max-w-xl space-y-5">
          <div className="flex items-center justify-between">
            <div>
              <h2 className="text-base font-semibold text-zinc-900 dark:text-zinc-100">接入外部 MCP 服务</h2>
              <p className="text-xs text-zinc-500 dark:text-zinc-400 mt-0.5">
                以标准内核插件形式挂载外部 MCP Server（支持 stdio 与 Streamable HTTP），停用或删除时自动清理进程与工具。
              </p>
            </div>
            <button data-oa-tip="" aria-label="取消添加 MCP 服务" type="button" onClick={onCancelCreate} className="p-1.5 text-zinc-400 hover:text-zinc-700">
              <X className="w-4 h-4" />
            </button>
          </div>

          <div className="space-y-3 text-xs">
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label className="block text-zinc-500 mb-1">服务名称</label>
                <input
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  placeholder="如 github / notion / memory"
                  className="w-full rounded-xl border border-zinc-200 dark:border-zinc-800 bg-zinc-50 dark:bg-zinc-900 px-3 py-2"
                />
              </div>
              <div>
                <label className="block text-zinc-500 mb-1">传输协议</label>
                <select
                  value={transport}
                  onChange={(e) => setTransport(e.target.value as 'stdio' | 'http')}
                  className="w-full rounded-xl border border-zinc-200 dark:border-zinc-800 bg-zinc-50 dark:bg-zinc-900 px-3 py-2"
                >
                  <option value="stdio">本地命令进程 (stdio)</option>
                  <option value="http">远程 HTTP MCP (Streamable HTTP / JSON-RPC)</option>
                </select>
              </div>
            </div>

            {transport === 'stdio' ? (
              <>
                <div>
                  <label className="block text-zinc-500 mb-1">启动命令 (Command)</label>
                  <input
                    value={command}
                    onChange={(e) => setCommand(e.target.value)}
                    placeholder="npx / node / uvx"
                    className="w-full rounded-xl border border-zinc-200 dark:border-zinc-800 bg-zinc-50 dark:bg-zinc-900 px-3 py-2 font-mono"
                  />
                </div>
                <div>
                  <label className="block text-zinc-500 mb-1">启动参数（空格分隔）</label>
                  <input
                    value={argsText}
                    onChange={(e) => setArgsText(e.target.value)}
                    placeholder="-y @modelcontextprotocol/server-memory"
                    className="w-full rounded-xl border border-zinc-200 dark:border-zinc-800 bg-zinc-50 dark:bg-zinc-900 px-3 py-2 font-mono"
                  />
                </div>
              </>
            ) : (
              <>
                <div>
                  <label className="block text-zinc-500 mb-1">MCP HTTP 端点 URL</label>
                  <input
                    value={url}
                    onChange={(e) => setUrl(e.target.value)}
                    placeholder="https://example.com/mcp"
                    className="w-full rounded-xl border border-zinc-200 dark:border-zinc-800 bg-zinc-50 dark:bg-zinc-900 px-3 py-2 font-mono"
                  />
                </div>
                <div className="grid grid-cols-2 gap-2">
                  <div>
                    <label className="block text-zinc-500 mb-1">认证 Header 名（可选）</label>
                    <input
                      value={headerKey}
                      onChange={(e) => setHeaderKey(e.target.value)}
                      placeholder="Authorization"
                      className="w-full rounded-xl border border-zinc-200 dark:border-zinc-800 bg-zinc-50 dark:bg-zinc-900 px-3 py-2 font-mono"
                    />
                  </div>
                  <div>
                    <label className="block text-zinc-500 mb-1">Header 值（加密保存）</label>
                    <input
                      type="password"
                      value={headerVal}
                      onChange={(e) => setHeaderVal(e.target.value)}
                      placeholder="Bearer ..."
                      className="w-full rounded-xl border border-zinc-200 dark:border-zinc-800 bg-zinc-50 dark:bg-zinc-900 px-3 py-2 font-mono"
                    />
                  </div>
                </div>
              </>
            )}

            <div className="flex justify-end gap-2 pt-2">
              <button
                type="button"
                onClick={onCancelCreate}
                className="px-4 py-2 rounded-xl border border-zinc-200 dark:border-zinc-800 text-zinc-600 dark:text-zinc-300"
              >
                取消
              </button>
              <button
                type="button"
                disabled={busy || !name.trim()}
                onClick={() => void handleCreate()}
                className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl bg-zinc-900 hover:bg-zinc-800 dark:bg-zinc-100 dark:hover:bg-zinc-200 text-white dark:text-zinc-900 font-medium disabled:opacity-40"
              >
                <Plus className="w-3.5 h-3.5" />
                {busy ? '连接并发现工具中...' : '连接并挂载'}
              </button>
            </div>
          </div>
        </div>
      </div>
    );
  }

  if (!server) return null;

  return (
    <div className="flex-1 overflow-y-auto p-6">
      <div className="max-w-2xl space-y-5">
        <div className="flex items-start justify-between gap-4 pb-4 border-b border-zinc-200 dark:border-zinc-800">
          <div className="flex items-start gap-3">
            <div className="p-2.5 rounded-2xl bg-zinc-100 dark:bg-zinc-800 text-zinc-700 dark:text-zinc-200">
              <Plug className="w-5 h-5" />
            </div>
            <div className="space-y-1">
              <div className="flex items-center gap-2 flex-wrap">
                <h2 className="text-base font-semibold text-zinc-900 dark:text-zinc-100">{server.name}</h2>
                <span className="font-mono text-[11px] px-2 py-0.5 rounded-full bg-zinc-100 dark:bg-zinc-800 text-zinc-500">
                  MCP / {server.transport}
                </span>
                {server.status === 'connected' ? (
                  <span className="inline-flex items-center gap-1 text-[11px] text-emerald-600 dark:text-emerald-400">
                    <CheckCircle2 className="w-3.5 h-3.5" /> 已连接
                  </span>
                ) : server.status === 'error' ? (
                  <span className="inline-flex items-center gap-1 text-[11px] text-rose-600 dark:text-rose-400">
                    <AlertCircle className="w-3.5 h-3.5" /> 连接异常
                  </span>
                ) : (
                  <span className="text-[11px] text-zinc-400">未启用</span>
                )}
              </div>
              <div className="text-xs font-mono text-zinc-500">
                {server.transport === 'stdio'
                  ? `${server.command ?? ''} ${(server.args ?? []).join(' ')}`
                  : server.url}
              </div>
            </div>
          </div>

          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              disabled={busy}
              onClick={() => void handleToggle()}
              className={`px-3 py-1.5 rounded-xl text-xs font-medium border transition ${
                server.enabled
                  ? 'border-emerald-200 dark:border-emerald-500/30 bg-emerald-50 dark:bg-emerald-950/30 text-emerald-700 dark:text-emerald-300'
                  : 'border-zinc-200 dark:border-zinc-700 text-zinc-500'
              }`}
            >
              {server.enabled ? '已启用' : '已停用'}
            </button>
            <button
              type="button"
              disabled={busy || !server.enabled}
              onClick={() => void handleSyncTools()}
              className="p-1.5 rounded-xl border border-zinc-200 dark:border-zinc-800 text-zinc-500 hover:text-zinc-900 dark:hover:text-zinc-100 disabled:opacity-40"
              aria-label="重新拉取 MCP 工具" data-oa-tip=""
            >
              <RefreshCw className={`w-4 h-4 ${busy ? 'animate-spin' : ''}`} />
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={() => void handleDelete()}
              className="p-1.5 rounded-xl text-zinc-400 hover:text-rose-500 hover:bg-rose-50 dark:hover:bg-rose-950/30"
              aria-label="卸载该 MCP 服务" data-oa-tip=""
            >
              <Trash2 className="w-4 h-4" />
            </button>
          </div>
        </div>

        {server.error && (
          <div className="rounded-xl border border-rose-200 dark:border-rose-800/60 bg-rose-50/70 dark:bg-rose-950/30 p-3 text-xs text-rose-700 dark:text-rose-300">
            {server.error}
          </div>
        )}

        <div className="space-y-2.5">
          <div className="text-xs font-medium text-zinc-500">已挂载到微内核的 MCP 工具 ({server.tools.length})</div>
          {server.tools.length === 0 ? (
            <div className="text-xs text-zinc-400 py-6 text-center rounded-xl border border-dashed border-zinc-200 dark:border-zinc-800">
              当前未发现工具，请确认 MCP 服务已启用且连接正常。
            </div>
          ) : (
            <div className="space-y-2">
              {server.tools.map((t) => (
                <div
                  key={t.registeredName}
                  className="rounded-xl border border-zinc-200 dark:border-zinc-800 bg-zinc-50/70 dark:bg-zinc-900/50 p-3 space-y-1"
                >
                  <div className="flex items-center gap-2 font-mono text-xs font-medium text-zinc-900 dark:text-zinc-100">
                    <Wrench className="w-3.5 h-3.5 text-zinc-500" />
                    {t.registeredName}
                  </div>
                  <p className="text-xs text-zinc-500 dark:text-zinc-400 leading-relaxed">{t.description}</p>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
