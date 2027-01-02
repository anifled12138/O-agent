import { useEffect, useMemo, useRef, useState } from 'react';
import { Code2, Download, Maximize2, Minimize2, Sparkles } from 'lucide-react';
import type { UiArtifactPayload } from '../api';

export type ArtifactAction = (prompt: string) => Promise<boolean>;

function buildSandboxedSrcDoc(rawHtml: string, isDark: boolean, nonce?: string): string {
  const cspMeta = `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; connect-src 'none'; form-action 'none';" />`;
  // Keep the nonce in a closure and require a user gesture even for calls from the correct frame.
  const bridge = nonce ? `<script>(() => {
    document.currentScript.remove();
    const nonce = '${nonce}';
    const post = window.parent.postMessage.bind(window.parent);
    let gesture;
    for (const type of ['click', 'change', 'submit']) {
      window.addEventListener(type, event => {
        if (event.isTrusted && navigator.userActivation.isActive) gesture = event;
      }, true);
    }
    Object.defineProperty(window, 'oaAction', { value(label, payload) {
      if (!gesture?.eventPhase) return;
      gesture = null;
      post({ type: 'oa_ui_artifact_action', nonce,
        label: String(label || '').trim(), payload: payload === undefined ? null : payload }, '*');
    } });
    document.addEventListener('click', event => {
      const button = event.target.closest?.('[data-oa-action]');
      if (button) {
        event.preventDefault();
        window.oaAction(button.dataset.oaAction);
      }
    });
  })();</script>` : '';
  const themeStyle = `${cspMeta}${bridge}<style>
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

  // Only accept a document prefix. A later <head> must never put scripts before the CSP.
  const prefix = rawHtml.match(/^\s*(?:<!doctype\s+html\s*>\s*)?(<html\b[^>]*>\s*)?(<head\b[^>]*>)?/i);
  if (prefix && (prefix[1] || prefix[2])) {
    const head = prefix[2] || '<head>';
    return `<!doctype html>${prefix[1] || '<html>'}${head}<meta charset="utf-8" />${themeStyle}${rawHtml.slice(prefix[0].length)}`;
  }
  return `<!doctype html><html><head><meta charset="utf-8" />${themeStyle}</head><body>${rawHtml}</body></html>`;
}

export function UiArtifactCard({ artifact, onArtifactAction }: {
  artifact: UiArtifactPayload;
  onArtifactAction?: ArtifactAction;
}) {
  const iframeRef = useRef<HTMLIFrameElement>(null);
  const sending = useRef(false);
  const [status, setStatus] = useState('');
  const [nonce] = useState(() =>
    // 128 bits of randomness, including on HTTP deployments without randomUUID.
    Array.from(crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2, '0')).join(''),
  );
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

  useEffect(() => {
    if (!onArtifactAction) return;
    const receive = async (event: MessageEvent) => {
      const frame = iframeRef.current?.contentWindow;
      const data = event.data;
      if (!frame || event.source !== frame || data?.type !== 'oa_ui_artifact_action' ||
          data.nonce !== nonce || sending.current || typeof data.label !== 'string') return;
      const label = data.label.trim();
      if (!label) return;
      sending.current = true;
      setStatus('回传中');
      try {
        const json = JSON.stringify(data.payload, null, 2);
        const empty = !json || json === 'null' || json === '""' || json === '{}' || json === '[]';
        const prompt = `[界面交互: ${artifact.title}] ${label}` +
          (empty ? '' : `\n\`\`\`json\n${json}\n\`\`\``);
        setStatus(await onArtifactAction(prompt) ? `已回传 ${label}` : '回传失败');
      } catch {
        setStatus('回传失败');
      } finally {
        sending.current = false;
      }
    };
    window.addEventListener('message', receive);
    return () => window.removeEventListener('message', receive);
  }, [artifact.title, nonce, onArtifactAction]);

  const srcDoc = useMemo(() => buildSandboxedSrcDoc(artifact.html, isDark, nonce), [artifact.html, isDark, nonce]);
  const height = expanded ? Math.min(Math.max(artifact.height * 1.6, 520), 820) : artifact.height;

  function handleDownload() {
    const blob = new Blob([buildSandboxedSrcDoc(artifact.html, isDark)], { type: 'text/html;charset=utf-8' });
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
          {status && (
            <span role="status" className="truncate rounded bg-zinc-200/70 dark:bg-zinc-800 px-1.5 py-0.5 text-zinc-600 dark:text-zinc-300">
              {status}
            </span>
          )}
        </span>
        <div className="flex items-center gap-1 shrink-0 text-zinc-400">
          <button
            type="button"
            onClick={() => setShowCode((v) => !v)}
            className="p-1 rounded hover:bg-zinc-200/70 dark:hover:bg-zinc-800 hover:text-zinc-700 dark:hover:text-zinc-200"
            aria-label={showCode ? '切换为渲染视图' : '查看源码'} data-oa-tip=""
          >
            <Code2 className="w-3.5 h-3.5" />
          </button>
          <button
            type="button"
            onClick={() => setExpanded((v) => !v)}
            className="p-1 rounded hover:bg-zinc-200/70 dark:hover:bg-zinc-800 hover:text-zinc-700 dark:hover:text-zinc-200"
            aria-label={expanded ? '恢复默认高度' : '放大高度'} data-oa-tip=""
          >
            {expanded ? <Minimize2 className="w-3.5 h-3.5" /> : <Maximize2 className="w-3.5 h-3.5" />}
          </button>
          <button
            type="button"
            onClick={handleDownload}
            className="p-1 rounded hover:bg-zinc-200/70 dark:hover:bg-zinc-800 hover:text-zinc-700 dark:hover:text-zinc-200"
            aria-label="下载为独立 HTML" data-oa-tip=""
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
          ref={iframeRef}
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
