import { LoadStatus } from '../LoadStatus';
import { type DomainState } from '../../services/httpClient';
import { useCallback, useEffect, useState } from 'react';
import { CheckCircle2, Play, RefreshCw, ShieldCheck, XCircle } from 'lucide-react';
import type { DeploymentHealthSummary, EvalSuiteSummary } from '@harness/api-contracts';
import { evalApi } from '../../services/workbenchApi';

export function EvalHealthPane({
  onToast,
}: {
  onToast?: (msg: string, err?: boolean) => void;
}) {
  const [loadState, setLoadState] = useState<DomainState>();
  const [suites, setSuites] = useState<EvalSuiteSummary[]>([]);
  const [health, setHealth] = useState<DeploymentHealthSummary | null>(null);
  const [loading, setLoading] = useState(false);
  const [runningSuiteId, setRunningSuiteId] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const res = await evalApi.getOverview();
      setLoadState(res);
      setSuites(res.data.suites);
      setHealth(res.data.health);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  async function handleRunSuite(suiteId: string) {
    setRunningSuiteId(suiteId);
    try {
      const res = await evalApi.runSuite(suiteId);
      onToast?.(
        `评测完成: ${res.report.passedCases}/${res.report.totalCases} 通过 (${Math.round(res.report.passRate * 100)}%)`,
        !res.ok,
      );
      await load();
    } catch (err) {
      onToast?.(err instanceof Error ? err.message : '运行评测失败', true);
    } finally {
      setRunningSuiteId(null);
    }
  }

  if (loadState?.source !== 'live') {
    return <LoadStatus label="评测与部署体检" state={loadState} retry={load} />;
  }

  return (
    <div className="space-y-5">
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-2">
          <span className="text-sm font-semibold">环境体检与评测</span>
        </div>
        <button data-oa-tip="" aria-label="刷新评测状态"
          type="button"
          onClick={() => void load()}
          className="p-1.5 rounded-lg border border-zinc-200 dark:border-zinc-800 text-zinc-500"
        >
          <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
        </button>
      </div>

      {health && (
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 text-xs">
          {(
            [
              ['运行形态', health.runtimeKind === 'cloud' ? 'Linux 云端服务' : 'Windows 桌面端', true],
              ['Chromium 浏览器', health.chromiumAvailable ? '已就绪' : '未检测到', health.chromiumAvailable],
              ['OS 隔离 (bwrap)', health.bwrapAvailable ? '已启用' : '本机直连', health.bwrapAvailable],
              ['SHA-256 审计链', health.eventChainValid ? '完整有效' : '存在断点', health.eventChainValid],
            ] as const
          ).map(([title, value, ok]) => (
            <div
              key={title}
              className="rounded-xl border border-zinc-200/80 dark:border-zinc-800 bg-white dark:bg-[#16161a] p-3 space-y-1"
            >
              <div className="text-[11px] text-zinc-400">{title}</div>
              <div className="flex items-center gap-1.5 font-medium text-zinc-900 dark:text-zinc-100">
                <ShieldCheck className={`w-3.5 h-3.5 ${ok ? 'text-emerald-500' : 'text-zinc-400'}`} />
                <span>{value}</span>
              </div>
            </div>
          ))}
        </div>
      )}

      {suites.map((suite) => (
        <div
          key={suite.id}
          className="rounded-2xl border border-zinc-200/90 dark:border-zinc-800 bg-white dark:bg-[#16161a] p-5 space-y-4"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h3 className="text-sm font-semibold text-zinc-900 dark:text-zinc-100">{suite.name}</h3>
              <p className="text-xs text-zinc-500 mt-0.5">{suite.description}</p>
            </div>
            <div className="flex flex-wrap items-center gap-2.5 text-xs tabular-nums">
              {suite.lastRun && (
                <>
                  <span
                    className={`px-2.5 py-1 rounded-full font-semibold ${
                      suite.lastRun.passRate >= 1
                        ? 'bg-emerald-500/12 text-emerald-700 dark:text-emerald-300'
                        : 'bg-amber-500/15 text-amber-700 dark:text-amber-300'
                    }`}
                  >
                    通过率 {Math.round(suite.lastRun.passRate * 100)}% ({suite.lastRun.passedCases}/{suite.lastRun.totalCases})
                  </span>
                  <span className="text-zinc-500">
                    缓存命中 {Math.round(suite.lastRun.cacheHitRate * 100)}%
                  </span>
                </>
              )}
              {(suite.id === 'omemory-bench' || suite.id === 'v3-regression') && (
                <button
                  type="button"
                  disabled={runningSuiteId === suite.id}
                  onClick={() => void handleRunSuite(suite.id)}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-zinc-900 hover:bg-zinc-800 dark:bg-zinc-100 dark:hover:bg-zinc-200 text-white dark:text-zinc-900 font-medium disabled:opacity-40"
                >
                  <Play className="w-3.5 h-3.5" />
                  {runningSuiteId === suite.id ? '运行中...' : '运行评测'}
                </button>
              )}
            </div>
          </div>

          {suite.lastRun && (
            <div className="divide-y divide-zinc-100 dark:divide-zinc-800/80 border-t border-zinc-100 dark:border-zinc-800/80">
              {suite.lastRun.cases.map((c) => (
                <div key={c.caseId} className="py-2.5 flex items-center justify-between gap-3 text-xs">
                  <div className="inline-flex items-center gap-2 min-w-0">
                    {c.passed ? (
                      <CheckCircle2 className="w-4 h-4 text-emerald-500 shrink-0" />
                    ) : (
                      <XCircle className="w-4 h-4 text-rose-500 shrink-0" />
                    )}
                    <span className="font-medium text-zinc-800 dark:text-zinc-100 truncate">{c.title}</span>
                    <span className="text-[10px] px-1.5 py-0.5 rounded bg-zinc-100 dark:bg-zinc-800 text-zinc-500 shrink-0">
                      {c.category}
                    </span>
                  </div>
                  <div className="text-[11px] font-mono tabular-nums text-zinc-400 shrink-0">
                    {(c.durationMs / 1000).toFixed(1)}s / {(c.totalTokens / 1000).toFixed(1)}K tok
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      ))}
    </div>
  );
}
