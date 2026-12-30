import { useEffect, useMemo, useState } from 'react';
import { Code2, Download, Maximize2, Minimize2, Sparkles } from 'lucide-react';
import type { UiArtifactPayload } from '../api';

function buildSandboxedSrcDoc(rawHtml: string, isDark: boolean): string {
  const cspMeta = `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; connect-src 'none'; form-action 'none';" />`;
  const themeStyle = `${cspMeta}<style>
    :root {
      --bg: ${isDark ? '#111114' : '#ffffff'};
      --fg: ${isDark ? '#f4f4f5' : '#18181b'};
      --muted: ${isDark ? '#a1a1aa' : '#71717a'};
      --border: ${isDark ? '#27272a' : '#e4e4e7'};
      --surface: ${isDark ? '#18181b' : '#f4f4f5'};
      --accent: ${isDark ? '#f4f4f5' : '#18181b'};
    }
    * { box-sizing: border-box; }
    html, body {
      margin: 0;
      padding: 12px;
      background: var(--bg);
      color: var(--fg);
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      font-size: 13px;
      line-height: 1.5;
    }
    table { border-collapse: collapse; width: 100%; }
    th, td { border: 1px solid var(--border); padding: 6px 10px; text-align: left; }
    th { background: var(--surface); }
  </style>`;

  if (/<head([^>]*)>/i.test(rawHtml)) {
    return rawHtml.replace(/<head([^>]*)>/i, `<head$1>${themeStyle}`);
  }
  if (/<html([^>]*)>/i.test(rawHtml)) {
    return rawHtml.replace(/<html([^>]*)>/i, `<html$1><head><meta charset="utf-8" />${themeStyle}</head>`);
  }
  return `<!doctype html><html><head><meta charset="utf-8" />${themeStyle}</head><body>${rawHtml}</body></html>`;
}

export function UiArtifactCard({ artifact }: { artifact: UiArtifactPayload }) {
  const [showCode, setShowCode] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [isDark, setIsDark] = useState(
    () => typeof document !== 'undefined' && document.documentElement.classList.contains('dark'),
  );

  useEffect(() => {
    if (typeof document === 'undefined' || typeof MutationObserver === 'undefined') return;
    const obs = new MutationObserver(() => {
      setIsDark(document.documentElement.classList.contains('dark'));
    });
    obs.observe(document.documentElement, { attributes: true, attributeFilter: ['class'] });
    return () => obs.disconnect();
  }, []);

  const srcDoc = useMemo(() => buildSandboxedSrcDoc(artifact.html, isDark), [artifact.html, isDark]);
  const height = expanded ? Math.min(Math.max(artifact.height * 1.6, 520), 820) : artifact.height;

  function handleDownload() {
    const blob = new Blob([srcDoc], { type: 'text/html;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${artifact.title.replace(/[^a-zA-Z0-9\u4e00-\u9fa5_-]+/g, '_') || 'artifact'}.html`;
    a.click();
    URL.revokeObjectURL(url);
  }

  return (
    <div className="rounded-xl border border-zinc-200 dark:border-zinc-800 overflow-hidden bg-white dark:bg-zinc-950">
      <div className="px-3 py-1.5 border-b border-zinc-200 dark:border-zinc-800 bg-zinc-50 dark:bg-zinc-900/70 flex items-center justify-between gap-2 text-[11px]">
        <span className="inline-flex items-center gap-1.5 font-medium text-zinc-700 dark:text-zinc-200 truncate">
          <Sparkles className="w-3.5 h-3.5 text-zinc-500 shrink-0" />
          <span className="truncate">{artifact.title}</span>
          <span className="text-[10px] px-1.5 py-0.5 rounded bg-zinc-200/70 dark:bg-zinc-800 text-zinc-600 dark:text-zinc-300">
            视图
          </span>
        </span>
        <div className="flex items-center gap-1 shrink-0 text-zinc-400">
          <button
            type="button"
            onClick={() => setShowCode((v) => !v)}
            className="p-1 rounded hover:bg-zinc-200/70 dark:hover:bg-zinc-800 hover:text-zinc-700 dark:hover:text-zinc-200"
            title={showCode ? '切换为渲染视图' : '查看源码'}
          >
            <Code2 className="w-3.5 h-3.5" />
          </button>
          <button
            type="button"
            onClick={() => setExpanded((v) => !v)}
            className="p-1 rounded hover:bg-zinc-200/70 dark:hover:bg-zinc-800 hover:text-zinc-700 dark:hover:text-zinc-200"
            title={expanded ? '恢复默认高度' : '放大高度'}
          >
            {expanded ? <Minimize2 className="w-3.5 h-3.5" /> : <Maximize2 className="w-3.5 h-3.5" />}
          </button>
          <button
            type="button"
            onClick={handleDownload}
            className="p-1 rounded hover:bg-zinc-200/70 dark:hover:bg-zinc-800 hover:text-zinc-700 dark:hover:text-zinc-200"
            title="下载为独立 HTML"
          >
            <Download className="w-3.5 h-3.5" />
          </button>
        </div>
      </div>

      {showCode ? (
        <pre className="p-3 text-[11px] font-mono text-zinc-200 bg-zinc-950 overflow-auto max-h-96 whitespace-pre-wrap">
          {artifact.html}
        </pre>
      ) : (
        <iframe
          title={artifact.title}
          sandbox="allow-scripts"
          referrerPolicy="no-referrer"
          srcDoc={srcDoc}
          style={{ height: `${height}px` }}
          className="w-full border-0 bg-white dark:bg-[#111114] transition-all"
        />
      )}
    </div>
  );
}
