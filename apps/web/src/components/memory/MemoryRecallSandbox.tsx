import { useState } from 'react';
import { Clock, Eye, Link2, Search, ShieldAlert, Sparkles } from 'lucide-react';
import type { MemoryDetail, MemoryIndexItem, MemoryScope, RecallMemoryResult } from '@harness/api-contracts';
import { memoryApi } from '../../services/workbenchApi';

const KIND_LABELS: Record<string, string> = {
  preference: '用户习惯',
  fact: '项目事实',
  decision: '架构决策',
  pitfall: '避坑规则',
  sop: '常用流程',
};

export function MemoryRecallSandbox({
  activeWorkspaceDir,
  onToast,
}: {
  activeWorkspaceDir?: string;
  onToast: (msg: string, err?: boolean) => void;
}) {
  const [query, setQuery] = useState('');
  const [mode, setMode] = useState<'search' | 'history'>('search');
  const [scope, setScope] = useState<MemoryScope | ''>('');
  const [asOf, setAsOf] = useState('');
  const [loading, setLoading] = useState(false);
  const [result, setResult] = useState<RecallMemoryResult | null>(null);
  const [expandedDetails, setExpandedDetails] = useState<Record<string, MemoryDetail>>({});
  const [readingId, setReadingId] = useState<string | null>(null);

  async function handleRunRecall() {
    if (!query.trim() && !(mode === 'history' && asOf.trim())) return;
    setLoading(true);
    try {
      const isoAsOf = asOf.trim() ? new Date(asOf).toISOString() : undefined;
      const res = await memoryApi.recall({
        query: query.trim(),
        mode,
        scope: scope || undefined,
        asOf: mode === 'history' ? isoAsOf : undefined,
        limit: 5,
        workspaceDir: activeWorkspaceDir,
      });
      setResult(res);
      setExpandedDetails({});
    } catch (err) {
      onToast(err instanceof Error ? err.message : '检索失败', true);
    } finally {
      setLoading(false);
    }
  }

  async function handleReadDetail(id: string) {
    if (expandedDetails[id]) return;
    setReadingId(id);
    try {
      const res = await memoryApi.recall({
        query: '',
        mode: 'read',
        ids: [id],
        workspaceDir: activeWorkspaceDir,
      });
      if (res.mode === 'read' && res.items[0]) {
        setExpandedDetails((prev) => ({ ...prev, [id]: res.items[0] }));
      }
    } catch (err) {
      onToast(err instanceof Error ? err.message : '读取记忆详情失败', true);
    } finally {
      setReadingId(null);
    }
  }

  return (
    <section
      aria-label="记忆两段式召回调试"
      className="rounded-2xl border border-zinc-200/90 dark:border-zinc-800 bg-white dark:bg-[#16161a] p-4 space-y-3 text-xs"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <Search className="w-4 h-4 text-indigo-500" />
          <span className="font-semibold text-sm text-zinc-900 dark:text-zinc-100">两段式召回与时间回溯调试</span>
          <span className="text-[11px] text-zinc-500">支持中文二元分词、驼峰标识符与双时间轴 asOf 查询</span>
        </div>
        <div className="inline-flex items-center gap-1 p-0.5 rounded-lg bg-zinc-100 dark:bg-zinc-900">
          <button
            type="button"
            onClick={() => setMode('search')}
            className={`px-2.5 py-1 rounded-md font-medium transition ${
              mode === 'search'
                ? 'bg-white dark:bg-zinc-800 text-zinc-900 dark:text-zinc-100 shadow-2xs'
                : 'text-zinc-500'
            }`}
          >
            当前有效 (search)
          </button>
          <button
            type="button"
            onClick={() => setMode('history')}
            className={`px-2.5 py-1 rounded-md font-medium transition ${
              mode === 'history'
                ? 'bg-white dark:bg-zinc-800 text-zinc-900 dark:text-zinc-100 shadow-2xs'
                : 'text-zinc-500'
            }`}
          >
            历史回溯 (history)
          </button>
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <input
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') void handleRunRecall();
          }}
          placeholder={mode === 'search' ? '输入关键词（例如：缓存、PluginBundleManager、你好）' : '输入历史关键词或留空按时间点回溯'}
          className="flex-1 min-w-[200px] rounded-xl border border-zinc-200 dark:border-zinc-700 bg-zinc-50 dark:bg-zinc-950 px-3 py-2 text-xs text-zinc-900 dark:text-zinc-100"
        />
        <select
          value={scope}
          onChange={(e) => setScope(e.target.value as MemoryScope | '')}
          className="rounded-xl border border-zinc-200 dark:border-zinc-700 bg-white dark:bg-zinc-900 px-2.5 py-2 text-xs"
        >
          <option value="">全部作用域</option>
          <option value="user">用户习惯</option>
          <option value="project">项目共享</option>
          <option value="workspace">当前 Worktree</option>
          <option value="session">当前会话</option>
        </select>
        {mode === 'history' && (
          <label className="inline-flex items-center gap-1.5 rounded-xl border border-zinc-200 dark:border-zinc-700 bg-zinc-50 dark:bg-zinc-950 px-2.5 py-1.5 text-zinc-500">
            <Clock className="w-3.5 h-3.5" />
            <input
              type="datetime-local"
              value={asOf}
              onChange={(e) => setAsOf(e.target.value)}
              className="bg-transparent text-xs text-zinc-900 dark:text-zinc-100 focus:outline-none"
            />
          </label>
        )}
        <button
          type="button"
          disabled={loading || (!query.trim() && !(mode === 'history' && asOf.trim()))}
          onClick={() => void handleRunRecall()}
          className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-indigo-600 hover:bg-indigo-500 text-white font-medium disabled:opacity-40"
        >
          <Sparkles className="w-3.5 h-3.5" />
          {loading ? '检索中...' : '测试召回'}
        </button>
      </div>

      {result && (
        <div className="rounded-xl border border-zinc-200/80 dark:border-zinc-800 bg-zinc-50/80 dark:bg-zinc-950/60 p-3 space-y-2.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              {result.zeroRecall ? (
                <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-emerald-500/12 text-emerald-700 dark:text-emerald-300 font-medium">
                  零召回 (0 额外 Token)
                </span>
              ) : (
                <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-indigo-500/12 text-indigo-700 dark:text-indigo-300 font-medium">
                  命中 {result.items.length} 条 (总匹配 {result.totalMatched})
                </span>
              )}
              <span className="text-[11px] text-zinc-400">模式: {result.mode}</span>
            </div>
            <span className="inline-flex items-center gap-1 text-[11px] text-zinc-400">
              <ShieldAlert className="w-3 h-3" />
              记忆仅作参考数据，绝不授予工具权限
            </span>
          </div>

          {result.mode === 'search' && result.items.length > 0 && (
            <div className="space-y-2">
              {(result.items as MemoryIndexItem[]).map((item) => {
                const detail = expandedDetails[item.id];
                return (
                  <div
                    key={item.id}
                    className="rounded-xl border border-zinc-200/80 dark:border-zinc-800 bg-white dark:bg-[#16161a] p-3 space-y-2"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex items-center gap-2 min-w-0">
                        <span className="px-1.5 py-0.5 rounded bg-zinc-100 dark:bg-zinc-800 text-zinc-600 dark:text-zinc-300 text-[10px]">
                          {KIND_LABELS[item.kind] ?? item.kind}
                        </span>
                        <span className="font-semibold text-zinc-900 dark:text-zinc-100 truncate">{item.title}</span>
                        <span className="font-mono text-[10px] text-indigo-600 dark:text-indigo-400 tabular-nums">
                          相关性 {item.score}
                        </span>
                      </div>
                      <button
                        type="button"
                        disabled={readingId === item.id}
                        onClick={() => void handleReadDetail(item.id)}
                        className="inline-flex items-center gap-1 px-2 py-1 rounded-lg border border-zinc-200 dark:border-zinc-700 text-zinc-600 dark:text-zinc-300 hover:border-indigo-400"
                      >
                        <Eye className="w-3 h-3" />
                        {detail ? '已加载正文' : readingId === item.id ? '读取中...' : '按需展开正文 (read)'}
                      </button>
                    </div>
                    {detail && (
                      <div className="pt-2 border-t border-zinc-100 dark:border-zinc-800 space-y-1.5">
                        <p className="text-zinc-700 dark:text-zinc-300 whitespace-pre-wrap leading-relaxed">
                          {detail.content}
                        </p>
                        <div className="flex flex-wrap items-center gap-3 text-[11px] text-zinc-400">
                          <span>作用域: {detail.scope}</span>
                          <span>生效自: {new Date(detail.validFrom).toLocaleDateString()}</span>
                          {detail.links.length > 0 && (
                            <span className="inline-flex items-center gap-1 text-indigo-600 dark:text-indigo-400">
                              <Link2 className="w-3 h-3" />
                              关联 {detail.links.length} 条
                            </span>
                          )}
                        </div>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}

          {result.mode === 'history' && result.items.length > 0 && (
            <div className="space-y-2">
              {(result.items as MemoryDetail[]).map((item) => (
                <div
                  key={item.id}
                  className="rounded-xl border border-zinc-200/80 dark:border-zinc-800 bg-white dark:bg-[#16161a] p-3 space-y-1.5"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-2">
                      <span className="font-semibold text-zinc-900 dark:text-zinc-100">{item.title}</span>
                      <span
                        className={`text-[10px] px-2 py-0.5 rounded-full font-medium ${
                          item.status === 'active'
                            ? 'bg-emerald-500/12 text-emerald-700 dark:text-emerald-300'
                            : 'bg-zinc-200/80 dark:bg-zinc-800 text-zinc-500'
                        }`}
                      >
                        {item.status === 'active' ? '生效中' : '已归档'}
                      </span>
                    </div>
                    <span className="text-[11px] text-zinc-400 tabular-nums">
                      {new Date(item.validFrom).toLocaleDateString()}
                      {item.validTo ? ` -> ${new Date(item.validTo).toLocaleDateString()}` : ' -> 至今'}
                    </span>
                  </div>
                  <p className="text-zinc-600 dark:text-zinc-300 whitespace-pre-wrap leading-relaxed">{item.content}</p>
                  {item.supersededBy && (
                    <div className="text-[11px] text-amber-700 dark:text-amber-300">
                      已被新记忆替代: <span className="font-mono">{item.supersededBy}</span>
                    </div>
                  )}
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </section>
  );
}
