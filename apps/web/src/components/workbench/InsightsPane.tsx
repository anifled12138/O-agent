import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  BookmarkCheck,
  Check,
  ChevronDown,
  ChevronRight,
  ClipboardCheck,
  GitBranch,
  Inbox,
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
import { memoryApi, type DataSourceKind } from '../../services/workbenchApi';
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
  contractMock,
  onToggleContractMock,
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
  contractMock: boolean;
  onToggleContractMock: () => void;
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

  const [contract, setContract] = useState<AcceptanceContractView | null>(null);
  const [inboxItems, setInboxItems] = useState<EvolutionInboxItem[]>([]);
  const [inboxSource, setInboxSource] = useState<DataSourceKind>('unavailable');
  const [inboxOpen, setInboxOpen] = useState(true);
  const [advancedOpen, setAdvancedOpen] = useState(Boolean(session.activeBranchId));

  const stepIndexMap = useMemo(
    () => new Map(session.planSteps.map((s, i) => [s.id, i + 1])),
    [session.planSteps],
  );

  const loadInsights = useCallback(async () => {
    const [contractRes, inboxRes] = await Promise.all([
      apiFetch<{ contract: AcceptanceContractView | null }>(`/api/v2/sessions/${session.id}/contract`).catch(() => ({
        contract: null,
      })),
      memoryApi.listEvolutionInbox(session.workspaceDir),
    ]);
    setContract(contractRes.contract);
    setInboxItems(inboxRes.data);
    setInboxSource(inboxRes.source);
  }, [session.id, session.workspaceDir, contractMock]);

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
            <ListChecks className="w-3.5 h-3.5 text-indigo-500" />
            <span>任务计划与 DAG 检查点</span>
          </span>
          <span className="text-[11px] font-normal tabular-nums text-zinc-400">
            {session.planSteps.filter((s) => s.status === 'done').length}/{session.planSteps.length}
          </span>
        </button>

        {planOpen && (
          <div className="px-3 pb-3 pt-1 border-t border-zinc-100 dark:border-zinc-800/80 space-y-2.5">
            {session.planSteps.length === 0 ? (
              <div className="text-[11px] text-zinc-400 py-2">
                复杂任务执行时助手会自动生成可局部回滚的 DAG 步骤图。
              </div>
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
                                className="inline-flex items-center gap-1 px-2 py-0.5 rounded text-[11px] text-indigo-600 dark:text-indigo-400 hover:bg-indigo-500/10 disabled:opacity-40"
                              >
                                <PencilLine className="w-3 h-3" />
                                局部重写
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

      {/* 2. Acceptance Contract Summary */}
      <section className="rounded-xl border border-zinc-200/80 dark:border-zinc-800 bg-white dark:bg-[#16161a] p-3 space-y-2 text-xs">
        <div className="flex items-center justify-between">
          <span className="inline-flex items-center gap-1.5 font-semibold">
            <ClipboardCheck className="w-3.5 h-3.5 text-emerald-500" />
            <span>任务验收契约</span>
          </span>
          {contract && (
            <span
              className={`text-[10px] px-2 py-0.5 rounded-full font-medium ${
                contract.status === 'satisfied'
                  ? 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'
                  : contract.status === 'violated'
                    ? 'bg-rose-500/15 text-rose-700 dark:text-rose-300'
                    : 'bg-indigo-500/12 text-indigo-600 dark:text-indigo-300'
              }`}
            >
              {contract.status}
            </span>
          )}
        </div>
        {contract ? (
          <div className="space-y-1 text-[11px] text-zinc-600 dark:text-zinc-300">
            <div className="font-medium text-zinc-800 dark:text-zinc-100">{contract.goal}</div>
            {contract.requiredFiles.length > 0 && (
              <div>必需文件: {contract.requiredFiles.join(', ')}</div>
            )}
            {contract.verificationCommands.length > 0 && (
              <div className="font-mono text-[10px] text-zinc-500">
                验证命令: {contract.verificationCommands.join(' | ')}
              </div>
            )}
            {contract.browserCheck && (
              <div className="text-indigo-600 dark:text-indigo-300">
                页面验收: {contract.browserCheck.url} ({contract.browserCheck.expected.length} 项文本)
              </div>
            )}
          </div>
        ) : (
          <div className="text-[11px] text-zinc-400">
            当前未设定显式验收契约，可在下方「高级运行与演进」展开编辑或由助手自动创建。
          </div>
        )}
      </section>

      {/* 3. Auto-Distilled Evolution Inbox (Track 5 Contract) */}
      <section className="rounded-xl border border-zinc-200/80 dark:border-zinc-800 bg-white dark:bg-[#16161a] overflow-hidden">
        <button
          type="button"
          onClick={() => setInboxOpen((v) => !v)}
          className="w-full px-3 py-2.5 flex items-center justify-between text-xs font-semibold hover:bg-zinc-50 dark:hover:bg-zinc-900/50 transition"
        >
          <span className="inline-flex items-center gap-1.5">
            {inboxOpen ? <ChevronDown className="w-3.5 h-3.5 text-zinc-400" /> : <ChevronRight className="w-3.5 h-3.5 text-zinc-400" />}
            <Inbox className="w-3.5 h-3.5 text-amber-500" />
            <span>待审核自动沉淀队列</span>
          </span>
          <span className="inline-flex items-center gap-1.5">
            {inboxSource === 'contract_preview' && (
              <span className="text-[10px] px-1.5 py-0.5 rounded bg-amber-500/15 text-amber-700 dark:text-amber-300 font-medium">
                契约预览
              </span>
            )}
            <span className="text-[11px] font-normal tabular-nums text-zinc-400">{pendingInbox.length}</span>
          </span>
        </button>

        {inboxOpen && (
          <div className="px-3 pb-3 pt-1 border-t border-zinc-100 dark:border-zinc-800/80 space-y-2">
            {inboxSource === 'unavailable' ? (
              <div className="text-[11px] text-zinc-500 space-y-1.5 py-1">
                <p>任务后零打扰自动沉淀接口待 Track 5 合入后生效。</p>
                <button
                  type="button"
                  onClick={onToggleContractMock}
                  className="inline-flex items-center gap-1 text-indigo-600 dark:text-indigo-400 font-medium hover:underline"
                >
                  <Sparkles className="w-3 h-3" />
                  开启契约预览体验一键采纳
                </button>
              </div>
            ) : pendingInbox.length === 0 ? (
              <div className="text-[11px] text-zinc-400 py-2">暂无待审核的自动沉淀建议</div>
            ) : (
              pendingInbox.map((item) => (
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
                        className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-emerald-600 hover:bg-emerald-500 text-white text-[11px] font-medium"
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
            <GitBranch className="w-3.5 h-3.5 text-violet-500" />
            <span>高级演进与运行诊断（分支 / 免疫 / 结晶 / 契约编辑）</span>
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
