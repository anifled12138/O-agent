import { useCallback, useEffect, useState } from 'react';
import {
  Activity,
  Copy,
  Cpu,
  DollarSign,
  RefreshCw,
  RotateCcw,
  ScrollText,
  Sparkles,
  Terminal,
} from 'lucide-react';
import type { RuntimeLogEntry, RuntimeOpsMetrics, SubprocessKind } from '@harness/api-contracts';
import { opsApi, type DataSourceKind } from '../../services/platformApi';
import { copyTextToClipboard } from '../../utils/clipboard';

export function RuntimeOpsPane({
  contractMock,
  onToggleContractMock,
  onToast,
}: {
  contractMock: boolean;
  onToggleContractMock: () => void;
  onToast: (msg: string, err?: boolean) => void;
}) {
  const [source, setSource] = useState<DataSourceKind>('unavailable');
  const [metrics, setMetrics] = useState<RuntimeOpsMetrics | null>(null);
  const [logs, setLogs] = useState<RuntimeLogEntry[]>([]);
  const [levelFilter, setLevelFilter] = useState<'all' | 'info' | 'warn' | 'error'>('all');
  const [moduleFilter, setModuleFilter] = useState('');
  const [loading, setLoading] = useState(false);
  const [recyclingId, setRecyclingId] = useState<string | null>(null);

  const loadAll = useCallback(async () => {
    setLoading(true);
    try {
      const [mRes, lRes] = await Promise.all([
        opsApi.getMetrics(),
        opsApi.getLogs(levelFilter, moduleFilter),
      ]);
      setSource(mRes.source);
      setMetrics(mRes.data);
      setLogs(lRes.data);
    } finally {
      setLoading(false);
    }
  }, [contractMock, levelFilter, moduleFilter]);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  async function handleRecycle(kind: SubprocessKind, id: string) {
    setRecyclingId(`${kind}:${id}`);
    try {
      const res = await opsApi.recycleSubprocess(kind, id);
      onToast(res.message, !res.ok);
      await loadAll();
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), true);
    } finally {
      setRecyclingId(null);
    }
  }

  if (source === 'unavailable') {
    return (
      <div className="rounded-2xl border border-dashed border-zinc-200 dark:border-zinc-800 p-10 text-center space-y-3">
        <Activity className="w-8 h-8 text-zinc-300 dark:text-zinc-700 mx-auto" />
        <div className="text-sm font-medium text-zinc-700 dark:text-zinc-200">
          实时运行监控与子进程巡检尚未挂载
        </div>
        <p className="text-xs text-zinc-500 max-w-md mx-auto leading-relaxed">
          等待 Track 10B 后端合入后将展示 24h/7d 费用账本、缓存命中率、活跃 Chromium/LSP/MCP 进程回收及脱敏诊断日志。
        </p>
        <button
          type="button"
          onClick={onToggleContractMock}
          className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-zinc-900 dark:bg-zinc-100 text-white dark:text-zinc-900 text-xs font-medium"
        >
          <Sparkles className="w-3.5 h-3.5" />
          开启契约预览
        </button>
      </div>
    );
  }

  return (
    <div className="space-y-5 text-xs">
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <h2 className="text-sm font-semibold text-zinc-900 dark:text-zinc-100">
            运行可观测性、费用账本与子进程健康
          </h2>
          {source === 'contract_preview' && (
            <span className="text-[10px] px-2 py-0.5 rounded-full bg-amber-500/15 text-amber-700 dark:text-amber-300 font-medium">
              契约预览
            </span>
          )}
        </div>
        <div className="flex items-center gap-1.5">
          <button
            type="button"
            onClick={() => {
              const payload = JSON.stringify({ metrics, logs }, null, 2);
              void copyTextToClipboard(payload).then((ok) => {
                if (ok) onToast('已复制脱敏诊断摘要 JSON');
              });
            }}
            className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg border border-zinc-200 dark:border-zinc-800 text-zinc-600 dark:text-zinc-300"
          >
            <Copy className="w-3.5 h-3.5" />
            复制诊断包
          </button>
          <button
            type="button"
            onClick={() => void loadAll()}
            className="p-1.5 rounded-lg border border-zinc-200 dark:border-zinc-800 text-zinc-500"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
          </button>
        </div>
      </div>

      {/* 4 KPI Strip */}
      {metrics && (
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
          <div className="rounded-xl border border-zinc-200/80 dark:border-zinc-800 bg-white dark:bg-[#16161a] p-3.5 space-y-1">
            <div className="text-[11px] text-zinc-400">近 24h Token / 缓存命中</div>
            <div className="text-base font-semibold tabular-nums text-zinc-900 dark:text-zinc-100">
              {(metrics.totalTokens24h / 1000).toFixed(1)}K
            </div>
            <div className="text-[11px] text-emerald-600 dark:text-emerald-400 tabular-nums">
              缓存命中 {Math.round(metrics.cacheHitRate24h * 100)}%
            </div>
          </div>

          <div className="rounded-xl border border-zinc-200/80 dark:border-zinc-800 bg-white dark:bg-[#16161a] p-3.5 space-y-1">
            <div className="text-[11px] text-zinc-400">估算费用 (24h / 7d)</div>
            <div className="text-base font-semibold tabular-nums text-zinc-900 dark:text-zinc-100">
              {metrics.estimatedCostUsd24h !== undefined ? `$${metrics.estimatedCostUsd24h.toFixed(4)}` : 'N/A'}
            </div>
            <div className="text-[11px] text-zinc-500 tabular-nums">
              7 日累计 {metrics.estimatedCostUsd7d !== undefined ? `$${metrics.estimatedCostUsd7d.toFixed(3)}` : 'N/A'}
            </div>
          </div>

          <div className="rounded-xl border border-zinc-200/80 dark:border-zinc-800 bg-white dark:bg-[#16161a] p-3.5 space-y-1">
            <div className="text-[11px] text-zinc-400">运行中任务 / 待审批</div>
            <div className="text-base font-semibold tabular-nums text-zinc-900 dark:text-zinc-100">
              {metrics.activeRuns} / {metrics.pendingApprovals}
            </div>
            <div className="text-[11px] text-zinc-500 tabular-nums">
              待回答反问 {metrics.pendingQuestions}
            </div>
          </div>

          <div className="rounded-xl border border-zinc-200/80 dark:border-zinc-800 bg-white dark:bg-[#16161a] p-3.5 space-y-1">
            <div className="text-[11px] text-zinc-400">服务内存 (RSS / Heap)</div>
            <div className="text-base font-semibold tabular-nums text-zinc-900 dark:text-zinc-100">
              {metrics.memoryMb.rss} MB
            </div>
            <div className="text-[11px] text-zinc-500 tabular-nums">
              Heap {metrics.memoryMb.heapUsed} MB | 运行 {Math.floor(metrics.uptimeSec / 60)}m
            </div>
          </div>
        </div>
      )}

      {/* Per-Model Cost Breakdown */}
      {metrics && metrics.costByModel.length > 0 && (
        <section className="rounded-2xl border border-zinc-200/90 dark:border-zinc-800 bg-white dark:bg-[#16161a] overflow-hidden">
          <div className="px-4 py-3 border-b border-zinc-100 dark:border-zinc-800 flex items-center gap-2 font-semibold">
            <DollarSign className="w-4 h-4 text-emerald-500" />
            <span>按模型费用与缓存明细</span>
          </div>
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse">
              <thead>
                <tr className="border-b border-zinc-100 dark:border-zinc-800 text-[11px] text-zinc-400">
                  <th className="px-4 py-2 font-medium">模型</th>
                  <th className="px-4 py-2 font-medium text-right">执行轮次</th>
                  <th className="px-4 py-2 font-medium text-right">输入 / 缓存</th>
                  <th className="px-4 py-2 font-medium text-right">输出</th>
                  <th className="px-4 py-2 font-medium text-right">估算 USD</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-zinc-100 dark:divide-zinc-800/80 font-mono text-[11px] tabular-nums">
                {metrics.costByModel.map((row) => (
                  <tr key={`${row.providerId}:${row.model}`}>
                    <td className="px-4 py-2.5 text-zinc-900 dark:text-zinc-100 font-medium">{row.model}</td>
                    <td className="px-4 py-2.5 text-right text-zinc-500">{row.runs}</td>
                    <td className="px-4 py-2.5 text-right text-zinc-600 dark:text-zinc-300">
                      {(row.promptTokens / 1000).toFixed(1)}K / {(row.cachedPromptTokens / 1000).toFixed(1)}K
                    </td>
                    <td className="px-4 py-2.5 text-right text-zinc-600 dark:text-zinc-300">
                      {(row.completionTokens / 1000).toFixed(1)}K
                    </td>
                    <td className="px-4 py-2.5 text-right text-emerald-600 dark:text-emerald-400 font-semibold">
                      {row.estimatedUsd !== undefined ? `$${row.estimatedUsd.toFixed(4)}` : 'N/A'}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      )}

      {/* Subprocess Hygiene & Recycle */}
      {metrics && (
        <section className="rounded-2xl border border-zinc-200/90 dark:border-zinc-800 bg-white dark:bg-[#16161a] overflow-hidden">
          <div className="px-4 py-3 border-b border-zinc-100 dark:border-zinc-800 flex items-center justify-between">
            <span className="inline-flex items-center gap-2 font-semibold">
              <Cpu className="w-4 h-4 text-indigo-500" />
              <span>活跃子进程与防泄漏巡检 ({metrics.subprocesses.length})</span>
            </span>
          </div>
          {metrics.subprocesses.length === 0 ? (
            <div className="p-6 text-center text-zinc-400">当前无运行中的 Chromium / LSP / MCP / 后台子进程</div>
          ) : (
            <div className="divide-y divide-zinc-100 dark:divide-zinc-800/80">
              {metrics.subprocesses.map((proc) => {
                const key = `${proc.kind}:${proc.id}`;
                return (
                  <div key={key} className="px-4 py-2.5 flex items-center justify-between gap-3">
                    <div className="min-w-0 space-y-0.5">
                      <div className="flex items-center gap-2">
                        <Terminal className="w-3.5 h-3.5 text-zinc-400 shrink-0" />
                        <span className="font-medium text-zinc-900 dark:text-zinc-100 truncate">{proc.label}</span>
                        <span className="px-1.5 py-0.5 rounded bg-zinc-100 dark:bg-zinc-800 font-mono text-[10px] text-zinc-500">
                          {proc.kind}
                        </span>
                      </div>
                      <div className="font-mono text-[10px] text-zinc-400 tabular-nums">
                        状态 {proc.status}
                        {proc.pid ? ` | PID ${proc.pid}` : ''}
                        {proc.uptimeSec !== undefined ? ` | 已运行 ${proc.uptimeSec}s` : ''}
                      </div>
                    </div>
                    {proc.recyclable && (
                      <button
                        type="button"
                        disabled={recyclingId === key}
                        onClick={() => void handleRecycle(proc.kind, proc.id)}
                        className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg border border-zinc-200 dark:border-zinc-700 text-zinc-700 dark:text-zinc-200 hover:text-rose-600 hover:border-rose-300 dark:hover:border-rose-800 font-medium disabled:opacity-40 shrink-0"
                      >
                        <RotateCcw className="w-3 h-3" />
                        {recyclingId === key ? '回收中...' : '安全回收'}
                      </button>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </section>
      )}

      {/* Sanitized Runtime Logs */}
      <section className="rounded-2xl border border-zinc-200/90 dark:border-zinc-800 bg-white dark:bg-[#16161a] overflow-hidden">
        <div className="px-4 py-3 border-b border-zinc-100 dark:border-zinc-800 flex flex-wrap items-center justify-between gap-2">
          <span className="inline-flex items-center gap-2 font-semibold">
            <ScrollText className="w-4 h-4 text-sky-500" />
            <span>脱敏运行日志</span>
          </span>
          <div className="flex items-center gap-2">
            <select
              value={levelFilter}
              onChange={(e) => setLevelFilter(e.target.value as 'all' | 'info' | 'warn' | 'error')}
              className="rounded-lg border border-zinc-200 dark:border-zinc-700 bg-transparent px-2 py-1 text-[11px]"
            >
              <option value="all">全部级别</option>
              <option value="info">INFO</option>
              <option value="warn">WARN</option>
              <option value="error">ERROR</option>
            </select>
            <input
              value={moduleFilter}
              onChange={(e) => setModuleFilter(e.target.value)}
              placeholder="筛选模块..."
              className="w-32 rounded-lg border border-zinc-200 dark:border-zinc-700 bg-transparent px-2 py-1 text-[11px]"
            />
          </div>
        </div>
        <div className="divide-y divide-zinc-100 dark:divide-zinc-800/80 max-h-64 overflow-y-auto font-mono text-[11px]">
          {logs.length === 0 ? (
            <div className="p-6 text-center text-zinc-400 font-sans">暂无匹配日志</div>
          ) : (
            logs.map((log) => (
              <div key={log.id} className="px-4 py-2 flex items-start gap-2.5">
                <span
                  className={`px-1.5 py-0.5 rounded text-[10px] uppercase shrink-0 ${
                    log.level === 'error'
                      ? 'bg-rose-500/15 text-rose-600 dark:text-rose-300'
                      : log.level === 'warn'
                        ? 'bg-amber-500/15 text-amber-700 dark:text-amber-300'
                        : 'bg-zinc-100 dark:bg-zinc-800 text-zinc-500'
                  }`}
                >
                  {log.level}
                </span>
                <span className="text-zinc-400 shrink-0">{new Date(log.timestamp).toLocaleTimeString()}</span>
                <span className="text-indigo-600 dark:text-indigo-400 shrink-0">[{log.module}]</span>
                <span className="text-zinc-700 dark:text-zinc-300 break-all">{log.message}</span>
              </div>
            ))
          )}
        </div>
      </section>
    </div>
  );
}
