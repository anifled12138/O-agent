import { LoadStatus } from '../LoadStatus';
import { type DomainResult, type DomainState } from '../../services/httpClient';
import { useCallback, useEffect, useRef, useState } from 'react';
import {
  CheckCircle2,
  Copy,
  Cpu,
  ChartColumn,
  Layers,
  RefreshCw,
  RotateCcw,
  ScrollText,
  ShieldCheck,
  Terminal,
} from 'lucide-react';
import type { RuntimeLogEntry, RuntimeOpsMetrics, SubprocessKind } from '@harness/api-contracts';
import {
  approvalSettingsApi,
  opsApi,
  runtimeStrategiesApi,
  type ApprovalSettingsView,
  type RuntimeStrategiesSnapshot,
  type V5Diagnostics,
} from '../../services/platformApi';
import { copyTextToClipboard } from '../../utils/clipboard';

export function RuntimeOpsPane({
  onToast,
}: {
  onToast: (msg: string, err?: boolean) => void;
}) {
  const [logState, setLogState] = useState<DomainState>();
  const [strategyState, setStrategyState] = useState<DomainState>();
  const [approvalState, setApprovalState] = useState<DomainState>();
  const [loadState, setLoadState] = useState<DomainState>();
  const [metrics, setMetrics] = useState<RuntimeOpsMetrics | null>(null);
  const [logs, setLogs] = useState<RuntimeLogEntry[]>([]);
  const [levelFilter, setLevelFilter] = useState<'all' | 'info' | 'warn' | 'error'>('all');
  const [moduleFilter, setModuleFilter] = useState('');
  const [loading, setLoading] = useState(false);
  const [recyclingId, setRecyclingId] = useState<string | null>(null);
  const [runtimeStrategies, setRuntimeStrategies] = useState<RuntimeStrategiesSnapshot | null>(null);
  const [switchingStrategy, setSwitchingStrategy] = useState<string | null>(null);
  const [approvalSettings, setApprovalSettings] = useState<ApprovalSettingsView | null>(null);
  const [savingApproval, setSavingApproval] = useState(false);
  const [diagnostics, setDiagnostics] = useState<DomainResult<V5Diagnostics | null>>();
  const [reconciling, setReconciling] = useState(false);
  const diagnosticRequest = useRef(0);
  const refreshDiagnostics = useCallback(async () => {
    const request = ++diagnosticRequest.current;
    const result = await opsApi.getV5Diagnostics();
    if (request === diagnosticRequest.current) setDiagnostics(result);
    return result;
  }, []);

  async function reconcile() {
    setReconciling(true);
    try {
      const { pendingHumanApprovalCount } = await opsApi.reconcileEvolution();
      const result = await refreshDiagnostics();
      if (result.source !== 'live' || !result.data || result.data.unavailableTables.includes('evolution_inbox')) {
        onToast('无法核实待审核建议数量，请刷新诊断', true);
      } else if (result.data.evolutionInboxPending !== pendingHumanApprovalCount) {
        onToast('待审核数量已变化，请查看最新诊断', true);
      } else {
        onToast(pendingHumanApprovalCount ? `仍有 ${pendingHumanApprovalCount} 条建议需要人工审核` : '已核实，暂无待审核建议');
      }
    } catch (err) {
      onToast(err instanceof Error ? err.message : '整理建议失败', true);
      await refreshDiagnostics();
    } finally {
      setReconciling(false);
    }
  }

  const loadAll = useCallback(async () => {
    setLoading(true);
    void refreshDiagnostics();
    try {
      const [mRes, lRes, rsRes, apRes] = await Promise.all([
        opsApi.getMetrics(),
        opsApi.getLogs(levelFilter, moduleFilter),
        runtimeStrategiesApi.list(),
        approvalSettingsApi.get(),
      ]);
      setLoadState(mRes);
      setLogState(lRes);
      setStrategyState(rsRes);
      setApprovalState(apRes);
      setMetrics(mRes.data);
      setLogs(lRes.data);
      setRuntimeStrategies(rsRes.data);
      setApprovalSettings(apRes.data);
    } finally {
      setLoading(false);
    }
  }, [levelFilter, moduleFilter, refreshDiagnostics]);

  async function handleToggleVaultProtection() {
    if (!approvalSettings) return;
    setSavingApproval(true);
    try {
      const next = await approvalSettingsApi.update({
        protectVaultFiles: !approvalSettings.protectVaultFiles,
      });
      setApprovalSettings(next);
      onToast(
        next.protectVaultFiles
          ? '已开启免审模式下的密钥库与数据库 (.master.key / harness.db) 保护'
          : '已关闭免审模式下的密钥库保护（完全零拦截）',
      );
    } catch (err) {
      onToast(err instanceof Error ? err.message : '更新免审保护开关失败', true);
    } finally {
      setSavingApproval(false);
    }
  }

  async function handleSelectStrategy(strategyId: string) {
    setSwitchingStrategy(strategyId);
    try {
      const next = await runtimeStrategiesApi.setDefault(strategyId);
      setRuntimeStrategies(next);
      onToast(`已将默认运行时引擎切换为 ${strategyId}`);
    } catch (err) {
      onToast(err instanceof Error ? err.message : '切换运行时策略失败', true);
    } finally {
      setSwitchingStrategy(null);
    }
  }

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

  if (loadState?.source !== 'live') {
    return <LoadStatus label="运行指标" state={loadState} retry={loadAll} />;
  }

  return (
    <div className="min-w-0 space-y-5 text-xs [overflow-wrap:anywhere]">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <h2 className="text-sm font-semibold text-zinc-900 dark:text-zinc-100">
            模型用量与运行监控
          </h2>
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
          <button data-oa-tip="" aria-label="刷新运行状态"
            type="button"
            onClick={() => void loadAll()}
            className="p-1.5 rounded-lg border border-zinc-200 dark:border-zinc-800 text-zinc-500"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
          </button>
        </div>
      </div>

      <LoadStatus label="V5 运行态诊断" state={diagnostics} retry={loadAll} />
      {diagnostics?.data && (
        <V5DiagnosticsCard data={diagnostics.data} busy={reconciling} reconcile={reconcile} />
      )}

      <LoadStatus label="审批设置" state={approvalState} retry={loadAll} />
      {approvalSettings && (
        <section className="rounded-2xl border border-zinc-200/90 dark:border-zinc-800 bg-white dark:bg-[#16161a] px-4 py-3 flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-start gap-2.5 min-w-0">
            <ShieldCheck className="w-4 h-4 text-zinc-500 mt-0.5 shrink-0" />
            <div className="space-y-0.5">
              <div className="font-semibold text-zinc-900 dark:text-zinc-100">
                完全免审模式保护密钥库与数据库（可选）
              </div>
              <div className="text-[11px] text-zinc-500">
                默认关闭，与 Codex never / Claude Code bypassPermissions 一致全程零打扰；开启后仅在触及 .master.key 或 harness.db 时询问。
              </div>
            </div>
          </div>
          <button
            type="button"
            disabled={savingApproval}
            onClick={() => void handleToggleVaultProtection()}
            className={`px-3 py-1.5 rounded-xl text-xs font-medium border transition shrink-0 disabled:opacity-40 ${
              approvalSettings.protectVaultFiles
                ? 'border-zinc-300 dark:border-zinc-800 bg-zinc-100 dark:bg-zinc-800 text-zinc-700 dark:text-zinc-300'
                : 'border-zinc-300 dark:border-zinc-700 text-zinc-600 dark:text-zinc-300'
            }`}
          >
            {approvalSettings.protectVaultFiles ? '已开启保护' : '已关闭（零拦截）'}
          </button>
        </section>
      )}

      <LoadStatus label="运行时策略" state={strategyState} retry={loadAll} />
      {runtimeStrategies && runtimeStrategies.strategies.length > 0 && (
        <section className="rounded-2xl border border-zinc-200/90 dark:border-zinc-800 bg-white dark:bg-[#16161a] overflow-hidden">
          <div className="px-4 py-3 border-b border-zinc-100 dark:border-zinc-800 flex flex-wrap items-center justify-between gap-2">
            <span className="inline-flex items-center gap-2 font-semibold">
              <Layers className="w-4 h-4 text-zinc-500" />
              <span>运行时引擎 ({runtimeStrategies.strategies.length})</span>
            </span>
          </div>
          <div className="divide-y divide-zinc-100 dark:divide-zinc-800/80">
            {runtimeStrategies.strategies.map((strategy) => {
              const active = strategy.id === runtimeStrategies.defaultStrategyId;
              return (
                <div key={strategy.id} className="px-4 py-3 flex flex-wrap items-center justify-between gap-3">
                  <div className="min-w-0 space-y-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-semibold text-zinc-900 dark:text-zinc-100">{strategy.name}</span>
                      <span className="px-1.5 py-0.5 rounded bg-zinc-100 dark:bg-zinc-800 font-mono text-[10px] text-zinc-500">
                        {strategy.id}
                      </span>
                      {strategy.capabilities?.streaming && (
                        <span className="px-1.5 py-0.5 rounded bg-zinc-100 dark:bg-zinc-800 text-zinc-600 dark:text-zinc-300 text-[10px]">
                          流式
                        </span>
                      )}
                      {strategy.capabilities?.parallelNodes && (
                        <span className="px-1.5 py-0.5 rounded bg-zinc-100 dark:bg-zinc-800 text-zinc-600 dark:text-zinc-300 text-[10px]">
                          DAG 并行
                        </span>
                      )}
                      {strategy.capabilities?.externalWorker && (
                        <span className="px-1.5 py-0.5 rounded bg-zinc-100 dark:bg-zinc-800 text-zinc-600 dark:text-zinc-300 text-[10px]">
                          外部节点
                        </span>
                      )}
                    </div>
                    <p className="text-[11px] text-zinc-500 leading-relaxed">{strategy.description}</p>
                  </div>
                  {active ? (
                    <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full bg-zinc-900 dark:bg-zinc-100 text-white dark:text-zinc-900 font-medium shrink-0">
                      <CheckCircle2 className="w-3.5 h-3.5" />
                      默认
                    </span>
                  ) : (
                    <button
                      type="button"
                      disabled={switchingStrategy === strategy.id}
                      onClick={() => void handleSelectStrategy(strategy.id)}
                      className="px-3 py-1 rounded-lg border border-zinc-200 dark:border-zinc-700 text-zinc-700 dark:text-zinc-200 hover:border-zinc-400 font-medium disabled:opacity-40 shrink-0"
                    >
                      {switchingStrategy === strategy.id ? '切换中...' : '设为默认'}
                    </button>
                  )}
                </div>
              );
            })}
          </div>
        </section>
      )}

      {metrics && (
        <section className="grid sm:grid-cols-2 gap-3" aria-label="Token 用量">
          {(['24h', '7d'] as const).map((period) => {
            const rate = metrics[`cacheHitRate${period}`];
            return (
              <div key={period} className="rounded-xl border border-zinc-200/80 dark:border-zinc-800 bg-white dark:bg-[#16161a] p-4 space-y-3 tabular-nums">
                <div className="flex flex-wrap items-baseline justify-between gap-1">
                  <h3 className="text-zinc-600 dark:text-zinc-300">近 {period} 总 Token</h3>
                  <strong className="text-lg font-semibold">{metrics[`totalTokens${period}`].toLocaleString()}</strong>
                </div>
                <div className="flex flex-wrap justify-between gap-1">
                  <span>输入 {metrics[`promptTokens${period}`].toLocaleString()}</span>
                  <span>输出 {metrics[`completionTokens${period}`].toLocaleString()}</span>
                </div>
                <div className="space-y-1.5">
                  <div className="flex flex-wrap justify-between gap-1 text-zinc-700 dark:text-zinc-400">
                    <span>Prompt Cache 命中 {metrics[`cachedPromptTokens${period}`].toLocaleString()}</span>
                    <span className="font-semibold">{(rate * 100).toFixed(1)}%</span>
                  </div>
                  <div aria-hidden="true" className="h-1.5 overflow-hidden rounded-full bg-zinc-100 dark:bg-zinc-800">
                    <div className="h-full bg-zinc-500" style={{ width: `${rate * 100}%` }} />
                  </div>
                </div>
              </div>
            );
          })}
        </section>
      )}

      {metrics && (
        <div className="grid grid-cols-2 gap-3">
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

      {metrics && (
        <section className="rounded-2xl border border-zinc-200/90 dark:border-zinc-800 bg-white dark:bg-[#16161a] overflow-hidden">
          <div className="px-4 py-3 border-b border-zinc-100 dark:border-zinc-800 flex flex-wrap items-center gap-2">
            <ChartColumn className="w-4 h-4 text-zinc-500" />
            <h3 className="font-semibold">近 7 天模型用量</h3>
          </div>
          {metrics.usageByModel.length === 0 ? (
            <p className="p-5 text-center text-zinc-500">近 7 天没有运行记录</p>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full whitespace-nowrap text-right tabular-nums" aria-label="近 7 天模型 Token 用量">
                <thead className="text-zinc-500 dark:text-zinc-400">
                  <tr className="border-b border-zinc-100 dark:border-zinc-800">
                    <th scope="col" className="px-3 py-2 text-left font-medium">模型 / 供应商</th>
                    {['运行次数', '输入', '缓存命中', '输出', '总 Token', '命中率'].map(label => (
                      <th key={label} scope="col" className="px-3 py-2 font-medium">{label}</th>
                    ))}
                  </tr>
                </thead>
                <tbody className="divide-y divide-zinc-100 dark:divide-zinc-800/80">
                  {metrics.usageByModel.map(row => (
                    <tr key={JSON.stringify([row.providerId, row.model])}>
                      <th scope="row" className="px-3 py-2.5 text-left font-medium">
                        {row.model}
                        <div className="text-[11px] text-zinc-500 dark:text-zinc-400">{row.providerId}</div>
                      </th>
                      <td className="px-3">{row.runs.toLocaleString()}</td>
                      <td className="px-3">{row.promptTokens.toLocaleString()}</td>
                      <td className="px-3">{row.cachedPromptTokens.toLocaleString()}</td>
                      <td className="px-3">{row.completionTokens.toLocaleString()}</td>
                      <td className="px-3 font-semibold">{row.totalTokens.toLocaleString()}</td>
                      <td className="px-3 font-semibold text-zinc-700 dark:text-zinc-400">
                        {(row.cacheHitRate * 100).toFixed(1)}%
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>
      )}

      {/* Subprocess Hygiene & Recycle */}
      {metrics && (
        <section className="rounded-2xl border border-zinc-200/90 dark:border-zinc-800 bg-white dark:bg-[#16161a] overflow-hidden">
          <div className="px-4 py-3 border-b border-zinc-100 dark:border-zinc-800 flex items-center justify-between">
            <span className="inline-flex items-center gap-2 font-semibold">
              <Cpu className="w-4 h-4 text-zinc-500" />
              <span>活跃子进程 ({metrics.subprocesses.length})</span>
            </span>
          </div>
          {metrics.subprocesses.length === 0 ? (
            <div className="p-6 text-center text-zinc-400">当前无运行中的 Chromium / LSP / MCP / 后台子进程</div>
          ) : (
            <div className="divide-y divide-zinc-100 dark:divide-zinc-800/80">
              {metrics.subprocesses.map((proc) => {
                const key = `${proc.kind}:${proc.id}`;
                return (
                  <div key={key} className="px-4 py-2.5 flex flex-wrap items-center justify-between gap-3">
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
                        className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg border border-zinc-200 dark:border-zinc-700 text-zinc-700 dark:text-zinc-200 hover:border-zinc-400 font-medium disabled:opacity-40 shrink-0"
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
            <ScrollText className="w-4 h-4 text-zinc-500" />
            <span>运行日志</span>
          </span>
          <div className="flex flex-wrap items-center gap-2">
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
          {logState?.source !== 'live' ? (
            <LoadStatus label="诊断日志" state={logState} retry={loadAll} />
          ) : logs.length === 0 ? (
            <div className="p-6 text-center text-zinc-400 font-sans">暂无匹配日志</div>
          ) : (
            logs.map((log) => (
              <div key={log.id} className="px-4 py-2 flex flex-wrap items-start gap-2.5">
                <span
                  className={`px-1.5 py-0.5 rounded text-[10px] uppercase shrink-0 ${
                    log.level === 'error'
                      ? 'bg-zinc-200 font-bold text-zinc-900 dark:bg-zinc-700 dark:text-zinc-100'
                      : log.level === 'warn'
                        ? 'bg-zinc-100 font-semibold text-zinc-700 dark:bg-zinc-800 dark:text-zinc-200'
                        : 'bg-zinc-100 dark:bg-zinc-800 text-zinc-500'
                  }`}
                >
                  {log.level}
                </span>
                <span className="text-zinc-400 shrink-0">{new Date(log.timestamp).toLocaleTimeString()}</span>
                <span className="text-zinc-500 dark:text-zinc-400 min-w-0">[{log.module}]</span>
                <span className="text-zinc-700 dark:text-zinc-300 break-all">{log.message}</span>
              </div>
            ))
          )}
        </div>
      </section>
    </div>
  );
}

function V5DiagnosticsCard({ data, busy, reconcile }: {
  data: V5Diagnostics;
  busy: boolean;
  reconcile: () => Promise<void>;
}) {
  const { storage, goalPromises, evolutionInboxPending: pending, immunityCards: cards, compactionCheckpoints: checkpoints,
    pluginBindings: plugins, recentHookErrors: errors, unavailableTables } = data;
  const available = (table: string) => !unavailableTables.includes(table);
  const runs = available('runs') ? data.activeRuns : undefined;
  return (
    <section aria-label="V5 运行态诊断" className="min-w-0 max-w-full [overflow-wrap:anywhere] rounded-2xl border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 text-zinc-700 dark:text-zinc-300 divide-y divide-zinc-100 dark:divide-zinc-800 tabular-nums">
      <h3 className="px-4 py-3 font-semibold text-zinc-900 dark:text-zinc-100">V5 运行态诊断</h3>
      <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-3">
        <span>待整理进化建议 <strong>{available('evolution_inbox') ? pending : '不可用'}</strong></span>
        {available('evolution_inbox') && pending > 0 && (
          <button type="button" disabled={busy} onClick={() => void reconcile()}
            className="rounded-lg border border-zinc-300 px-3 py-1.5 hover:bg-zinc-100 dark:border-zinc-700 dark:hover:bg-zinc-800 disabled:opacity-50">
            {busy ? '正在整理并核实...' : '一键整理待审核建议'}
          </button>
        )}
      </div>
      {data.activeRuns && (
        <div className="space-y-2 px-4 py-3">
          <div className="flex flex-wrap items-baseline gap-x-4 gap-y-1">
            <span>活跃运行 <strong>{runs?.total ?? '不可用'}</strong></span>
            <span className={runs && runs.staleCount > 0 ? 'font-semibold text-zinc-900 dark:text-zinc-100' : undefined}>
              僵死运行 <strong>{runs?.staleCount ?? '不可用'}</strong>
            </span>
          </div>
          {runs && runs.staleRunIds.length > 0 && (
            <details>
              <summary className="cursor-pointer text-zinc-500 dark:text-zinc-400">查看僵死运行 ID</summary>
              <ul className="mt-1 min-w-0 space-y-1 break-all font-mono">
                {runs.staleRunIds.map(id => <li key={id}>{id}</li>)}
              </ul>
            </details>
          )}
        </div>
      )}
      <dl className="grid gap-3 px-4 py-3 sm:grid-cols-2">
        <div>
          <dt className="mb-1 text-zinc-500 dark:text-zinc-400">数据库与日志模式</dt>
          <dd>{storage ? `${storage.journalMode.toUpperCase()} / ${storage.estimatedBytes.toLocaleString()} 字节` : '不可用'}</dd>
        </div>
        <div>
          <dt className="mb-1 text-zinc-500 dark:text-zinc-400">持续承诺</dt>
          <dd>{goalPromises && available('goal_promises')
            ? `活跃 ${goalPromises.active} / 健康 ${goalPromises.healthy} / 降级 ${goalPromises.degraded}`
            : '不可用'}</dd>
        </div>
        <div>
          <dt className="mb-1 text-zinc-500 dark:text-zinc-400">免疫卡片</dt>
          <dd>{available('immunity_cards') ? `活跃 ${cards.active} / 候选 ${cards.candidate} / 已弃用 ${cards.deprecated}` : '不可用'}</dd>
        </div>
        <div>
          <dt className="mb-1 text-zinc-500 dark:text-zinc-400">压缩检查点</dt>
          <dd>{available('turns') ? `${checkpoints.count} 个 / 最大 ${checkpoints.maxBytes.toLocaleString()} 字节 / 共 ${checkpoints.totalBytes.toLocaleString()} 字节` : '不可用'}</dd>
        </div>
        <div className="sm:col-span-2">
          <dt className="mb-1 text-zinc-500 dark:text-zinc-400">插件覆盖与健康状态</dt>
          <dd>自定义覆盖 {available('plugin_bindings') ? plugins.systemOverrides : '不可用'} / 有降级记录的插件 {available('plugin_health_events') ? plugins.degradedPlugins : '不可用'}</dd>
        </div>
      </dl>
      {(data.warnings.length > 0 || unavailableTables.length > 0) && (
        <details className="min-w-0 space-y-2 px-4 py-3">
          <summary className="cursor-pointer">诊断提示</summary>
          {unavailableTables.length > 0 && <p>无法读取的数据表 {unavailableTables.join('、')}</p>}
          {data.warnings.map(warning => <p key={warning} className="leading-relaxed">{warning}</p>)}
        </details>
      )}
      <details className="px-4 py-3">
        <summary className="cursor-pointer">最近 Hook 错误 {available('ops_error_logs') ? errors.total : '不可用'}</summary>
        {errors.topFingerprints.map(group => (
          <div key={group.message} className="mt-2 space-y-1">
            <p className="break-all font-mono">{group.message}</p>
            <p className="text-zinc-500 dark:text-zinc-400">{group.count} 次 {group.latestAt && ` / 最近一次 ${new Date(group.latestAt).toLocaleString()}`}</p>
          </div>
        ))}
      </details>
    </section>
  );
}
