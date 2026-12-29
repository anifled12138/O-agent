import { LoadStatus } from '../LoadStatus';
import { useState } from 'react';
import { ActiveBranchCard } from '../ActiveBranchCard';
import { GitBranch } from 'lucide-react';
import { apiFetch, type BranchDetailView, type ChatSession } from '../../api';
import type { BranchSources } from './types';

export function BranchList({
  session, branchRef, streaming, branches, loading, sources, onSessionMutated, loadAll, onToast,
}: {
  session: ChatSession;
  branchRef: ((section: HTMLElement | null) => void) | undefined;
  streaming: boolean;
  branches: BranchDetailView[];
  loading: boolean;
  sources: BranchSources;
  onSessionMutated: () => Promise<void>;
  loadAll: () => Promise<void>;
  onToast: (msg: string, err?: boolean) => void;
}) {
  const [newBranchTitle, setNewBranchTitle] = useState('');
  const [branchBusy, setBranchBusy] = useState(false);
  const activeBranch = branches.find((b) => b.status === 'active' && b.id === session.activeBranchId);

  async function handleOpenBranch() {
    if (streaming || branchBusy) return;
    setBranchBusy(true);
    try {
      const res = await apiFetch<{ ok: boolean; branch: BranchDetailView; session: ChatSession }>(
        `/api/v2/sessions/${session.id}/branches`,
        {
          method: 'POST',
          body: JSON.stringify({ title: newBranchTitle.trim() || undefined }),
        },
      );
      if (!res.ok || res.branch?.status !== 'active' || res.session?.activeBranchId !== res.branch.id) {
        throw new Error('无法确认分支已开启，请刷新');
      }
      setNewBranchTitle('');
      await onSessionMutated();
      await loadAll();
      onToast(`已开启隔离探索分支「${res.branch.title}」`);
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), true);
    } finally {
      setBranchBusy(false);
    }
  }

  return (
    <section ref={branchRef} tabIndex={-1} aria-label="探索分支管理" className="scroll-mt-3 focus-visible:outline-indigo-500 rounded-xl bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 p-3 space-y-2.5 text-xs">
      <div className="flex items-center justify-between gap-2">
        <span className="inline-flex items-center gap-1.5 font-medium text-zinc-800 dark:text-zinc-100">
          <GitBranch className="w-3.5 h-3.5 text-indigo-500" />
          探索分支（MVCC 隔离）
        </span>
        {session.activeBranchId ? (
          <span className="text-[10px] px-1.5 py-0.5 rounded-full bg-indigo-500/15 text-indigo-600 dark:text-indigo-300 font-medium">
            分支隔离中
          </span>
        ) : (
          <span className="text-[10px] px-1.5 py-0.5 rounded-full bg-zinc-100 dark:bg-zinc-800 text-zinc-500">
            main 主分支
          </span>
        )}
      </div>

      {sources.branches?.source !== 'live' ? (
        <LoadStatus label="探索分支" state={sources.branches} retry={loadAll} />
      ) : session.activeBranchId && !activeBranch ? (
        <div className="text-xs text-zinc-600 dark:text-zinc-300">
          {loading ? '正在读取分支…' : <>
            分支状态已变化
            <button className="ml-2 underline" onClick={() => void onSessionMutated().then(loadAll)}>刷新分支</button>
          </>}
        </div>
      ) : activeBranch ? (
        <ActiveBranchCard
          key={activeBranch.id}
          session={session}
          branch={activeBranch}
          streaming={streaming}
          onRefresh={async () => { await onSessionMutated(); await loadAll(); }}
          onToast={onToast}
        />
      ) : (
        <div className="space-y-2">
          <p className="text-[11px] text-zinc-500 dark:text-zinc-400 leading-relaxed">
            高风险重构或试错前可开启探索分支，文件改动、新工具与定时任务均受 MVCC 暂存隔离保护。
          </p>
          <div className="flex items-center gap-1.5">
            <input
              value={newBranchTitle}
              onChange={(e) => setNewBranchTitle(e.target.value)}
              onKeyDown={(e) => {
                if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                if (e.key === 'Enter') void handleOpenBranch();
              }}
              placeholder="分支名称（如：尝试重构认证模块）"
              className="flex-1 min-w-0 rounded-lg border border-zinc-200 dark:border-zinc-700 bg-zinc-50 dark:bg-zinc-950 px-2.5 py-1.5 text-[11px] focus:outline-none focus:border-indigo-500"
            />
            <button
              type="button"
              disabled={streaming || branchBusy}
              onClick={() => void handleOpenBranch()}
              className="shrink-0 inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-zinc-900 dark:bg-zinc-100 text-white dark:text-zinc-900 text-[11px] font-medium disabled:opacity-40 transition"
            >
              <GitBranch className="w-3 h-3" />
              开启分支
            </button>
          </div>
        </div>
      )}

      {branches.filter((b) => b.status !== 'active').length > 0 && (
        <div className="pt-2 border-t border-zinc-100 dark:border-zinc-800 space-y-1">
          <div className="text-[10px] font-medium text-zinc-400">历史分支记录</div>
          {branches
            .filter((b) => b.status !== 'active')
            .slice(0, 4)
            .map((b) => (
              <div
                key={b.id}
                className="flex items-center justify-between gap-2 text-[11px] py-1 px-2 rounded-lg bg-zinc-50 dark:bg-zinc-950/60"
              >
                <span className="truncate text-zinc-700 dark:text-zinc-300">{b.title}</span>
                <span
                  className={`shrink-0 text-[10px] px-1.5 py-0.5 rounded-full ${
                    b.status === 'committed'
                      ? 'bg-emerald-500/10 text-emerald-700 dark:text-emerald-300'
                      : 'bg-zinc-200/70 dark:bg-zinc-800 text-zinc-500'
                  }`}
                >
                  {b.status === 'committed' ? '已合并' : '已回滚'}
                </span>
              </div>
            ))}
        </div>
      )}
    </section>
  );
}
