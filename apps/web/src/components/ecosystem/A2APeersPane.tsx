import { useCallback, useEffect, useState } from 'react';
import { Globe, Network, Plus, RefreshCw, Sparkles, Trash2, X } from 'lucide-react';
import type { A2AAgentCard, A2APeerRecord, A2ATaskSummary } from '@harness/api-contracts';
import { a2aApi, type DataSourceKind } from '../../services/workbenchApi';

export function A2APeersPane({
  contractMock,
  onToggleContractMock,
  onToast,
}: {
  contractMock: boolean;
  onToggleContractMock: () => void;
  onToast: (msg: string, err?: boolean) => void;
}) {
  const [source, setSource] = useState<DataSourceKind>('unavailable');
  const [card, setCard] = useState<A2AAgentCard | null>(null);
  const [peers, setPeers] = useState<A2APeerRecord[]>([]);
  const [tasks, setTasks] = useState<A2ATaskSummary[]>([]);
  const [loading, setLoading] = useState(false);
  const [adding, setAdding] = useState(false);
  const [name, setName] = useState('');
  const [url, setUrl] = useState('');
  const [token, setToken] = useState('');

  const loadOverview = useCallback(async () => {
    setLoading(true);
    try {
      const res = await a2aApi.getOverview();
      setSource(res.source);
      setCard(res.data.card);
      setPeers(res.data.peers);
      setTasks(res.data.tasks);
    } finally {
      setLoading(false);
    }
  }, [contractMock]);

  useEffect(() => {
    void loadOverview();
  }, [loadOverview]);

  async function handleAdd() {
    if (!url.trim()) return;
    try {
      await a2aApi.addPeer({
        name: name.trim() || undefined,
        agentCardUrl: url.trim(),
        token: token.trim() || undefined,
      });
      setAdding(false);
      setName('');
      setUrl('');
      setToken('');
      onToast('已发现并连接外部 A2A 代理节点');
      await loadOverview();
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), true);
    }
  }

  async function handleDelete(id: string) {
    try {
      await a2aApi.deletePeer(id);
      onToast('已移除 A2A 外部代理');
      await loadOverview();
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), true);
    }
  }

  return (
    <div className="max-w-4xl mx-auto px-6 py-7 space-y-5">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <div className="flex items-center gap-2">
            <h2 className="text-lg font-semibold text-zinc-900 dark:text-zinc-100">A2A 开放多智能体协议</h2>
            {source === 'contract_preview' && (
              <span className="text-[11px] px-2 py-0.5 rounded-full bg-amber-500/15 text-amber-700 dark:text-amber-300 font-medium">
                契约预览
              </span>
            )}
          </div>
          <p className="text-xs text-zinc-500 dark:text-zinc-400 mt-1">
            对外通过 `/.well-known/agent-card.json` 暴露 O-Agent 能力，并接入外部标准 A2A 代理进行跨系统任务委派。
          </p>
        </div>

        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => void loadOverview()}
            className="p-2 rounded-xl border border-zinc-200 dark:border-zinc-800 text-zinc-500"
          >
            <RefreshCw className={`w-4 h-4 ${loading ? 'animate-spin' : ''}`} />
          </button>
          {source !== 'unavailable' && source !== 'auth_required' && (
            <button
              type="button"
              onClick={() => setAdding(true)}
              className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-zinc-900 dark:bg-zinc-100 text-white dark:text-zinc-900 text-xs font-medium"
            >
              <Plus className="w-3.5 h-3.5" />
              连接外部代理
            </button>
          )}
        </div>
      </div>

      {adding && (
        <div className="rounded-2xl border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-[#16161a] p-5 space-y-3 text-xs">
          <div className="flex items-center justify-between font-semibold text-sm">
            <span>连接外部 A2A Agent</span>
            <button type="button" onClick={() => setAdding(false)} className="text-zinc-400">
              <X className="w-4 h-4" />
            </button>
          </div>
          <div className="grid sm:grid-cols-2 gap-3">
            <input
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="代理名称（如 Security Reviewer）"
              className="rounded-xl border border-zinc-200 dark:border-zinc-700 bg-transparent px-3 py-2"
            />
            <input
              value={token}
              onChange={(e) => setToken(e.target.value)}
              type="password"
              placeholder="可选 Bearer Token（将加密入库）"
              className="rounded-xl border border-zinc-200 dark:border-zinc-700 bg-transparent px-3 py-2"
            />
          </div>
          <input
            value={url}
            onChange={(e) => setUrl(e.target.value)}
            placeholder="Agent Card 地址（如 https://agent.example.org/.well-known/agent-card.json）"
            className="w-full rounded-xl border border-zinc-200 dark:border-zinc-700 bg-transparent px-3 py-2 font-mono"
          />
          <div className="flex justify-end">
            <button
              type="button"
              disabled={!url.trim()}
              onClick={() => void handleAdd()}
              className="px-4 py-2 rounded-xl bg-indigo-600 hover:bg-indigo-500 text-white font-medium disabled:opacity-40"
            >
              发现并连接
            </button>
          </div>
        </div>
      )}

      {source === 'auth_required' ? (
        <div className="rounded-2xl border border-dashed border-amber-300/80 dark:border-amber-800/70 bg-amber-50/40 dark:bg-amber-950/15 p-10 text-center space-y-3">
          <Network className="w-8 h-8 text-amber-500 mx-auto" />
          <div className="text-sm font-medium text-zinc-800 dark:text-zinc-100">
            A2A 协议需要启用服务端鉴权令牌
          </div>
          <p className="text-xs text-zinc-600 dark:text-zinc-400 max-w-md mx-auto leading-relaxed">
            为防止未授权的跨网络代理调用，A2A 端点要求后端配置 `HARNESS_AUTH_TOKEN`（Electron 桌面端与 Linux 云端部署会自动启用）。本地无鉴权开发模式下可先开启契约预览查看交互。
          </p>
          <button
            type="button"
            onClick={onToggleContractMock}
            className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-zinc-900 dark:bg-zinc-100 text-white dark:text-zinc-900 text-xs font-medium"
          >
            <Sparkles className="w-3.5 h-3.5" />
            开启契约预览
          </button>
        </div>
      ) : source === 'unavailable' ? (
        <div className="rounded-2xl border border-dashed border-zinc-200 dark:border-zinc-800 p-10 text-center space-y-3">
          <Network className="w-8 h-8 text-zinc-300 dark:text-zinc-700 mx-auto" />
          <div className="text-sm font-medium text-zinc-700 dark:text-zinc-200">
            等待 Track 6（A2A 协议桥接）后端合并
          </div>
          <p className="text-xs text-zinc-500 max-w-md mx-auto leading-relaxed">
            当前后端尚未挂载 `/.well-known/agent-card.json` 与 `/api/v2/a2a/*`。可先开启契约预览查看 Agent Card 与委派历史界面。
          </p>
          <button
            type="button"
            onClick={onToggleContractMock}
            className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-zinc-900 dark:bg-zinc-100 text-white dark:text-zinc-900 text-xs font-medium"
          >
            <Sparkles className="w-3.5 h-3.5" />
            开启契约预览
          </button>
        </div>
      ) : (
        <div className="space-y-4">
          {card && (
            <div className="rounded-2xl border border-zinc-200/90 dark:border-zinc-800 bg-white dark:bg-[#16161a] p-4 space-y-2 text-xs">
              <div className="flex items-center justify-between gap-2">
                <span className="inline-flex items-center gap-1.5 font-semibold text-sm">
                  <Globe className="w-4 h-4 text-emerald-500" />
                  <span>本机 A2A Agent Card ({card.name})</span>
                </span>
                <span className="font-mono text-[11px] text-zinc-400">v{card.version}</span>
              </div>
              <p className="text-zinc-600 dark:text-zinc-300">{card.description}</p>
              <div className="flex flex-wrap gap-1.5 pt-1">
                {card.skills.map((sk) => (
                  <span
                    key={sk.id}
                    className="px-2 py-0.5 rounded-full bg-zinc-100 dark:bg-zinc-800 text-[11px] text-zinc-700 dark:text-zinc-300"
                  >
                    {sk.name}
                  </span>
                ))}
              </div>
            </div>
          )}

          <div className="space-y-2.5">
            <h3 className="text-xs font-semibold text-zinc-500 uppercase tracking-wider">
              已连接外部代理 ({peers.length})
            </h3>
            {peers.map((peer) => (
              <div
                key={peer.id}
                className="rounded-2xl border border-zinc-200/90 dark:border-zinc-800 bg-white dark:bg-[#16161a] p-4 flex items-start justify-between gap-3 text-xs"
              >
                <div className="space-y-1 min-w-0">
                  <div className="flex items-center gap-2">
                    <span className="font-semibold text-sm text-zinc-900 dark:text-zinc-100">{peer.name}</span>
                    <span className="text-[10px] px-2 py-0.5 rounded-full bg-emerald-500/12 text-emerald-700 dark:text-emerald-300 font-medium">
                      {peer.status}
                    </span>
                  </div>
                  <div className="font-mono text-[11px] text-zinc-400 truncate">{peer.agentCardUrl}</div>
                  {peer.card?.description && (
                    <p className="text-zinc-600 dark:text-zinc-300 pt-0.5">{peer.card.description}</p>
                  )}
                </div>
                <button
                  type="button"
                  onClick={() => void handleDelete(peer.id)}
                  className="p-1.5 rounded-lg text-zinc-400 hover:text-rose-500"
                >
                  <Trash2 className="w-4 h-4" />
                </button>
              </div>
            ))}
          </div>

          {tasks.length > 0 && (
            <div className="space-y-2">
              <h3 className="text-xs font-semibold text-zinc-500 uppercase tracking-wider">
                最近跨代理任务记录 ({tasks.length})
              </h3>
              {tasks.map((task) => (
                <div
                  key={task.id}
                  className="rounded-xl border border-zinc-200/80 dark:border-zinc-800 bg-white dark:bg-[#16161a] p-3 text-xs space-y-1"
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-medium text-zinc-800 dark:text-zinc-100">{task.prompt}</span>
                    <span className="text-[10px] px-2 py-0.5 rounded-full bg-zinc-100 dark:bg-zinc-800 text-zinc-600 dark:text-zinc-300 shrink-0">
                      {task.direction} / {task.state}
                    </span>
                  </div>
                  {task.outputSummary && (
                    <p className="text-[11px] text-zinc-500 dark:text-zinc-400">{task.outputSummary}</p>
                  )}
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
