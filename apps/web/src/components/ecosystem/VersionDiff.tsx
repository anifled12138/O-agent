import { useEffect, useState } from 'react';
import { X } from 'lucide-react';
import { apiFetch } from '../../services/httpClient';

const labels = { added: '新增', removed: '删除', modified: '修改' };
interface VersionComparison {
  pluginId: string;
  fromVersion: string;
  toVersion: string;
  changedFiles: { path: string; status: keyof typeof labels; before?: string; after?: string }[];
}

export function VersionDiff({ id, from, to, onClose }: {
  id: string; from: string; to: string; onClose: () => void;
}) {
  const [diff, setDiff] = useState<VersionComparison>();
  const [error, setError] = useState<string>();
  useEffect(() => {
    const controller = new AbortController();
    const query = new URLSearchParams({ from, to });
    apiFetch<VersionComparison>(`/api/v2/plugin-registry/${encodeURIComponent(id)}/diff?${query}`,
      { signal: controller.signal }).then(result => {
      if (result.pluginId !== id || result.fromVersion !== from || result.toVersion !== to ||
          !Array.isArray(result.changedFiles)) throw new Error('版本对比结果与请求不符');
      setDiff(result);
    }).catch(err => {
      if (!controller.signal.aborted) setError(err instanceof Error ? err.message : String(err));
    });
    return () => controller.abort();
  }, [id, from, to]);

  return (
    <section aria-label="版本对比" className="w-full min-w-0 border-t border-zinc-200 dark:border-zinc-800 pt-3 space-y-3 text-zinc-700 dark:text-zinc-200">
      <div className="flex items-center justify-between gap-2">
        <span className="font-medium">版本对比　v{from} → v{to}</span>
        <button type="button" onClick={onClose} className="inline-flex items-center gap-1 rounded-lg p-1 hover:bg-zinc-100 dark:hover:bg-zinc-800">
          <X className="size-3.5" />关闭对比
        </button>
      </div>
      {error ? <p role="alert">无法对比版本：{error}</p> : !diff ? <p role="status">正在读取版本差异…</p> :
        !diff.changedFiles.length ? <p>文件内容相同</p> : diff.changedFiles.map(file => (
          <div key={file.path} className="space-y-1.5">
            <div className="flex items-baseline gap-2">
              <span className="shrink-0 text-zinc-500">{labels[file.status]}</span>
              <code className="break-all">{file.path}</code>
            </div>
            <div className="grid gap-2 lg:grid-cols-2">
              {[file.before, file.after].map((text, index) => (
                <div key={index} className="min-w-0 rounded-lg bg-zinc-50 dark:bg-zinc-900 p-2.5">
                  <div className="mb-1 text-[11px] text-zinc-500">{index ? '当前' : '归档'} v{index ? to : from}</div>
                  <pre className="max-h-48 overflow-auto text-[11px] leading-relaxed">{text === undefined ? '无此文件' : text || '空文件'}</pre>
                </div>
              ))}
            </div>
          </div>
        ))}
    </section>
  );
}
