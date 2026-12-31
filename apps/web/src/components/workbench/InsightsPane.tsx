import { LoadStatus } from '../LoadStatus';
import { getDomain, type DomainState } from '../../services/httpClient';
import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  BookmarkCheck,
  Check,
  ChevronDown,
  ChevronRight,
  ClipboardCheck,
  GitBranch,
  List,
  ListChecks,
  PencilLine,
  Play,
  RotateCcw,
  Sparkles,
  X,
} from 'lucide-react';
import type { EvolutionInboxItem } from '@harness/api-contracts';
import {
  apiFetch,
  type AcceptanceContractView,
  type ChatSession,
  type ContextRecoveryReport,
  type PlanStep,
} from '../../api';
import { memoryApi } from '../../services/workbenchApi';
import { StepDependencyGraph, StepStatusIcon } from '../StepDependencyGraph';
import { RuntimeBranchPane } from '../RuntimeBranchPane';

const STATUS_LABEL: Record<PlanStep['status'], string> = {
  pending: '待执行',
  in_progress: '进行中',
  done: '已完成',
  failed: '失败',
  invalidated: '待重跑',
};

export function InsightsPane({
  session,
  branchRef,
  streaming,
  lastRecoveryReport,
  onRewriteStep,
  onRollbackStep,
  onOpenArtifactFile,
  onSessionMutated,
  onToast,
}: {
  session: ChatSession;
  branchRef?: (section: HTMLElement | null) => void;
  streaming: boolean;
  lastRecoveryReport: ContextRecoveryReport | null;
  onRewriteStep: (stepId: string, instruction: string, restoreCheckpoint: boolean) => Promise<void>;
  onRollbackStep: (stepId: string) => Promise<void>;
  onOpenArtifactFile: (relPath: string) => void;
  onSessionMutated: () => Promise<void>;
  onToast: (msg: string, err?: boolean) => void;
}) {
  const [planOpen, setPlanOpen] = useState(session.planSteps.length > 0);
  const [stepView, setStepView] = useState<'list' | 'graph'>('list');
  const [rewritingStepId, setRewritingStepId] = useState<string | null>(null);
  const [rewriteText, setRewriteText] = useState('');
  const [restoreUpstream, setRestoreUpstream] = useState(true);

  const [contractState, setContractState] = useState<DomainState>();
  const [contract, setContract] = useState<AcceptanceContractView | null>(null);
  const [inboxItems, setInboxItems] = useState<EvolutionInboxItem[]>([]);
  const [inboxSource, setInboxSource] = useState<DomainState>();
  const [inboxOpen, setInboxOpen] = useState(false);
  const [reconciling, setReconciling] = useState(false);
  const [advancedOpen, setAdvancedOpen] = useState(Boolean(session.activeBranchId));
  const [evolutionActivity, setEvolutionActivity] = useState<{
    autoActivatedCount?: number;
    suspendedCount?: number;
    pendingHumanApprovalCount?: number;
    decisions?: Array<{
      id: string;
      targetId: string;
      targetKind: string;
      action: string;
      reason: string;
      automated?: boolean;
      reversible?: boolean;
      revertedAt?: string | null;
      createdAt: string;
    }>;
  } | null>(null);

  const stepIndexMap = useMemo(
    () => new Map(session.planSteps.map((s, i) => [s.id, i + 1])),
    [session.planSteps],
  );

  const loadInsights = useCallback(async () => {
    const [contractRes, inboxRes, actRes] = await Promise.all([
      getDomain<{ contract: AcceptanceContractView | null }>(`/api/v2/sessions/${session.id}/contract`),
      memoryApi.listEvolutionInbox(session.workspaceDir),
      getDomain<{
        autoActivatedCount?: number;
        suspendedCount?: number;
        pendingHumanApprovalCount?: number;
        decisions?: Array<{
          id: string;
          targetId: string;
          targetKind: string;
          action: string;
          reason: string;
          automated?: boolean;
          reversible?: boolean;
          revertedAt?: string | null;
          createdAt: string;
        }>;
      }>('/api/v2/evolution/activity'),
    ]);
    setContractState(contractRes);
    setContract(contractRes.data?.contract ?? null);
    setInboxItems(inboxRes.data);
    setInboxSource(inboxRes);
    if (actRes.source === 'live' && actRes.data) {
      setEvolutionActivity(actRes.data);
    }
  }, [session.id, session.workspaceDir]);

  async function handleReconcileBacklog() {
    setReconciling(true);
    try {
      await apiFetch('/api/v2/evolution/reconcile', { method: 'POST', body: JSON.stringify({}) });
      onToast('已完成自主学习队列整理与去重');
      await loadInsights();
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), true);
    } finally {
      setReconciling(false);
    }
  }

  async function handleUndoDecision(decisionId: string) {
    try {
      await apiFetch(`/api/v2/evolution/decisions/${encodeURIComponent(decisionId)}/undo`, { method: 'POST' });
      onToast('已撤销该条自动学习记录');
      await loadInsights();
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), true);
    }
  }

  useEffect(() => {
    void loadInsights();
  }, [loadInsights, session.updatedAt]);

  useEffect(() => {
    if (session.planSteps.length > 0) setPlanOpen(true);
  }, [session.planSteps.length]);

  useEffect(() => {
    if (session.activeBranchId || branchRef) setAdvancedOpen(true);
  }, [session.activeBranchId, branchRef]);

  async function handleInboxDecision(id: string, action: 'accept' | 'dismiss') {
    try {
      await memoryApi.decideInboxItem(id, { action });
      onToast(action === 'accept' ? '已采纳并转正至工作区经验库' : '已忽略该沉淀建议');
      await loadInsights();
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), true);
    }
  }

  const pendingInbox = inboxItems.filter((item) => item.status === 'pending');

  return (
    <div className="flex-1 overflow-y-auto p-3 space-y-3">
      {/* 1. Plan Steps & DAG Selective Recovery (Preserves 100% of old Steps tab) */}
      <section className="rounded-xl border border-zinc-200/80 dark:border-zinc-800 bg-white dark:bg-[#16161a] overflow-hidden">
        <button
          type="button"
          onClick={() => setPlanOpen((v) => !v)}
          className="w-full px-3 py-2.5 flex items-center justify-between text-xs font-semibold hover:bg-zinc-50 dark:hover:bg-zinc-900/50 transition"
        >
          <span className="inline-flex items-center gap-1.5">
            {planOpen ? <ChevronDown className="w-3.5 h-3.5 text-zinc-400" /> : <ChevronRight className="w-3.5 h-3.5 text-zinc-400" />}
            <ListChecks className="w-3.5 h-3.5 text-zinc-500" />
            <span>任务计划</span>
          </span>
          <span className="text-[11px] font-normal tabular-nums text-zinc-400">
            {session.planSteps.filter((s) => s.status === 'done').length}/{session.planSteps.length}
          </span>
        </button>

        {planOpen && (
          <div className="px-3 pb-3 pt-1 border-t border-zinc-100 dark:border-zinc-800/80 space-y-2.5">
            {session.planSteps.length === 0 ? (
              <div className="text-[11px] text-zinc-400 py-2">暂无计划步骤</div>
            ) : (
              <>
                <div className="flex items-center justify-end gap-1">
                  <button
                    type="button"
                    onClick={() => setStepView('list')}
                    className={`inline-flex items-center gap-1 px-2 py-0.5 rounded text-[11px] ${
                      stepView === 'list'
                        ? 'bg-zinc-900 text-white dark:bg-zinc-100 dark:text-zinc-900'
                        : 'text-zinc-500 hover:bg-zinc-100 dark:hover:bg-zinc-800'
                    }`}
                  >
                    <List className="w-3 h-3" />
                    列表
                  </button>
                  <button
                    type="button"
                    onClick={() => setStepView('graph')}
                    className={`inline-flex items-center gap-1 px-2 py-0.5 rounded text-[11px] ${
                      stepView === 'graph'
                        ? 'bg-zinc-900 text-white dark:bg-zinc-100 dark:text-zinc-900'
                        : 'text-zinc-500 hover:bg-zinc-100 dark:hover:bg-zinc-800'
                    }`}
                  >
                    <GitBranch className="w-3 h-3" />
                    依赖图
                  </button>
                </div>

                {stepView === 'graph' ? (
                  <StepDependencyGraph
                    steps={session.planSteps}
                    selectedStepId={rewritingStepId}
                    onSelectStep={(id) => setRewritingStepId((prev) => (prev === id ? null : id))}
                  />
                ) : (
                  <div className="space-y-2">
                    {session.planSteps.map((step, idx) => {
                      const deps = (step.dependsOn ?? []).filter((d) => stepIndexMap.has(d));
                      const isEditing = rewritingStepId === step.id;
                      return (
                        <div
                          key={step.id}
                          className="rounded-lg border border-zinc-200/80 dark:border-zinc-800 bg-zinc-50/60 dark:bg-zinc-900/50 p-2.5 text-xs space-y-1.5"
                        >
                          <div className="flex items-start gap-2">
                            <div className="mt-0.5">
                              <StepStatusIcon status={step.status} />
                            </div>
                            <div className="min-w-0 flex-1 space-y-1">
                              <div className="flex items-center justify-between gap-2">
                                <span className="font-medium text-zinc-800 dark:text-zinc-100">
                                  {idx + 1}. {step.title}
                                </span>
                                <span className="text-[10px] px-1.5 py-0.5 rounded-full bg-zinc-200/70 dark:bg-zinc-800 text-zinc-600 dark:text-zinc-300 shrink-0">
                                  {STATUS_LABEL[step.status]}
                                </span>
                              </div>
                              {step.summary && step.status === 'done' && (
                                <p className="text-[11px] text-emerald-700 dark:text-emerald-300">{step.summary}</p>
                              )}
                              <div className="flex flex-wrap items-center gap-1.5">
                                {step.checkpointId && (
                                  <span className="inline-flex items-center gap-0.5 text-[10px] px-1.5 py-0.5 rounded bg-emerald-500/10 text-emerald-700 dark:text-emerald-300">
                                    <BookmarkCheck className="w-3 h-3" />
                                    检查点
                                  </span>
                                )}
                                {deps.length > 0 && (
                                  <span className="text-[10px] font-mono text-zinc-400">
                                    依赖 {deps.map((d) => `#${stepIndexMap.get(d)}`).join(', ')}
                                  </span>
                                )}
                              </div>
                            </div>
                          </div>

                          {isEditing ? (
                            <div className="pt-1.5 border-t border-zinc-200/70 dark:border-zinc-800 space-y-1.5">
                              <textarea
                                value={rewriteText}
                                onChange={(e) => setRewriteText(e.target.value)}
                                rows={2}
                                placeholder="输入对该步的局部修订要求..."
                                className="w-full rounded-lg border border-zinc-200 dark:border-zinc-700 bg-white dark:bg-zinc-950 p-2 text-xs resize-none"
                              />
                              <label className="flex items-center gap-1.5 text-[11px] text-zinc-500">
                                <input
                                  type="checkbox"
                                  checked={restoreUpstream}
                                  onChange={(e) => setRestoreUpstream(e.target.checked)}
                                />
                                恢复上游检查点并保留独立步骤
                              </label>
                              <div className="flex justify-end gap-1.5">
                                <button
                                  type="button"
                                  onClick={() => setRewritingStepId(null)}
                                  className="px-2 py-1 text-[11px] text-zinc-500"
                                >
                                  取消
                                </button>
                                <button
                                  type="button"
                                  disabled={streaming}
                                  onClick={() => {
                                    const txt = rewriteText.trim();
                                    setRewritingStepId(null);
                                    setRewriteText('');
                                    void onRewriteStep(step.id, txt, restoreUpstream);
                                  }}
                                  className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md bg-zinc-900 dark:bg-zinc-100 text-white dark:text-zinc-900 text-[11px]"
                                >
                                  <Play className="w-3 h-3" />
                                  局部重跑
                                </button>
                              </div>
                            </div>
                          ) : (
                            <div className="flex items-center justify-end gap-1.5 pt-1 border-t border-zinc-200/50 dark:border-zinc-800/60">
                              {step.checkpointId && (
                                <button
                                  type="button"
                                  disabled={streaming}
                                  onClick={() => void onRollbackStep(step.id)}
                                  className="inline-flex items-center gap-1 px-2 py-0.5 rounded text-[11px] text-zinc-500 hover:bg-zinc-200/60 dark:hover:bg-zinc-800 disabled:opacity-40"
                                >
                                  <RotateCcw className="w-3 h-3" />
                                  回滚
                                </button>
                              )}
                              <button
                                type="button"
                                disabled={streaming}
                                onClick={() => {
                                  setRewritingStepId(step.id);
                                  setRewriteText('');
                                }}
                                className="inline-flex items-center gap-1 px-2 py-0.5 rounded text-[11px] text-zinc-700 dark:text-zinc-200 hover:bg-zinc-200/70 dark:hover:bg-zinc-800 disabled:opacity-40"
                              >
                                <PencilLine className="w-3 h-3" />
                                重写
                              </button>
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}
              </>
            )}
          </div>
        )}
      </section>

      {/* 2. Acceptance Criteria Summary (Only shown when configured or failed to load) */}
      {(contract || (contractState && contractState.source !== 'live')) && (
        <section className="rounded-xl border border-zinc-200/80 dark:border-zinc-800 bg-white dark:bg-[#16161a] p-3 space-y-2 text-xs">
          <div className="flex items-center justify-between">
            <span className="inline-flex items-center gap-1.5 font-semibold">
              <ClipboardCheck className="w-3.5 h-3.5 text-zinc-500" />
              <span>验收条件</span>
            </span>
            {contract && (
              <span
                className={`text-[10px] px-2 py-0.5 rounded-full font-medium ${
                  contract.status === 'satisfied'
                    ? 'bg-emerald-500/12 text-emerald-700 dark:text-emerald-300'
                    : contract.status === 'violated'
                      ? 'bg-rose-500/12 text-rose-700 dark:text-rose-300'
                      : 'bg-zinc-200/80 dark:bg-zinc-800 text-zinc-600 dark:text-zinc-300'
                }`}
              >
                {contract.status === 'satisfied' ? '已通过' : contract.status === 'violated' ? '未满足' : '生效中'}
              </span>
            )}
          </div>
          {contractState?.source !== 'live' ? (
            <LoadStatus label="验收条件" state={contractState} retry={loadInsights} />
          ) : contract ? (
            <div className="space-y-1 text-[11px] text-zinc-600 dark:text-zinc-300">
              <div className="font-medium text-zinc-800 dark:text-zinc-100">{contract.goal}</div>
              {contract.requiredFiles.length > 0 && (
                <div>文件: {contract.requiredFiles.join(', ')}</div>
              )}
              {contract.verificationCommands.length > 0 && (
                <div className="font-mono text-[10px] text-zinc-500">
                  命令: {contract.verificationCommands.join(' | ')}
                </div>
              )}
              {contract.browserCheck && (
                <div className="text-zinc-700 dark:text-zinc-300">
                  页面: {contract.browserCheck.url} ({contract.browserCheck.expected.length} 项)
                </div>
              )}
            </div>
          ) : null}
        </section>
      )}

      {/* 3. Calm Autonomous Learning & Experience Summary */}
      <section className="rounded-xl border border-zinc-200/80 dark:border-zinc-800 bg-white dark:bg-[#16161a] overflow-hidden">
        <button
          type="button"
          onClick={() => setInboxOpen((v) => !v)}
          className="w-full px-3 py-2.5 flex items-center justify-between text-xs font-semibold hover:bg-zinc-50 dark:hover:bg-zinc-900/50 transition"
        >
          <span className="inline-flex items-center gap-1.5">
            {inboxOpen ? <ChevronDown className="w-3.5 h-3.5 text-zinc-400" /> : <ChevronRight className="w-3.5 h-3.5 text-zinc-400" />}
            <Sparkles className="w-3.5 h-3.5 text-zinc-500" />
            <span>自主学习记录</span>
          </span>
          <span className="inline-flex items-center gap-1.5 text-[11px] font-normal tabular-nums text-zinc-400">
            {evolutionActivity?.autoActivatedCount ? (
              <span>已生效 {evolutionActivity.autoActivatedCount}</span>
            ) : null}
            {pendingInbox.length > 0 ? <span>待确认 {pendingInbox.length}</span> : <span>自动维护中</span>}
          </span>
        </button>

        {inboxOpen && (
          <div className="px-3 pb-3 pt-2 border-t border-zinc-100 dark:border-zinc-800/80 space-y-2.5">
            <div className="flex items-center justify-between gap-2 text-[11px] text-zinc-500 dark:text-zinc-400">
              <span>低风险避坑经验由 Agent 自动沉淀与淘汰，高风险脚本需你确认。</span>
              {pendingInbox.length > 0 && (
                <button
                  type="button"
                  disabled={reconciling}
                  onClick={() => void handleReconcileBacklog()}
                  className="shrink-0 px-2 py-0.5 rounded-md border border-zinc-200 dark:border-zinc-700 text-zinc-700 dark:text-zinc-200 hover:bg-zinc-100 dark:hover:bg-zinc-800 disabled:opacity-40 transition"
                >
                  {reconciling ? '整理中...' : '一键整理'}
                </button>
              )}
            </div>

            {evolutionActivity?.decisions && evolutionActivity.decisions.length > 0 && (
              <div className="space-y-1.5">
                {evolutionActivity.decisions.slice(0, 5).map((dec) => (
                  <div
                    key={dec.id}
                    className="flex items-center justify-between gap-2 rounded-lg border border-zinc-200/70 dark:border-zinc-800 bg-zinc-50/70 dark:bg-zinc-900/50 px-2.5 py-1.5 text-[11px]"
                  >
                    <div className="min-w-0">
                      <div className="text-zinc-700 dark:text-zinc-200 truncate">{dec.reason}</div>
                      <div className="text-[10px] text-zinc-400 font-mono">
                        {dec.action} ({dec.targetKind})
                      </div>
                    </div>
                    {dec.reversible && !dec.revertedAt && (
                      <button
                        type="button"
                        onClick={() => void handleUndoDecision(dec.id)}
                        className="shrink-0 px-1.5 py-0.5 rounded text-[10px] text-zinc-500 hover:text-zinc-900 dark:hover:text-zinc-100 hover:bg-zinc-200/60 dark:hover:bg-zinc-800"
                      >
                        撤销
                      </button>
                    )}
                  </div>
                ))}
              </div>
            )}

            {inboxSource?.source !== 'live' ? (
              <LoadStatus label="学习队列" state={inboxSource} retry={loadInsights} />
            ) : pendingInbox.length === 0 ? (
              <div className="text-[11px] text-zinc-400 py-1">当前无需人工干预的学习项</div>
            ) : (
              pendingInbox.slice(0, 8).map((item) => (
                <div
                  key={item.id}
                  className="rounded-lg border border-zinc-200/80 dark:border-zinc-800 bg-zinc-50/70 dark:bg-zinc-900/50 p-2.5 text-xs space-y-1.5"
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-medium text-zinc-800 dark:text-zinc-100">{item.title}</span>
                    <span className="text-[10px] px-1.5 py-0.5 rounded bg-zinc-200/80 dark:bg-zinc-800 text-zinc-500 shrink-0">
                      {item.kind}
                    </span>
                  </div>
                  <p className="text-[11px] text-zinc-600 dark:text-zinc-300 leading-relaxed">{item.summary}</p>
                  <div className="flex items-center justify-between pt-1">
                    <span className="text-[10px] text-zinc-400 tabular-nums">
                      置信度 {Math.round(item.confidence * 100)}%
                      {item.estimatedTokenSavings ? ` / 预计省 ${item.estimatedTokenSavings} tok` : ''}
                    </span>
                    <div className="flex items-center gap-1">
                      <button
                        type="button"
                        onClick={() => void handleInboxDecision(item.id, 'dismiss')}
                        className="p-1 rounded text-zinc-400 hover:text-zinc-800 dark:hover:text-zinc-100"
                        title="忽略"
                      >
                        <X className="w-3.5 h-3.5" />
                      </button>
                      <button
                        type="button"
                        onClick={() => void handleInboxDecision(item.id, 'accept')}
                        className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-zinc-900 hover:bg-zinc-800 dark:bg-zinc-100 dark:hover:bg-zinc-200 text-white dark:text-zinc-900 text-[11px] font-medium"
                      >
                        <Check className="w-3 h-3" />
                        采纳
                      </button>
                    </div>
                  </div>
                </div>
              ))
            )}
          </div>
        )}
      </section>

      {/* 4. Progressive-Disclosure Accordion for Advanced Evolution & Runtime Diagnostics */}
      <section className="rounded-xl border border-zinc-200/80 dark:border-zinc-800 bg-white dark:bg-[#16161a] overflow-hidden">
        <button
          type="button"
          onClick={() => setAdvancedOpen((v) => !v)}
          className="w-full px-3 py-2.5 flex items-center justify-between text-xs font-semibold hover:bg-zinc-50 dark:hover:bg-zinc-900/50 transition"
        >
          <span className="inline-flex items-center gap-1.5">
            {advancedOpen ? <ChevronDown className="w-3.5 h-3.5 text-zinc-400" /> : <ChevronRight className="w-3.5 h-3.5 text-zinc-400" />}
            <GitBranch className="w-3.5 h-3.5 text-zinc-500" />
            <span>分支与运行诊断</span>
          </span>
        </button>

        {advancedOpen && (
          <div className="border-t border-zinc-100 dark:border-zinc-800/80">
            <RuntimeBranchPane
              key={session.id}
              branchRef={branchRef}
              session={session}
              streaming={streaming}
              lastRecoveryReport={lastRecoveryReport}
              onOpenArtifactFile={onOpenArtifactFile}
              onSessionMutated={onSessionMutated}
              onToast={onToast}
            />
          </div>
        )}
      </section>
    </div>
  );
}
