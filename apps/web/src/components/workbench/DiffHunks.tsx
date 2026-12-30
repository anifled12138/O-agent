import { memo, useMemo, useState } from 'react';
import type { GitFileDiff } from '@harness/api-contracts';
import { DIFF_PAGE, diffWindow } from './renderWindow';

export const DiffHunks = memo(function DiffHunks({ diff }: { diff: GitFileDiff }) {
  const [limit, setLimit] = useState(DIFF_PAGE);
  const { visible, hidden, total } = useMemo(() => diffWindow(diff.hunks, limit), [diff.hunks, limit]);

  return (
    <>
      {total > DIFF_PAGE && (
        <div className="sticky top-0 flex justify-between bg-white dark:bg-zinc-900 px-2 py-1 text-xs">
          <span>已显示 {total - hidden} / {total} 行</span>
          <button type="button" className="text-zinc-700 dark:text-zinc-200 hover:underline font-medium"
            onClick={() => setLimit(hidden ? Infinity : DIFF_PAGE)}>
            {hidden ? '展开全部' : '收起'}
          </button>
        </div>
      )}
      {visible.map((hunk) => (
        <div
          key={hunk.id}
          className="rounded-xl border border-zinc-200/80 dark:border-zinc-800 overflow-hidden bg-white dark:bg-[#141418]"
        >
          <div className="px-2.5 py-1 bg-zinc-100/80 dark:bg-zinc-900 font-mono text-[10px] text-zinc-500 border-b border-zinc-200/70 dark:border-zinc-800">
            {hunk.header}
          </div>
          <div className="font-mono text-[11px] leading-5 overflow-x-auto">
            {hunk.lines.map((line, i) => (
              <div
                key={i}
                className={`flex px-1.5 whitespace-pre ${
                  line.kind === 'add'
                    ? 'bg-emerald-500/12 text-emerald-800 dark:text-emerald-300'
                    : line.kind === 'delete'
                      ? 'bg-rose-500/12 text-rose-800 dark:text-rose-300'
                      : 'text-zinc-600 dark:text-zinc-400'
                }`}
              >
                <span className="w-8 shrink-0 text-right pr-1.5 select-none text-[10px] text-zinc-400/75 tabular-nums">
                  {line.oldLine ?? ''}
                </span>
                <span className="w-8 shrink-0 text-right pr-2 select-none text-[10px] text-zinc-400/75 tabular-nums border-r border-zinc-200/50 dark:border-zinc-800/70 mr-1.5">
                  {line.newLine ?? ''}
                </span>
                <span className="w-3.5 shrink-0 select-none opacity-70 font-semibold">
                  {line.kind === 'add' ? '+' : line.kind === 'delete' ? '-' : ' '}
                </span>
                <span className="flex-1">{line.content}</span>
              </div>
            ))}
          </div>
        </div>
      ))}
      {hidden > 0 && (
        <button type="button" className="block mx-auto px-3 py-2 text-xs text-zinc-600 dark:text-zinc-300 hover:underline"
          onClick={() => setLimit(current => current + DIFF_PAGE)}>
          展开更多 ({Math.min(hidden, DIFF_PAGE)})
        </button>
      )}
      {diff.truncated && (
        <div className="text-center text-[11px] text-zinc-400 py-1">服务端已截断差异，仅展示返回的区块</div>
      )}
    </>
  );
});
