import type { DomainState } from '../services/httpClient';

export function LoadStatus({ label, state, retry }: {
  label: string;
  state?: DomainState;
  retry: () => void;
}) {
  if (!state) return <div role="status" className="p-3 text-xs text-zinc-500">正在加载{label}...</div>;
  if (state.source === 'live') return null;

  return (
    <div role="alert" className="flex flex-wrap items-center justify-center gap-2 px-3 py-2 text-xs text-amber-800 bg-amber-50 dark:text-amber-300 dark:bg-amber-950/30">
      <span className="break-words min-w-0">{label}{state.source === 'unavailable' ? '暂不可用' : '加载失败'}，{state.error}</span>
      <button type="button" className="shrink-0 font-medium underline underline-offset-2" onClick={() => retry()}>
        重试
      </button>
    </div>
  );
}
