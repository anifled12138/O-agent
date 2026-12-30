import { useEffect, useRef } from 'react';
import { RotateCcw } from 'lucide-react';
import type { MemoryVersionSnapshot } from '../../services/workbenchApi';

export function MemoryHistoryDrawer({ title, historyRows, busy, onClose, onRestore }: {
  title: string;
  historyRows: MemoryVersionSnapshot[];
  busy: boolean;
  onClose: () => void;
  onRestore: (version: number) => Promise<void>;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const el = dialog.current;
    el?.showModal();
    return () => el?.close();
  }, []);

  return (
    <dialog
      ref={dialog}
      aria-label={title + ' 历史版本'}
      onCancel={event => {
        event.preventDefault();
        if (!busy) onClose();
      }}
      className="ml-auto mr-0 h-dvh max-h-none w-full max-w-lg overflow-y-auto bg-white p-5 text-xs dark:bg-zinc-950 dark:text-zinc-100 backdrop:bg-black/30"
    >
      <div className="flex items-center justify-between gap-3 mb-4">
        <h2 className="font-semibold text-base break-all">{title} / 历史版本</h2>
        <button type="button" disabled={busy} onClick={onClose} className="shrink-0 p-2">关闭</button>
      </div>
      <div className="border-t border-zinc-100 dark:border-zinc-800 pt-2 space-y-1.5">
        {historyRows.length === 0 ? (
          <div className="text-zinc-400">暂无历史版本快照</div>
        ) : (
          historyRows.map((row) => (
            <div
              key={row.version}
              className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-zinc-50 dark:bg-zinc-900/60 px-2.5 py-1.5"
            >
              <div className="min-w-0">
                <span className="font-mono text-zinc-500 mr-2">v{row.version}</span>
                <span className="font-medium text-zinc-800 dark:text-zinc-200">{row.title}</span>
                <span className="text-zinc-400 ml-2">{new Date(row.updatedAt).toLocaleString()}</span>
                <p className="mt-2 whitespace-pre-wrap break-words">{row.content}</p>
              </div>
              <button
                type="button"
                disabled={busy}
                onClick={() => void onRestore(row.version)}
                className="inline-flex items-center gap-1 text-zinc-700 dark:text-zinc-200 hover:underline font-medium"
              >
                <RotateCcw className="w-3 h-3" />
                恢复此版
              </button>
            </div>
          ))
        )}
      </div>
    </dialog>
  );
}
