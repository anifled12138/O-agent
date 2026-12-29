import { useCallback, useEffect, useState } from 'react';
import { Activity, CheckCircle2, Play, RefreshCw, ShieldCheck, Sparkles, XCircle } from 'lucide-react';
import type { DeploymentHealthSummary, EvalSuiteSummary } from '@harness/api-contracts';
import { evalApi, type DataSourceKind } from '../../services/workbenchApi';

export function EvalHealthPane({
  runtimeKind,
  contractMock,
  onToggleContractMock,
  onToast,
}: {
  runtimeKind: 'cloud' | 'local';
  contractMock: boolean;
  onToggleContractMock: () => void;
  onToast?: (msg: string, err?: boolean) => void;
}) {
  const [source, setSource] = useState<DataSourceKind>('unavailable');
  const [suites, setSuites] = useState<EvalSuiteSummary[]>([]);
  const [health, setHealth] = useState<DeploymentHealthSummary | null>(null);
  const [loading, setLoading] = useState(false);
  const [runningSuiteId, setRunningSuiteId] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const res = await evalApi.getOverview(runtimeKind);
      setSource(res.source);
      setSuites(res.data.suites);
      setHealth(res.data.health);
    } finally {
      setLoading(false);
    }
  }, [runtimeKind, contractMock]);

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

  if (source === 'unavailable') {
    return (
      <div className="rounded-2xl border border-dashed border-zinc-200 dark:border-zinc-800 p-10 text-center space-y-3">
        <Activity className="w-8 h-8 text-zinc-300 dark:text-zinc-700 mx-auto" />
        <div className="text-sm font-medium text-zinc-700 dark:text-zinc-200">
          等待 Track 7（真实模型评测与双端部署体检）后端合并
        </div>
        <p className="text-xs text-zinc-500 max-w-md mx-auto leading-relaxed">
          后端 `/api/v2/eval/*` 合入后将自动呈现端到端基准通过率、缓存命中率以及桌面端/Linux 云端环境自检状态。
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
    <div className="space-y-5">
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-2">
          <span className="text-sm font-semibold">部署环境体检与 E2E 黄金闭环评测</span>
          {source === 'contract_preview' && (
            <span className="text-[11px] px-2 py-0.5 rounded-full bg-amber-500/15 text-amber-700 dark:text-amber-300 font-medium">
              契约预览
            </span>
          )}
        </div>
        <button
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
              {(suite.id === 'omemory-bench' || suite.id === 'v3-regression') && source === 'live' && (
                <button
                  type="button"
                  disabled={runningSuiteId === suite.id}
                  onClick={() => void handleRunSuite(suite.id)}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-indigo-600 hover:bg-indigo-500 text-white font-medium disabled:opacity-40"
                >
                  <Play className="w-3.5 h-3.5" />
                  {runningSuiteId === suite.id ? '运行中...' : '立即运行基准'}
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
