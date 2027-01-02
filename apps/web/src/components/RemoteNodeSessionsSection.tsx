import { LoadStatus } from './LoadStatus';
import { getDomain, type DomainState } from '../services/httpClient';
import { useCallback, useEffect, useState } from 'react';
import { Laptop, RefreshCw, ChevronDown, ChevronRight, CloudDownload, Radio, Loader2 } from 'lucide-react';
import { apiFetch, type ChatSession, type RuntimeNodeInfo } from '../api';

export function RemoteNodeSessionsSection({
  remoteNode,
  onImported,
  onToast,
}: {
  remoteNode: RuntimeNodeInfo;
  onImported: (sessionId: string) => void;
  onToast: (msg: string, err?: boolean) => void;
}) {
  const [open, setOpen] = useState(true);
  const [loading, setLoading] = useState(false);
  const [pullingKey, setPullingKey] = useState<string | null>(null);
  const [loadState, setLoadState] = useState<DomainState>();
  const [remoteSessions, setRemoteSessions] = useState<ChatSession[]>([]);

  const loadSessions = useCallback(async () => {
    setLoading(true);
    try {
      const res = await getDomain<{ sessions: ChatSession[] }>(
        `/api/v2/nodes/${encodeURIComponent(remoteNode.nodeId)}/sessions`,
      );
      setLoadState(res);
      setRemoteSessions(res.data?.sessions.filter((s) => (s.messageCount ?? 1) > 0 || s.planSteps.length > 0) ?? []);
    } finally {
      setLoading(false);
    }
  }, [remoteNode.nodeId]);

  useEffect(() => {
    if (remoteNode.status !== 'offline') {
      void loadSessions();
    }
  }, [remoteNode.nodeId, remoteNode.status, loadSessions]);

  async function pull(remoteSessionId: string, mode: 'remote_control' | 'cloud_copy') {
    const key = `${remoteSessionId}:${mode}`;
    setPullingKey(key);
    try {
      const res = await apiFetch<{
        session: ChatSession;
        fileCount: number;
        messageCount: number;
        importedToolCount: number;
      }>(`/api/v2/nodes/${encodeURIComponent(remoteNode.nodeId)}/pull-session`, {
        method: 'POST',
        body: JSON.stringify({ remoteSessionId, mode }),
      });
      onImported(res.session.id);
      onToast(
        mode === 'remote_control'
          ? `已接管桌面会话（${res.messageCount} 条消息），后续操作将直接远程执行在「${remoteNode.name}」`
          : `已将会话与 ${res.fileCount} 个文件复制到云端独立运行`,
      );
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), true);
    } finally {
      setPullingKey(null);
    }
  }

  return (
    <div className="mt-3 pt-3 border-t border-zinc-200/80 dark:border-zinc-800/80 space-y-1">
      <div className="px-2 flex items-center justify-between text-[11px] font-medium text-zinc-500">
        <button
          type="button"
          onClick={() => setOpen((v) => !v)}
          className="inline-flex items-center gap-1.5 min-w-0 hover:text-zinc-800 dark:hover:text-zinc-200 transition"
        >
          {open ? <ChevronDown className="w-3 h-3 shrink-0" /> : <ChevronRight className="w-3 h-3 shrink-0" />}
          <Laptop className="w-3 h-3 text-zinc-500 shrink-0" />
          <span className="truncate">{remoteNode.name}</span>
        </button>
        <button
          type="button"
          onClick={() => void loadSessions()}
          className="p-1 rounded hover:bg-zinc-200/60 dark:hover:bg-zinc-800"
          aria-label="刷新桌面端已有会话" data-oa-tip=""
        >
          <RefreshCw className={`w-3 h-3 ${loading ? 'animate-spin' : ''}`} />
        </button>
      </div>

      {open && (
        <div className="space-y-1">
          {loadState?.source !== 'live' ? (
            <LoadStatus label="远程会话" state={loadState} retry={loadSessions} />
          ) : remoteSessions.length === 0 ? (
            <div className="px-3 py-2 text-[11px] text-zinc-400">
              {loading ? '读取桌面端会话…' : '桌面端暂无可接管的历史会话'}
            </div>
          ) : (
            remoteSessions.slice(0, 12).map((rs) => (
              <div
                key={rs.id}
                className="group rounded-xl px-2.5 py-2 text-xs text-zinc-600 dark:text-zinc-400 hover:bg-zinc-200/40 dark:hover:bg-zinc-800/40 space-y-1.5 transition"
              >
                <div className="truncate font-medium text-zinc-700 dark:text-zinc-300" title={rs.title}>
                  {rs.title}
                </div>
                <div className="flex items-center gap-1.5 text-[10px]">
                  <button
                    type="button"
                    disabled={pullingKey !== null}
                    onClick={() => void pull(rs.id, 'remote_control')}
                    className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-zinc-100 dark:bg-zinc-800 text-zinc-700 dark:text-zinc-200 hover:bg-zinc-200/80 dark:hover:bg-zinc-700 disabled:opacity-40 transition"
                    title="拉取记录并继续远程操作原工作区"
                  >
                    {pullingKey === `${rs.id}:remote_control` ? (
                      <Loader2 className="w-2.5 h-2.5 animate-spin" />
                    ) : (
                      <Radio className="w-2.5 h-2.5" />
                    )}
                    远程续聊
                  </button>
                  <button
                    type="button"
                    disabled={pullingKey !== null}
                    onClick={() => void pull(rs.id, 'cloud_copy')}
                    className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-zinc-100 dark:bg-zinc-800 text-zinc-700 dark:text-zinc-200 hover:bg-zinc-200/80 dark:hover:bg-zinc-700 disabled:opacity-40 transition"
                    title="复制会话与文件到云端运行"
                  >
                    {pullingKey === `${rs.id}:cloud_copy` ? (
                      <Loader2 className="w-2.5 h-2.5 animate-spin" />
                    ) : (
                      <CloudDownload className="w-2.5 h-2.5" />
                    )}
                    拷到云端
                  </button>
                </div>
              </div>
            ))
          )}
        </div>
      )}
    </div>
  );
}
