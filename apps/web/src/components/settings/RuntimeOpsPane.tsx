import { useCallback, useEffect, useState } from 'react';
import {
  Activity,
  CheckCircle2,
  Copy,
  Cpu,
  ChartColumn,
  Layers,
  RefreshCw,
  RotateCcw,
  ScrollText,
  ShieldCheck,
  Sparkles,
  Terminal,
} from 'lucide-react';
import type { RuntimeLogEntry, RuntimeOpsMetrics, SubprocessKind } from '@harness/api-contracts';
import {
  approvalSettingsApi,
  opsApi,
  runtimeStrategiesApi,
  type ApprovalSettingsView,
  type DataSourceKind,
  type RuntimeStrategiesSnapshot,
} from '../../services/platformApi';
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
  const [runtimeStrategies, setRuntimeStrategies] = useState<RuntimeStrategiesSnapshot | null>(null);
  const [switchingStrategy, setSwitchingStrategy] = useState<string | null>(null);
  const [approvalSettings, setApprovalSettings] = useState<ApprovalSettingsView | null>(null);
  const [savingApproval, setSavingApproval] = useState(false);

  const loadAll = useCallback(async () => {
    setLoading(true);
    try {
      const [mRes, lRes, rsRes, apRes] = await Promise.all([
        opsApi.getMetrics(),
        opsApi.getLogs(levelFilter, moduleFilter),
        runtimeStrategiesApi.list().catch(() => ({ data: null, source: 'unavailable' as DataSourceKind })),
        approvalSettingsApi.get().catch(() => ({ data: null, source: 'unavailable' as DataSourceKind })),
      ]);
      setSource(mRes.source);
      setMetrics(mRes.data);
      setLogs(lRes.data);
      setRuntimeStrategies(rsRes.data);
      setApprovalSettings(apRes.data);
    } finally {
      setLoading(false);
    }
  }, [contractMock, levelFilter, moduleFilter]);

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

  if (source === 'unavailable') {
    return (
      <div className="rounded-2xl border border-dashed border-zinc-200 dark:border-zinc-800 p-10 text-center space-y-3">
        <Activity className="w-8 h-8 text-zinc-300 dark:text-zinc-700 mx-auto" />
        <div className="text-sm font-medium text-zinc-700 dark:text-zinc-200">
          暂时无法获取运行数据
        </div>
        <p className="text-xs text-zinc-500 max-w-md mx-auto leading-relaxed">
          请检查服务连接，或使用预览数据查看模型用量、缓存命中率、子进程状态和诊断日志。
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
            模型用量与运行监控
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

      {approvalSettings && (
        <section className="rounded-2xl border border-zinc-200/90 dark:border-zinc-800 bg-white dark:bg-[#16161a] px-4 py-3 flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-start gap-2.5 min-w-0">
            <ShieldCheck className="w-4 h-4 text-emerald-500 mt-0.5 shrink-0" />
            <div className="space-y-0.5">
              <div className="font-semibold text-zinc-900 dark:text-zinc-100">
                完全免审模式保护密钥库与数据库
              </div>
              <div className="text-[11px] text-zinc-500">
                开启时，「完全免审」放行一切常规读写与命令，仅对 O-Agent 自身的 .master.key 与 harness.db 询问确认。
              </div>
            </div>
          </div>
          <button
            type="button"
            disabled={savingApproval}
            onClick={() => void handleToggleVaultProtection()}
            className={`px-3 py-1.5 rounded-xl text-xs font-medium border transition shrink-0 disabled:opacity-40 ${
              approvalSettings.protectVaultFiles
                ? 'border-emerald-300 dark:border-emerald-800 bg-emerald-50 dark:bg-emerald-950/30 text-emerald-700 dark:text-emerald-300'
                : 'border-amber-300 dark:border-amber-800 bg-amber-50 dark:bg-amber-950/30 text-amber-700 dark:text-amber-300'
            }`}
          >
            {approvalSettings.protectVaultFiles ? '已开启保护' : '已关闭（零拦截）'}
          </button>
        </section>
      )}

      {runtimeStrategies && runtimeStrategies.strategies.length > 0 && (
        <section className="rounded-2xl border border-zinc-200/90 dark:border-zinc-800 bg-white dark:bg-[#16161a] overflow-hidden">
          <div className="px-4 py-3 border-b border-zinc-100 dark:border-zinc-800 flex flex-wrap items-center justify-between gap-2">
            <span className="inline-flex items-center gap-2 font-semibold">
              <Layers className="w-4 h-4 text-indigo-500" />
              <span>可插拔运行时引擎策略 ({runtimeStrategies.strategies.length})</span>
            </span>
            <span className="text-[11px] text-zinc-500">
              在「工具与插件」启用 Codex CLI Worker 插件后，将自动热挂载 external-codex-cli 策略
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
                        <span className="px-1.5 py-0.5 rounded bg-sky-500/12 text-sky-700 dark:text-sky-300 text-[10px]">
                          流式输出
                        </span>
                      )}
                      {strategy.capabilities?.parallelNodes && (
                        <span className="px-1.5 py-0.5 rounded bg-violet-500/12 text-violet-700 dark:text-violet-300 text-[10px]">
                          DAG 并行图
                        </span>
                      )}
                      {strategy.capabilities?.externalWorker && (
                        <span className="px-1.5 py-0.5 rounded bg-amber-500/15 text-amber-700 dark:text-amber-300 text-[10px]">
                          外部工作节点
                        </span>
                      )}
                    </div>
                    <p className="text-[11px] text-zinc-500 leading-relaxed">{strategy.description}</p>
                  </div>
                  {active ? (
                    <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full bg-emerald-500/12 text-emerald-700 dark:text-emerald-300 font-medium shrink-0">
                      <CheckCircle2 className="w-3.5 h-3.5" />
                      当前默认
                    </span>
                  ) : (
                    <button
                      type="button"
                      disabled={switchingStrategy === strategy.id}
                      onClick={() => void handleSelectStrategy(strategy.id)}
                      className="px-3 py-1 rounded-lg border border-zinc-200 dark:border-zinc-700 text-zinc-700 dark:text-zinc-200 hover:border-indigo-400 font-medium disabled:opacity-40 shrink-0"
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
                  <div className="flex flex-wrap justify-between gap-1 text-emerald-700 dark:text-emerald-400">
                    <span>Prompt Cache 命中 {metrics[`cachedPromptTokens${period}`].toLocaleString()}</span>
                    <span className="font-semibold">{(rate * 100).toFixed(1)}%</span>
                  </div>
                  <div aria-hidden="true" className="h-1.5 overflow-hidden rounded-full bg-zinc-100 dark:bg-zinc-800">
                    <div className="h-full bg-emerald-500" style={{ width: `${rate * 100}%` }} />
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
            <ChartColumn className="w-4 h-4 text-emerald-500" />
            <h3 className="font-semibold">近 7 天模型用量</h3>
            <span className="text-zinc-500 dark:text-zinc-400">命中率 = 缓存命中 Token ÷ 输入 Token</span>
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
                      <td className="px-3 font-semibold text-emerald-700 dark:text-emerald-400">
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
