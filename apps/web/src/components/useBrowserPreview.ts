import { useEffect, useState, type Dispatch, type SetStateAction } from 'react';
import { getAuthToken } from '../api';
import type { Frame } from './BrowserPane';

export function useBrowserPreview(endpoint: string, tabId: number | undefined, update: Dispatch<SetStateAction<Frame | undefined>>) {
  const [enabled, setEnabled] = useState(true);
  const [visible, setVisible] = useState(!document.hidden);
  const [status, setStatus] = useState<'connecting' | 'live' | 'fallback'>('connecting');
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    const changed = () => setVisible(!document.hidden);
    document.addEventListener('visibilitychange', changed);
    return () => document.removeEventListener('visibilitychange', changed);
  }, []);

  useEffect(() => {
    setStatus('connecting');
    if (!enabled || !visible || !tabId) return;
    const abort = new AbortController();
    let disposed = false;
    let timeout: number;
    function arm() {
      window.clearTimeout(timeout);
      timeout = window.setTimeout(() => abort.abort(), 9000);
    }
    async function stream() {
      const token = getAuthToken();
      arm();
      try {
        const response = await fetch(endpoint, {
          method: 'POST', signal: abort.signal,
          headers: { 'Content-Type':'application/json', ...(token ? { Authorization:'Bearer ' + token } : {}) },
          body: JSON.stringify({ action:'live', tabId }),
        });
        if (!response.ok || !response.body || !response.headers.get('content-type')?.includes('application/x-ndjson')) return;
        const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
        let pending = '';
        let received = false;
        while (!disposed) {
          const { value, done } = await reader.read();
          if (done) break;
          pending += value;
          if (pending.length > 4_000_000) throw new Error('预览帧过大');
          let end;
          while ((end = pending.indexOf('\n')) >= 0) {
            const { image } = JSON.parse(pending.slice(0, end));
            pending = pending.slice(end + 1);
            if (disposed) return;
            if (typeof image === 'string' && image.startsWith('/9j')) {
              received = true;
              setStatus('live');
              update(old => old?.tabs?.some(t => t.active && t.id === tabId) ? { ...old, image } : old);
            }
            if (received) arm();
          }
        }
      } catch (error) {
        if (!disposed && !abort.signal.aborted) console.warn('实时预览中断', error);
      } finally {
        window.clearTimeout(timeout);
        abort.abort();
        if (!disposed) setStatus('fallback');
      }
    }
    void stream();
    return () => {
      disposed = true;
      window.clearTimeout(timeout);
      abort.abort();
    };
  }, [endpoint, tabId, enabled, visible, attempt, update]);

  return {
    live: enabled && visible && status === 'live',
    label: !enabled ? '定时截图' : status === 'fallback' ? '已降级为截图' : status === 'live' ? '实时预览' : '正在连接',
    action: !enabled ? '开启实时预览' : status === 'fallback' ? '重试实时预览' : '切换为定时截图',
    toggle: () => {
      if (enabled && status === 'fallback') setAttempt(n => n + 1);
      else setEnabled(!enabled);
    },
  };
}
