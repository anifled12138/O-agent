import type { StructuredDiff } from '../api';

export function DiffViewer({ diff }: { diff: StructuredDiff }) {
  return (
    <div className="rounded-xl border border-zinc-200 dark:border-zinc-800 overflow-hidden bg-white dark:bg-zinc-950">
      <div className="px-3 py-1.5 border-b border-zinc-200 dark:border-zinc-800 bg-zinc-50 dark:bg-zinc-900/70 flex items-center justify-between text-[11px] font-mono">
        <span className="text-zinc-700 dark:text-zinc-300 truncate">{diff.path}</span>
        <span className="flex items-center gap-2 shrink-0">
          <span className="text-emerald-600 dark:text-emerald-400">+{diff.added}</span>
          <span className="text-rose-600 dark:text-rose-400">-{diff.removed}</span>
        </span>
      </div>
      <div className="overflow-x-auto max-h-64 font-mono text-[11px] leading-5">
        {diff.lines.map((line, idx) => (
          <div
            key={idx}
            className={`flex px-2 whitespace-pre ${
              line.type === 'add'
                ? 'bg-emerald-50/90 dark:bg-emerald-950/40 text-emerald-900 dark:text-emerald-200'
                : line.type === 'remove'
                  ? 'bg-rose-50/90 dark:bg-rose-950/40 text-rose-900 dark:text-rose-200'
                  : 'text-zinc-600 dark:text-zinc-400'
            }`}
          >
            <span className="w-8 shrink-0 text-right pr-2 select-none text-zinc-400/70">
              {line.oldLine ?? ''}
            </span>
            <span className="w-8 shrink-0 text-right pr-2 select-none text-zinc-400/70">
              {line.newLine ?? ''}
            </span>
            <span className="w-4 shrink-0 select-none font-bold">
              {line.type === 'add' ? '+' : line.type === 'remove' ? '-' : ' '}
            </span>
            <span className="flex-1">{line.text}</span>
          </div>
        ))}
        {diff.truncated && (
          <div className="px-3 py-1 text-[10px] text-zinc-400 bg-zinc-50 dark:bg-zinc-900/60">
            差异较长，仅展示前 {diff.lines.length} 行
          </div>
        )}
      </div>
    </div>
  );
}
