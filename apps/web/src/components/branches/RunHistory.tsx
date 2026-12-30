import { formatTokens } from './formatTokens';
import { LoadStatus } from '../LoadStatus';
import { CheckCircle2, XCircle, Sparkles, FileCode2 } from 'lucide-react';
import {
  effortNames, type ContextRecoveryReport, type RunArtifactView, type RunRecordView, type RunStatus,
  type ToolInvocationView, type VerificationReportView,
} from '../../api';
import type { BranchSources, RecoveryView } from './types';

const RUN_STATUS_META: Record<
  RunStatus,
  { label: string; badgeClass: string }
> = {
  created: { label: '已创建', badgeClass: 'bg-zinc-100 dark:bg-zinc-800 text-zinc-600 dark:text-zinc-300' },
  queued: { label: '排队中', badgeClass: 'bg-zinc-100 dark:bg-zinc-800 text-zinc-600 dark:text-zinc-300' },
  running: { label: '运行中', badgeClass: 'bg-zinc-900/10 text-zinc-900 dark:bg-zinc-100/15 dark:text-zinc-100' },
  waiting_approval: { label: '待确认', badgeClass: 'bg-amber-500/12 text-amber-700 dark:text-amber-300' },
  waiting_user: { label: '待回复', badgeClass: 'bg-zinc-900/10 text-zinc-700 dark:bg-zinc-100/15 dark:text-zinc-200' },
  paused: { label: '已暂停', badgeClass: 'bg-amber-500/12 text-amber-700 dark:text-amber-300' },
  verifying: { label: '验证中', badgeClass: 'bg-zinc-900/10 text-zinc-700 dark:bg-zinc-100/15 dark:text-zinc-200' },
  completed: { label: '已完成', badgeClass: 'bg-emerald-500/12 text-emerald-700 dark:text-emerald-300' },
  budget_exhausted: { label: '已暂停', badgeClass: 'bg-amber-500/12 text-amber-700 dark:text-amber-300' },
  needs_reconciliation: { label: '待核实', badgeClass: 'bg-amber-500/12 text-amber-700 dark:text-amber-300' },
  interrupted: { label: '已中断', badgeClass: 'bg-amber-500/12 text-amber-700 dark:text-amber-300' },
  failed: { label: '失败', badgeClass: 'bg-rose-500/12 text-rose-700 dark:text-rose-300' },
  cancelled: { label: '已取消', badgeClass: 'bg-zinc-200/80 dark:bg-zinc-800 text-zinc-500' },
};

export function RunHistory({
  runs, latestInvocations, latestVerifications, artifacts, recovery, lastRecoveryReport,
  onOpenArtifactFile, sources, loadAll,
}: {
  runs: RunRecordView[];
  latestInvocations: ToolInvocationView[];
  latestVerifications: VerificationReportView[];
  artifacts: RunArtifactView[];
  recovery: RecoveryView | null;
  lastRecoveryReport: ContextRecoveryReport | null;
  onOpenArtifactFile: (relPath: string) => void;
  sources: BranchSources;
  loadAll: () => Promise<void>;
}) {
  const latestRun = runs[0] ?? null;
  const latestVerification = latestVerifications[0] ?? null;

  return (
    <>
      {lastRecoveryReport && (
        <section className="rounded-xl bg-emerald-50/70 dark:bg-emerald-950/25 border border-emerald-200/80 dark:border-emerald-900/60 p-3 space-y-1.5 text-xs">
          <div className="flex items-center justify-between">
            <span className="inline-flex items-center gap-1.5 font-medium text-emerald-800 dark:text-emerald-200">
              <Sparkles className="w-3.5 h-3.5" />
              局部联合恢复已生效
            </span>
            <span className="font-mono text-[10px] text-emerald-700 dark:text-emerald-300">
              节省 {formatTokens(lastRecoveryReport.savedTokens)} tokens
            </span>
          </div>
          <div className="text-[11px] text-emerald-800/80 dark:text-emerald-300/80 leading-relaxed">
            已裁剪 {lastRecoveryReport.prunedTurns} 轮失效轨迹，保留 {lastRecoveryReport.preservedStepIds.length} 个独立步骤与{' '}
            {lastRecoveryReport.preservedFiles.length} 个有效文件产物（{formatTokens(lastRecoveryReport.beforeEstimatedTokens)} →{' '}
            {formatTokens(lastRecoveryReport.afterEstimatedTokens)} tokens）。
          </div>
        </section>
      )}

      {/* 3. Durable Run Trajectory & Verification */}
      <section className="rounded-xl bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 p-3 space-y-2.5 text-xs">
        <div className="flex items-center justify-between">
          <span className="font-medium text-zinc-800 dark:text-zinc-100">持久化运行与验证</span>
          {latestRun && (
            <span
              className={`text-[10px] px-1.5 py-0.5 rounded-full font-medium ${
                RUN_STATUS_META[latestRun.status]?.badgeClass ?? 'bg-zinc-100 text-zinc-600'
              }`}
            >
              {RUN_STATUS_META[latestRun.status]?.label ?? latestRun.status}
            </span>
          )}
        </div>

        {latestRun?.generation && <details className="text-[11px] text-zinc-500 mb-2">
          <summary className="cursor-pointer">运行配置 / {latestRun.generation.id.slice(-10)} / 引用知识 {latestRun.generation.knowledge.length} 条</summary>
          <p className="mt-1 break-words">{latestRun.generation.model} / {latestRun.generation.plugins.join(' / ')}</p>
          {latestRun.generation.knowledge.map(k => <p key={k.id}>{k.id} / v{k.version}</p>)}
        </details>}
        {recovery && recovery.runId === latestRun?.id && <p className="mb-2 text-xs text-amber-700 dark:text-amber-300">
          恢复建议 / {({ repair: '局部修复', retry: '检查后重试', trim: '缩短失败日志', review: '人工复核' })[recovery.action]}
          {' / '}影响 {recovery.impactedSteps} 步{recovery.action !== 'review' && recovery.costs.length ? ' / 预计 ' + recovery.costs[0].expectedTokens + ' tokens' : ''}
        </p>}
        {sources.runs?.source !== 'live' ? (
          <LoadStatus label="运行记录" state={sources.runs} retry={loadAll} />
        ) : !latestRun ? (
          <div className="text-[11px] text-zinc-400 py-2">暂无持久化运行记录</div>
        ) : (
          <div className="space-y-2">
            <div className="grid grid-cols-3 gap-1.5 text-center">
              <div className="rounded-lg bg-zinc-50 dark:bg-zinc-950 p-1.5 border border-zinc-100 dark:border-zinc-800/80">
                <div className="text-[10px] text-zinc-400">步数 / 调用</div>
                <div className="font-mono text-xs font-medium text-zinc-800 dark:text-zinc-200">
                  {latestRun.usage?.steps ?? 0} / {latestInvocations.length}
                </div>
              </div>
              <div className="rounded-lg bg-zinc-50 dark:bg-zinc-950 p-1.5 border border-zinc-100 dark:border-zinc-800/80">
                <div className="text-[10px] text-zinc-400">总 Token</div>
                <div className="font-mono text-xs font-medium text-zinc-800 dark:text-zinc-200">
                  {formatTokens(latestRun.usage?.totalTokens ?? 0)}
                </div>
              </div>
              <div className="rounded-lg bg-zinc-50 dark:bg-zinc-950 p-1.5 border border-zinc-100 dark:border-zinc-800/80">
                <div className="text-[10px] text-zinc-400">缓存命中率</div>
                <div className="font-mono text-xs font-medium text-emerald-600 dark:text-emerald-400">
                  {latestRun.usage?.promptTokens
                    ? ((latestRun.usage.cachedPromptTokens ?? 0) / latestRun.usage.promptTokens * 100).toFixed(1)
                    : '0'}%
                </div>
              </div>
            </div>

            <div className="flex flex-wrap gap-x-3 text-[11px] text-zinc-500 dark:text-zinc-400 tabular-nums">
              <span>输入 {(latestRun.usage?.promptTokens ?? 0).toLocaleString()}</span>
              <span>其中缓存命中 {(latestRun.usage?.cachedPromptTokens ?? 0).toLocaleString()}</span>
              <span>输出 {(latestRun.usage?.completionTokens ?? 0).toLocaleString()}</span>
            </div>
            {latestRun.usage?.reasoningDecision && (
              <div className="text-[11px] text-zinc-500 dark:text-zinc-400">
                最近自动思考 / {effortNames[latestRun.usage.reasoningDecision.effort] ?? latestRun.usage.reasoningDecision.effort} / {latestRun.usage.reasoningDecision.reason}
              </div>
            )}
            {latestRun.stopReason && (
              <div className="text-[11px] text-zinc-500 dark:text-zinc-400 bg-zinc-50 dark:bg-zinc-950 rounded-lg px-2 py-1.5">
                终止说明：{latestRun.stopReason}
              </div>
            )}

            {latestVerification && (
              <div
                className={`rounded-lg p-2 border space-y-1 ${
                  latestVerification.status === 'passed'
                    ? 'bg-emerald-50/60 dark:bg-emerald-950/20 border-emerald-200/70 dark:border-emerald-900/50'
                    : latestVerification.status === 'failed'
                      ? 'bg-rose-50/70 dark:bg-rose-950/25 border-rose-200/70 dark:border-rose-900/50'
                      : 'bg-amber-50/60 dark:bg-amber-950/20 border-amber-200/70 dark:border-amber-900/50'
                }`}
              >
                <div className="flex items-center gap-1.5 font-medium text-[11px]">
                  {latestVerification.status === 'passed' ? (
                    <CheckCircle2 className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400" />
                  ) : (
                    <XCircle className="w-3.5 h-3.5 text-rose-600 dark:text-rose-400" />
                  )}
                  <span
                    className={
                      latestVerification.status === 'passed'
                        ? 'text-emerald-800 dark:text-emerald-200'
                        : latestVerification.status === 'failed'
                          ? 'text-rose-800 dark:text-rose-200'
                          : 'text-amber-800 dark:text-amber-200'
                    }
                  >
                    交付验证：{latestVerification.summary}
                  </span>
                </div>
                {latestVerification.checks.map((chk, idx) => (
                  <div
                    key={`${chk.id || chk.name}-${idx}`}
                    className="flex items-center justify-between gap-2 text-[10px] text-zinc-600 dark:text-zinc-400 pl-5"
                  >
                    <span className="truncate">{chk.name}</span>
                    <span className={chk.passed ? 'text-emerald-600' : 'text-rose-600'}>
                      {chk.passed ? '通过' : '失败'}
                    </span>
                  </div>
                ))}
              </div>
            )}

            {artifacts.length > 0 && (
              <div className="pt-1.5 border-t border-zinc-100 dark:border-zinc-800 space-y-1">
                <div className="text-[10px] font-medium text-zinc-400">
                  溢写产物（.o-artifacts，共 {artifacts.length} 个，点击预览）
                </div>
                <div className="max-h-44 overflow-y-auto space-y-1">
                {artifacts.map((art) => (
                  <button
                    key={art.id}
                    type="button"
                    onClick={() => onOpenArtifactFile(art.relPath)}
                    className="w-full text-left flex items-center justify-between gap-2 px-2 py-1 rounded-lg bg-zinc-50 dark:bg-zinc-950 hover:bg-zinc-100 dark:hover:bg-zinc-800 transition text-[11px]"
                  >
                    <span className="inline-flex items-center gap-1.5 truncate text-zinc-700 dark:text-zinc-300">
                      <FileCode2 className="w-3 h-3 text-zinc-500 shrink-0" />
                      <span className="truncate">{art.name}</span>
                    </span>
                    <span className="font-mono text-[10px] text-zinc-400 shrink-0">
                      {art.bytes < 1024 ? `${art.bytes}B` : `${(art.bytes / 1024).toFixed(1)}K`}
                    </span>
                  </button>
                ))}
                </div>
              </div>
            )}
          </div>
        )}
      </section>
    </>
  );
}
