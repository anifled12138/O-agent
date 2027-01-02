import { LoadStatus } from '../LoadStatus';
import { Cpu, Square } from 'lucide-react';
import { apiFetch, type AsyncTaskView, type ChatSession } from '../../api';
import type { BranchSources } from './types';

export function AsyncTasks({
  session, onOpenArtifactFile, asyncTasks, sources, onToast, onSessionMutated, loadAll,
}: {
  session: ChatSession;
  onOpenArtifactFile: (relPath: string) => void;
  asyncTasks: AsyncTaskView[];
  sources: BranchSources;
  onToast: (msg: string, err?: boolean) => void;
  onSessionMutated: () => Promise<void>;
  loadAll: () => Promise<void>;
}) {
  async function handleKillAsyncTask(taskId: string) {
    try {
      await apiFetch(`/api/v2/sessions/${session.id}/async-tasks/${taskId}/kill`, { method: 'POST' });
      onToast('已终止该后台异步任务');
      await onSessionMutated();
      await loadAll();
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), true);
    }
  }

  return (
    <section className="rounded-xl bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 p-3 space-y-2.5 text-xs">
      <div className="flex items-center justify-between gap-2">
        <span className="inline-flex items-center gap-1.5 font-medium text-zinc-800 dark:text-zinc-100">
          <Cpu className="w-3.5 h-3.5 text-zinc-500" />
          后台异步任务
        </span>
        <span className="text-[10px] text-zinc-400">
          运行中 {asyncTasks.filter((t) => t.status === 'running').length}
        </span>
      </div>

      {sources.tasks?.source !== 'live' ? (
        <LoadStatus label="异步任务" state={sources.tasks} retry={loadAll} />
      ) : asyncTasks.length === 0 ? (
        <div className="text-[11px] text-zinc-400 py-1">
          暂无后台异步任务
        </div>
      ) : (
        <div className="space-y-1.5">
          {asyncTasks.slice(0, 6).map((t) => (
            <div
              key={t.id}
              className="rounded-lg border border-zinc-200/80 dark:border-zinc-800 bg-zinc-50/70 dark:bg-zinc-950/60 p-2 space-y-1"
            >
              <div className="flex items-center justify-between gap-1.5">
                <span className="font-medium text-[11px] text-zinc-800 dark:text-zinc-200 truncate">
                  {t.title}
                </span>
                <div className="flex items-center gap-1 shrink-0">
                  {t.isDaemon && (
                    <span className="text-[9px] px-1 py-0.5 rounded bg-zinc-200/80 dark:bg-zinc-800 text-zinc-500 font-mono">
                      daemon
                    </span>
                  )}
                  <span
                    className={`text-[10px] px-1.5 py-0.5 rounded-full ${
                      t.status === 'running'
                        ? 'bg-zinc-900/10 text-zinc-900 dark:bg-zinc-100/15 dark:text-zinc-100'
                        : t.status === 'completed'
                          ? 'bg-emerald-500/12 text-emerald-700 dark:text-emerald-300'
                          : t.status === 'failed'
                            ? 'bg-rose-500/12 text-rose-700 dark:text-rose-300'
                            : 'bg-zinc-200 dark:bg-zinc-800 text-zinc-500'
                    }`}
                  >
                    {t.status === 'running'
                      ? '运行中'
                      : t.status === 'completed'
                        ? '已完成'
                        : t.status === 'failed'
                          ? '失败'
                          : t.status === 'interrupted'
                            ? '已中断'
                            : '已终止'}
                  </span>
                  {t.status === 'running' && (
                    <button
                      type="button"
                      onClick={() => void handleKillAsyncTask(t.id)}
                      className="p-1 rounded hover:bg-rose-100 dark:hover:bg-rose-950/40 text-zinc-400 hover:text-rose-600"
                      aria-label="终止该后台任务" data-oa-tip=""
                    >
                      <Square className="w-2.5 h-2.5 fill-current" />
                    </button>
                  )}
                </div>
              </div>
              <div className="flex items-center justify-between text-[10px] text-zinc-400 font-mono">
                <span>{t.kind}</span>
                {t.logRelPath && (
                  <button
                    type="button"
                    onClick={() => onOpenArtifactFile(t.logRelPath!)}
                    className="text-zinc-700 dark:text-zinc-300 hover:underline"
                  >
                    查看日志
                  </button>
                )}
              </div>
            </div>
          ))}
        </div>
      )}
    </section>
  );
}
