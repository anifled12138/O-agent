import { RotateCcw } from 'lucide-react';
import type { GitStatusSummary } from '@harness/api-contracts';

const STATUS_BADGE: Record<string, { label: string; cls: string }> = {
  added: { label: 'A', cls: 'text-emerald-600 dark:text-emerald-400 bg-emerald-500/10' },
  modified: { label: 'M', cls: 'text-amber-600 dark:text-amber-400 bg-amber-500/10' },
  deleted: { label: 'D', cls: 'text-rose-600 dark:text-rose-400 bg-rose-500/10' },
  renamed: { label: 'R', cls: 'text-zinc-600 dark:text-zinc-300 bg-zinc-500/10' },
  untracked: { label: 'U', cls: 'text-zinc-500 bg-zinc-500/10' },
  conflicted: { label: '!', cls: 'text-rose-700 bg-rose-500/20' },
};

export function ChangedFiles({
  status, selectedDiffPath, setSelectedDiffPath, setSubMode, handleRevert, revertingPath,
  confirmRevertPath, setConfirmRevertPath,
}: {
  status: GitStatusSummary | null;
  selectedDiffPath: string | null;
  setSelectedDiffPath: (path: string) => void;
  setSubMode: (mode: 'files') => void;
  handleRevert: (path: string) => Promise<void>;
  revertingPath: string | null;
  confirmRevertPath: string | null;
  setConfirmRevertPath: (path: string | null) => void;
}) {
  return (
    <div className="max-h-40 overflow-y-auto border-b border-zinc-200/70 dark:border-zinc-800/80 p-1.5 space-y-0.5 shrink-0">
      {status && !status.isGitRepo ? (
        <div className="py-5 px-3 text-center text-xs text-zinc-400 space-y-1.5">
          <div>当前工作区不是 Git 仓库根目录</div>
          <button
            type="button"
            onClick={() => setSubMode('files')}
            className="text-[11px] text-zinc-700 dark:text-zinc-200 underline underline-offset-2"
          >
            查看工作区文件
          </button>
        </div>
      ) : status?.files.length === 0 ? (
        <div className="py-5 text-center text-xs text-zinc-400">工作区干净，暂无未提交变更</div>
      ) : (
        status?.files.map((f) => {
          const badge = STATUS_BADGE[f.status] ?? STATUS_BADGE.modified;
          const active = selectedDiffPath === f.relPath;
          return (
            <div
              key={f.relPath}
              onClick={() => setSelectedDiffPath(f.relPath)}
              className={`group flex items-center justify-between gap-2 px-2 py-1.5 rounded-lg text-xs cursor-pointer transition ${
                active
                  ? 'bg-zinc-200/75 dark:bg-zinc-800 text-zinc-950 dark:text-white'
                  : 'text-zinc-600 dark:text-zinc-300 hover:bg-zinc-100 dark:hover:bg-zinc-800/50'
              }`}
            >
              <span className="inline-flex items-center gap-1.5 min-w-0 truncate">
                <span className={`text-[10px] font-mono font-semibold px-1 rounded ${badge.cls}`}>
                  {badge.label}
                </span>
                <span className="font-mono text-[11px] truncate">{f.relPath}</span>
              </span>
              <span className="inline-flex items-center gap-1.5 shrink-0">
                <span className="text-[10px] font-mono tabular-nums text-emerald-600 dark:text-emerald-400">
                  +{f.additions}
                </span>
                <span className="text-[10px] font-mono tabular-nums text-rose-600 dark:text-rose-400">
                  -{f.deletions}
                </span>
                {confirmRevertPath === f.relPath ? (
                  <span
                    className="inline-flex items-center gap-1"
                    onClick={(e) => e.stopPropagation()}
                  >
                    <button
                      type="button"
                      disabled={revertingPath === f.relPath}
                      onClick={() => void handleRevert(f.relPath)}
                      className="px-1.5 py-0.5 rounded bg-rose-600 hover:bg-rose-500 text-white text-[10px] font-medium disabled:opacity-40"
                    >
                      确认撤销
                    </button>
                    <button
                      type="button"
                      onClick={() => setConfirmRevertPath(null)}
                      className="px-1 py-0.5 rounded text-zinc-500 hover:bg-zinc-200 dark:hover:bg-zinc-700 text-[10px]"
                    >
                      取消
                    </button>
                  </span>
                ) : (
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      setConfirmRevertPath(f.relPath);
                    }}
                    className="opacity-0 group-hover:opacity-100 focus:opacity-100 p-0.5 rounded text-zinc-400 hover:text-rose-500 transition"
                    title="撤销该文件修改"
                  >
                    <RotateCcw className="w-3 h-3" />
                  </button>
                )}
              </span>
            </div>
          );
        })
      )}
    </div>
  );
}
