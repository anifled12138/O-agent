import { useCallback, useEffect, useState } from 'react';
import { AlertCircle, Check, Copy, X } from 'lucide-react';
import { copyTextToClipboard } from '../utils/clipboard';

export interface ErrorBannerState {
  id: number;
  message: string;
  timestamp: number;
}

export function ErrorBanner({
  error,
  onDismiss,
}: {
  error: ErrorBannerState | null;
  onDismiss: () => void;
}) {
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    setCopied(false);
  }, [error?.id]);

  const handleCopy = useCallback(async () => {
    if (!error) return;
    const ok = await copyTextToClipboard(error.message);
    if (!ok) return;
    setCopied(true);
    setTimeout(() => setCopied(false), 1800);
  }, [error]);

  useEffect(() => {
    if (!error) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.shiftKey && e.key.toLowerCase() === 'c') {
        const selection = window.getSelection?.()?.toString().trim();
        if (selection) return;
        e.preventDefault();
        void handleCopy();
      } else if (e.key === 'Escape') {
        e.preventDefault();
        onDismiss();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [error, handleCopy, onDismiss]);

  if (!error) return null;

  const isMac =
    typeof navigator !== 'undefined' && /mac/i.test(navigator.platform || navigator.userAgent);
  const shortcutLabel = isMac ? '⌘⇧C' : 'Ctrl+Shift+C';

  return (
    <div
      role="alert"
      aria-live="assertive"
      data-testid="unified-error-banner"
      className="fixed top-14 left-1/2 -translate-x-1/2 z-50 w-[min(92vw,44rem)] rounded-2xl border border-rose-300/90 dark:border-rose-800/80 bg-white/95 dark:bg-[#18181d]/95 backdrop-blur-md shadow-2xl overflow-hidden"
    >
      <div className="flex items-center justify-between gap-2 px-3.5 py-2 border-b border-rose-200/70 dark:border-rose-900/50 bg-rose-50/80 dark:bg-rose-950/35">
        <div className="flex items-center gap-2 min-w-0">
          <AlertCircle className="w-4 h-4 text-rose-600 dark:text-rose-400 shrink-0" />
          <span className="text-xs font-semibold text-rose-800 dark:text-rose-200 truncate">
            错误详情
          </span>
        </div>
        <div className="flex items-center gap-1.5 shrink-0">
          <button
            type="button"
            onClick={() => void handleCopy()}
            className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg border border-rose-200/90 dark:border-rose-800/80 bg-white/90 dark:bg-zinc-900/90 text-[11px] font-medium text-zinc-700 dark:text-zinc-200 hover:bg-rose-50 dark:hover:bg-rose-950/60 transition"
            title={`复制完整错误信息 (${shortcutLabel})`}
          >
            {copied ? (
              <Check className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400" />
            ) : (
              <Copy className="w-3.5 h-3.5" />
            )}
            <span>{copied ? '已复制' : '复制'}</span>
            <kbd className="hidden sm:inline-block font-mono text-[10px] px-1 py-0.5 rounded bg-zinc-100 dark:bg-zinc-800 text-zinc-500 dark:text-zinc-400">
              {shortcutLabel}
            </kbd>
          </button>
          <button
            type="button"
            onClick={onDismiss}
            aria-label="关闭错误提示"
            data-oa-tip="关闭 (Esc)"
            className="p-1 rounded-lg text-zinc-500 dark:text-zinc-300 hover:text-zinc-900 dark:hover:text-zinc-100 hover:bg-rose-100/70 dark:hover:bg-rose-900/40 transition"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      </div>
      <pre className="m-0 px-3.5 py-2.5 max-h-52 overflow-y-auto whitespace-pre-wrap break-words font-mono text-xs leading-relaxed text-zinc-800 dark:text-zinc-100 select-text">
        {error.message}
      </pre>
    </div>
  );
}
