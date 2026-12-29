import { useCallback, useEffect, useState } from 'react';
import {
  Activity,
  CheckCircle2,
  XCircle,
  GitBranch,
  GitMerge,
  GitPullRequestClosed,
  RefreshCw,
  ShieldAlert,
  Sparkles,
  FileCode2,
  Trash2,
  Power,
  Clock,
  Wrench,
  BookOpen,
  Cpu,
  Square,
  Play,
  Wand2,
  ScanSearch,
  X,
  ClipboardCheck,
} from 'lucide-react';
import {
  apiFetch, effortNames,
  type AcceptanceContractView,
  type AsyncTaskView,
  type BranchDetailView,
  type ChatSession,
  type ContextRecoveryReport,
  type CrystallizationCandidateView,
  type ImmunityCardView,
  type RunArtifactView,
  type RunRecordView,
  type RunStatus,
  type ToolInvocationView,
  type VerificationReportView,
  type WorkspacePresetView,
} from '../api';

const RUN_STATUS_META: Record<
  RunStatus,
  { label: string; badgeClass: string }
> = {
  created: { label: '已创建', badgeClass: 'bg-zinc-100 dark:bg-zinc-800 text-zinc-600 dark:text-zinc-300' },
  queued: { label: '排队中', badgeClass: 'bg-zinc-100 dark:bg-zinc-800 text-zinc-600 dark:text-zinc-300' },
  running: { label: '执行中', badgeClass: 'bg-indigo-500/15 text-indigo-600 dark:text-indigo-300' },
  waiting_approval: { label: '等待审批', badgeClass: 'bg-amber-500/15 text-amber-700 dark:text-amber-300' },
  waiting_user: { label: '等待回复', badgeClass: 'bg-sky-500/15 text-sky-700 dark:text-sky-300' },
  paused: { label: '已暂停', badgeClass: 'bg-amber-500/15 text-amber-700 dark:text-amber-300' },
  verifying: { label: '验证中', badgeClass: 'bg-violet-500/15 text-violet-700 dark:text-violet-300' },
  completed: { label: '已完成', badgeClass: 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300' },
  budget_exhausted: { label: '预算耗尽', badgeClass: 'bg-amber-500/20 text-amber-800 dark:text-amber-200' },
  needs_reconciliation: { label: '待核实外部操作', badgeClass: 'bg-amber-500/20 text-amber-800 dark:text-amber-200' },
  interrupted: { label: '已中断', badgeClass: 'bg-amber-500/20 text-amber-800 dark:text-amber-200' },
  failed: { label: '执行失败', badgeClass: 'bg-rose-500/15 text-rose-700 dark:text-rose-300' },
  cancelled: { label: '已取消', badgeClass: 'bg-zinc-200/80 dark:bg-zinc-800 text-zinc-500' },
};

function formatTokens(n: number): string {
  if (n >= 1000000) return `${(n / 1000000).toFixed(1)}M`;
  if (n >= 1000) return `${(n / 1000).toFixed(1)}K`;
  return String(n);
}

export function RuntimeBranchPane({
  session,
  streaming,
  lastRecoveryReport,
  onOpenArtifactFile,
  onSessionMutated,
  onToast,
}: {
  session: ChatSession;
  streaming: boolean;
  lastRecoveryReport: ContextRecoveryReport | null;
  onOpenArtifactFile: (relPath: string) => void;
  onSessionMutated: () => Promise<void>;
  onToast: (msg: string, err?: boolean) => void;
}) {
  const [loading, setLoading] = useState(false);
  type RecoveryView = { runId: string; action: 'review' | 'trim' | 'repair' | 'retry'; impactedSteps: number; costs: { expectedTokens: number }[] };
  const [recovery, setRecovery] = useState<RecoveryView | null>(null);
  const [branches, setBranches] = useState<BranchDetailView[]>([]);
  const [runs, setRuns] = useState<RunRecordView[]>([]);
  const [latestInvocations, setLatestInvocations] = useState<ToolInvocationView[]>([]);
  const [latestVerifications, setLatestVerifications] = useState<VerificationReportView[]>([]);
  const [artifacts, setArtifacts] = useState<RunArtifactView[]>([]);
  const [immunityCards, setImmunityCards] = useState<ImmunityCardView[]>([]);
  const [asyncTasks, setAsyncTasks] = useState<AsyncTaskView[]>([]);
  const [presets, setPresets] = useState<WorkspacePresetView[]>([]);
  const [candidates, setCandidates] = useState<CrystallizationCandidateView[]>([]);
  const [contract, setContract] = useState<AcceptanceContractView | null>(null);
  const [editingContract, setEditingContract] = useState(false);
  const [contractGoal, setContractGoal] = useState('');
  const [contractForbidden, setContractForbidden] = useState('');
  const [contractReqFiles, setContractReqFiles] = useState('');
  const [browserUrl, setBrowserUrl] = useState('');
  const [browserText, setBrowserText] = useState('');
  const [contractCmds, setContractCmds] = useState('');
  const [runningPreset, setRunningPreset] = useState<string | null>(null);
  const [scanningTraces, setScanningTraces] = useState(false);

  const [newBranchTitle, setNewBranchTitle] = useState('');
  const [branchBusy, setBranchBusy] = useState(false);
  const [commitSummary, setCommitSummary] = useState('');

  const loadAll = useCallback(async () => {
    setLoading(true);
    try {
      const [branchRes, runRes, immRes, asyncRes, presetRes, candRes, contractRes] = await Promise.all([
        apiFetch<{ activeBranchId: string | null; branches: BranchDetailView[] }>(
          `/api/v2/sessions/${session.id}/branches`,
        ).catch(() => ({ activeBranchId: null, branches: [] })),
        apiFetch<{
          runs: RunRecordView[];
          recovery: RecoveryView | null;
          latestInvocations: ToolInvocationView[];
          latestVerifications: VerificationReportView[];
          artifacts: RunArtifactView[];
        }>(`/api/v2/sessions/${session.id}/runs`).catch(() => ({
          runs: [], recovery: null,
          latestInvocations: [],
          latestVerifications: [],
          artifacts: [],
        })),
        apiFetch<{ cards: ImmunityCardView[] }>(
          `/api/v2/immunity?workspaceDir=${encodeURIComponent(session.workspaceDir)}`,
        ).catch(() => ({ cards: [] })),
        apiFetch<{ tasks: AsyncTaskView[] }>(
          `/api/v2/sessions/${session.id}/async-tasks`,
        ).catch(() => ({ tasks: [] })),
        apiFetch<{ presets: WorkspacePresetView[] }>(
          `/api/v2/sessions/${session.id}/presets`,
        ).catch(() => ({ presets: [] })),
        apiFetch<{ candidates: CrystallizationCandidateView[] }>(
          `/api/v2/crystallizer/candidates?workspaceDir=${encodeURIComponent(session.workspaceDir)}`,
        ).catch(() => ({ candidates: [] })),
        apiFetch<{ contract: AcceptanceContractView | null }>(
          `/api/v2/sessions/${session.id}/contract`,
        ).catch(() => ({ contract: null })),
      ]);
      setBranches(branchRes.branches);
      setRuns(runRes.runs);
      setRecovery(runRes.recovery);
      setLatestInvocations(runRes.latestInvocations);
      setLatestVerifications(runRes.latestVerifications);
      setArtifacts(runRes.artifacts);
      setImmunityCards(immRes.cards);
      setAsyncTasks(asyncRes.tasks);
      setPresets(presetRes.presets);
      setCandidates(candRes.candidates);
      setContract(contractRes.contract);
    } finally {
      setLoading(false);
    }
  }, [session.id, session.workspaceDir]);

  useEffect(() => {
    void loadAll();
  }, [loadAll, session.updatedAt, session.activeBranchId, session.status]);

  const activeBranch =
    branches.find((b) => b.status === 'active' && b.id === session.activeBranchId) ??
    branches.find((b) => b.status === 'active') ??
    null;

  async function handleOpenBranch() {
    if (streaming || branchBusy) return;
    setBranchBusy(true);
    try {
      const res = await apiFetch<{ ok: boolean; branch: BranchDetailView }>(
        `/api/v2/sessions/${session.id}/branches`,
        {
          method: 'POST',
          body: JSON.stringify({ title: newBranchTitle.trim() || undefined }),
        },
      );
      setNewBranchTitle('');
      onToast(`已开启隔离探索分支「${res.branch.title}」`);
      await onSessionMutated();
      await loadAll();
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), true);
    } finally {
      setBranchBusy(false);
    }
  }

  async function handleCommitBranch(branchId: string) {
    if (streaming || branchBusy) return;
    setBranchBusy(true);
    try {
      const res = await apiFetch<{
        ok: boolean;
        promotedTools: string[];
        activatedAutomations: string[];
        promotedNotes: string[];
      }>(`/api/v2/sessions/${session.id}/branches/${branchId}/commit`, {
        method: 'POST',
        body: JSON.stringify({ summary: commitSummary.trim() || undefined }),
      });
      setCommitSummary('');
      const extras: string[] = [];
      if (res.promotedTools.length > 0) extras.push(`转正 ${res.promotedTools.length} 个工具`);
      if (res.activatedAutomations.length > 0) extras.push(`激活 ${res.activatedAutomations.length} 个定时任务`);
      if (res.promotedNotes.length > 0) extras.push(`入库 ${res.promotedNotes.length} 条经验`);
      onToast(`已 Squash 合并到主分支${extras.length > 0 ? `（${extras.join('、')}）` : ''}`);
      await onSessionMutated();
      await loadAll();
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), true);
    } finally {
      setBranchBusy(false);
    }
  }

  async function handleAbortBranch(branchId: string) {
    if (streaming || branchBusy) return;
    setBranchBusy(true);
    try {
      const res = await apiFetch<{
        ok: boolean;
        restoredWorkspace: boolean;
        abortedTools: number;
        abortedAutomations: number;
        preservedAuditTurns: number;
      }>(`/api/v2/sessions/${session.id}/branches/${branchId}/abort`, {
        method: 'POST',
        body: JSON.stringify({ reason: '用户手动放弃探索分支并回滚' }),
      });
      onToast(
        `已回滚分支（${res.restoredWorkspace ? '已还原工作区文件，' : ''}卸载 ${res.abortedTools} 个暂存工具，保留 ${res.preservedAuditTurns} 条审计轨迹）`,
      );
      await onSessionMutated();
      await loadAll();
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), true);
    } finally {
      setBranchBusy(false);
    }
  }

  async function handleToggleImmunity(card: ImmunityCardView) {
    const nextStatus = card.status === 'active' ? 'deprecated' : 'active';
    try {
      await apiFetch(`/api/v2/immunity/${card.id}`, {
        method: 'PATCH',
        body: JSON.stringify({ status: nextStatus }),
      });
      onToast(nextStatus === 'active' ? '已激活该踩坑免疫卡片' : '已停用该踩坑免疫卡片');
      await loadAll();
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), true);
    }
  }

  async function handleDeleteImmunity(cardId: string) {
    try {
      await apiFetch(`/api/v2/immunity/${cardId}`, { method: 'DELETE' });
      onToast('已删除免疫卡片');
      await loadAll();
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), true);
    }
  }

  async function handleKillAsyncTask(taskId: string) {
    try {
      await apiFetch(`/api/v2/sessions/${session.id}/async-tasks/${taskId}/kill`, { method: 'POST' });
      onToast('已终止该后台异步任务');
      await onSessionMutated();
      await loadAll();
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), true);
    }
  }

  async function handleRunPreset(presetName: string) {
    if (runningPreset) return;
    setRunningPreset(presetName);
    try {
      const res = await apiFetch<{
        ok: boolean;
        result: { backgrounded: boolean; taskId: string; status: string; exitCode?: number };
      }>(`/api/v2/sessions/${session.id}/presets/${encodeURIComponent(presetName)}/run`, {
        method: 'POST',
        body: JSON.stringify({}),
      });
      if (res.result.backgrounded) {
        onToast(`预设「${presetName}」已转入后台运行 (${res.result.taskId})，完成后自动通知`);
      } else {
        onToast(
          `预设「${presetName}」执行${res.result.status === 'completed' ? '成功' : '失败'} (exitCode=${res.result.exitCode ?? 0})`,
          res.result.status !== 'completed',
        );
      }
      await loadAll();
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), true);
    } finally {
      setRunningPreset(null);
    }
  }

  async function handleScanTraces() {
    if (scanningTraces) return;
    setScanningTraces(true);
    try {
      const res = await apiFetch<{ ok: boolean; candidates: CrystallizationCandidateView[] }>(
        '/api/v2/crystallizer/scan',
        {
          method: 'POST',
          body: JSON.stringify({ sessionId: session.id, minOccurrences: 3 }),
        },
      );
      setCandidates(res.candidates);
      const proposed = res.candidates.filter((c) => c.status === 'proposed').length;
      onToast(proposed > 0 ? `扫描完成，发现 ${proposed} 项正 ROI 结晶候选` : '扫描完成，暂未发现新的高重复正收益模式');
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), true);
    } finally {
      setScanningTraces(false);
    }
  }

  async function handleMaterializeCandidate(candidateId: string) {
    try {
      const res = await apiFetch<{ ok: boolean; targetPath: string }>(
        `/api/v2/crystallizer/candidates/${candidateId}/materialize`,
        {
          method: 'POST',
          body: JSON.stringify({ sessionId: session.id }),
        },
      );
      onToast(`已沉淀至 ${res.targetPath}`);
      await loadAll();
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), true);
    }
  }

  async function handleDismissCandidate(candidateId: string) {
    try {
      await apiFetch(`/api/v2/crystallizer/candidates/${candidateId}/dismiss`, { method: 'POST' });
      onToast('已忽略该结晶建议');
      await loadAll();
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), true);
    }
  }

  function startEditContract() {
    setBrowserUrl(contract?.browserCheck?.url ?? '');
    setBrowserText(contract?.browserCheck?.expected.join('\n') ?? '');
    setContractGoal(contract?.goal ?? '');
    setContractForbidden((contract?.forbiddenPaths ?? []).join(', '));
    setContractReqFiles((contract?.requiredFiles ?? []).join(', '));
    setContractCmds((contract?.verificationCommands ?? []).join('\n'));
    setEditingContract(true);
  }

  async function handleSaveContract() {
    const splitCsv = (s: string) =>
      s
        .split(/[\n,，]/)
        .map((x) => x.trim())
        .filter(Boolean);
    try {
      await apiFetch(`/api/v2/sessions/${session.id}/contract`, {
        method: 'PUT',
        body: JSON.stringify({
          goal: contractGoal.trim() || '完成当前会话交付目标',
          forbiddenPaths: splitCsv(contractForbidden),
          requiredFiles: splitCsv(contractReqFiles),
          browserCheck: browserUrl.trim() || browserText.trim() ? {
            url:browserUrl.trim(),expected:browserText.split('\n').map(s=>s.trim()).filter(Boolean),
          } : null,
          verificationCommands: contractCmds
            .split('\n')
            .map((x) => x.trim())
            .filter(Boolean),
        }),
      });
      setEditingContract(false);
      onToast('已保存任务验收契约（写入拦截与交付校验已生效）');
      await loadAll();
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), true);
    }
  }

  async function handleClearContract() {
    try {
      await apiFetch(`/api/v2/sessions/${session.id}/contract`, { method: 'DELETE' });
      setContract(null);
      setEditingContract(false);
      onToast('已清除当前任务验收契约');
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), true);
    }
  }

  const latestRun = runs[0] ?? null;
  const latestVerification = latestVerifications[0] ?? null;

  return (
    <div className="flex-1 overflow-y-auto p-3.5 space-y-4">
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-1.5 text-[11px] font-medium text-zinc-500">
          <Activity className="w-3.5 h-3.5" />
          运行时观测与分支事务
        </div>
        <button
          type="button"
          onClick={() => void loadAll()}
          className="p-1 rounded-md text-zinc-400 hover:text-zinc-700 dark:hover:text-zinc-200 hover:bg-zinc-200/60 dark:hover:bg-zinc-800 transition"
          title="刷新运行状态与分支数据"
        >
          <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
        </button>
      </div>

      {/* 0. P0 Task Acceptance Contract */}
      <section className="rounded-xl bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 p-3 space-y-2 text-xs">
        <div className="flex items-center justify-between gap-2">
          <span className="inline-flex items-center gap-1.5 font-medium text-zinc-800 dark:text-zinc-100">
            <ClipboardCheck className="w-3.5 h-3.5 text-emerald-500" />
            任务验收契约
          </span>
          <div className="flex items-center gap-1">
            {contract && !editingContract && (
              <span
                className={`text-[10px] px-1.5 py-0.5 rounded-full font-medium ${
                  contract.status === 'satisfied'
                    ? 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'
                    : contract.status === 'violated'
                      ? 'bg-rose-500/15 text-rose-700 dark:text-rose-300'
                      : 'bg-indigo-500/15 text-indigo-600 dark:text-indigo-300'
                }`}
              >
                {contract.status === 'satisfied'
                  ? '已达标'
                  : contract.status === 'violated'
                    ? '曾触发拦截'
                    : '强制生效中'}
              </span>
            )}
            <button
              type="button"
              onClick={() => (editingContract ? setEditingContract(false) : startEditContract())}
              className="text-[10px] px-2 py-0.5 rounded-md bg-zinc-100 dark:bg-zinc-800 hover:bg-zinc-200 dark:hover:bg-zinc-700 text-zinc-700 dark:text-zinc-200 transition"
            >
              {editingContract ? '取消' : contract ? '编辑' : '设定'}
            </button>
          </div>
        </div>

        {editingContract ? (
          <div className="space-y-2 pt-1">
            <input
              value={contractGoal}
              onChange={(e) => setContractGoal(e.target.value)}
              placeholder="交付目标（如：修复登录鉴权并补全单测）"
              className="w-full rounded-lg border border-zinc-200 dark:border-zinc-700 bg-zinc-50 dark:bg-zinc-950 px-2.5 py-1.5 text-[11px] focus:outline-none focus:border-indigo-500"
            />
            <input
              value={contractForbidden}
              onChange={(e) => setContractForbidden(e.target.value)}
              placeholder="禁止修改路径（逗号分隔，如：migrations, .env）"
              className="w-full rounded-lg border border-zinc-200 dark:border-zinc-700 bg-zinc-50 dark:bg-zinc-950 px-2.5 py-1.5 text-[11px] focus:outline-none focus:border-indigo-500"
            />
            <input
              value={contractReqFiles}
              onChange={(e) => setContractReqFiles(e.target.value)}
              placeholder="必需交付文件（逗号分隔，如：src/auth.ts, tests/auth.test.ts）"
              className="w-full rounded-lg border border-zinc-200 dark:border-zinc-700 bg-zinc-50 dark:bg-zinc-950 px-2.5 py-1.5 text-[11px] focus:outline-none focus:border-indigo-500"
            />
            <div className="space-y-1 text-[11px]">
              <label htmlFor="check-url">浏览器验收（可选）</label>
              <input id="check-url" value={browserUrl} type="url" placeholder="完整目标地址，含路径和参数"
                className="w-full rounded-lg border dark:border-zinc-700 bg-transparent px-2 py-1.5"
                onChange={e=>setBrowserUrl(e.target.value)}/>
              <textarea aria-label="页面验收文字" value={browserText} rows={2} placeholder="页面必须显示的文字，每行一项"
                className="w-full rounded-lg border dark:border-zinc-700 bg-transparent px-2 py-1.5"
                onChange={e=>setBrowserText(e.target.value)}/>
              <p className="text-zinc-500">交付前需在浏览器中打开目标页并交给 Agent。地址和文字会发给模型，请勿填入凭据。</p>
            </div>
            <textarea
              value={contractCmds}
              onChange={(e) => setContractCmds(e.target.value)}
              rows={2}
              placeholder="交付验证命令（每行一条，如：npm run typecheck）"
              className="w-full rounded-lg border border-zinc-200 dark:border-zinc-700 bg-zinc-50 dark:bg-zinc-950 px-2.5 py-1.5 text-[11px] font-mono focus:outline-none focus:border-indigo-500 resize-none"
            />
            <div className="flex items-center justify-between">
              {contract ? (
                <button
                  type="button"
                  onClick={() => void handleClearContract()}
                  className="text-[11px] text-rose-600 hover:underline"
                >
                  清除契约
                </button>
              ) : (
                <span />
              )}
              <button
                type="button"
                onClick={() => void handleSaveContract()}
                className="px-3 py-1 rounded-lg bg-zinc-900 dark:bg-zinc-100 text-white dark:text-zinc-900 text-[11px] font-medium"
              >
                保存生效
              </button>
            </div>
          </div>
        ) : contract ? (
          <div className="space-y-1 text-[11px] text-zinc-600 dark:text-zinc-300">
            <div className="font-medium text-zinc-800 dark:text-zinc-100">{contract.goal}</div>
            {contract.forbiddenPaths.length > 0 && (
              <div className="text-[10px] text-rose-600 dark:text-rose-400 font-mono">
                禁改：{contract.forbiddenPaths.join(', ')}
              </div>
            )}
            {contract.requiredFiles.length > 0 && (
              <div className="text-[10px] text-zinc-500 font-mono">
                必需文件：{contract.requiredFiles.join(', ')}
              </div>
            )}
            {contract.browserCheck && <div className="text-[11px] break-all">
              页面验收 · {contract.browserCheck.url} · {contract.browserCheck.expected.join('、')}
            </div>}
            {contract.verificationCommands.length > 0 && (
              <div className="text-[10px] text-emerald-700 dark:text-emerald-400 font-mono">
                验证命令：{contract.verificationCommands.join(' ; ')}
              </div>
            )}
          </div>
        ) : (
          <div className="text-[11px] text-zinc-400 leading-relaxed">
            可设定禁改目录、必需交付文件和验收命令，Runtime 写入前硬拦截、交付前强制校验，杜绝虚假完成。
          </div>
        )}
      </section>

      {/* 1. Exploration Branch MVCC Staging Section */}
      <section className="rounded-xl bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 p-3 space-y-2.5 text-xs">
        <div className="flex items-center justify-between gap-2">
          <span className="inline-flex items-center gap-1.5 font-medium text-zinc-800 dark:text-zinc-100">
            <GitBranch className="w-3.5 h-3.5 text-indigo-500" />
            探索分支（MVCC 隔离）
          </span>
          {activeBranch ? (
            <span className="text-[10px] px-1.5 py-0.5 rounded-full bg-indigo-500/15 text-indigo-600 dark:text-indigo-300 font-medium">
              分支隔离中
            </span>
          ) : (
            <span className="text-[10px] px-1.5 py-0.5 rounded-full bg-zinc-100 dark:bg-zinc-800 text-zinc-500">
              main 主分支
            </span>
          )}
        </div>

        {activeBranch ? (
          <div className="space-y-2.5">
            <div className="rounded-lg bg-indigo-50/70 dark:bg-indigo-950/30 border border-indigo-200/70 dark:border-indigo-900/60 p-2.5 space-y-1.5">
              <div className="font-medium text-indigo-900 dark:text-indigo-200 truncate">
                {activeBranch.title}
                {activeBranch.recoveryIssue && <p className="whitespace-normal break-words text-amber-700 dark:text-amber-300">撤销尚未完成。{activeBranch.recoveryIssue}。请核对文件后重试放弃。</p>}
              </div>
              <div className="flex flex-wrap items-center gap-2 text-[11px] text-indigo-700/80 dark:text-indigo-300/80">
                <span className="inline-flex items-center gap-1">
                  <Wrench className="w-3 h-3" />
                  暂存工具 {activeBranch.stagedTools.filter((t) => t.status === 'staged').length}
                </span>
                <span className="inline-flex items-center gap-1">
                  <Clock className="w-3 h-3" />
                  待激活定时 {activeBranch.stagedAutomations.filter((a) => a.status === 'pending_commit').length}
                </span>
                <span className="inline-flex items-center gap-1">
                  <BookOpen className="w-3 h-3" />
                  暂存笔记 {activeBranch.stagedNotes.filter((n) => n.status === 'staged').length}
                </span>
              </div>
              <p className="text-[10px] text-indigo-700/70 dark:text-indigo-300/70 leading-relaxed">
                分支内新建的工具与定时任务仅在当前隔离视图可见，合并后才全局生效；放弃将原子卸载并回滚文件，同时保留完整审计轨迹。
              </p>
            </div>

            <input
              value={commitSummary}
              onChange={(e) => setCommitSummary(e.target.value)}
              placeholder="可选：填写 Squash 合并结论摘要..."
              className="w-full rounded-lg border border-zinc-200 dark:border-zinc-700 bg-zinc-50 dark:bg-zinc-950 px-2.5 py-1.5 text-[11px] focus:outline-none focus:border-indigo-500"
            />

            <div className="flex items-center gap-1.5">
              <button
                type="button"
                disabled={streaming || branchBusy || !!activeBranch.recoveryIssue}
                onClick={() => void handleCommitBranch(activeBranch.id)}
                className="flex-1 inline-flex items-center justify-center gap-1 px-2.5 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white text-[11px] font-medium disabled:opacity-40 transition"
              >
                <GitMerge className="w-3.5 h-3.5" />
                验证合并 (Squash)
              </button>
              <button
                type="button"
                disabled={streaming || branchBusy}
                onClick={() => void handleAbortBranch(activeBranch.id)}
                className="inline-flex items-center justify-center gap-1 px-2.5 py-1.5 rounded-lg border border-rose-200 dark:border-rose-800/70 text-rose-600 dark:text-rose-300 hover:bg-rose-50 dark:hover:bg-rose-950/30 text-[11px] font-medium disabled:opacity-40 transition"
              >
                <GitPullRequestClosed className="w-3.5 h-3.5" />
                放弃回滚
              </button>
            </div>
          </div>
        ) : (
          <div className="space-y-2">
            <p className="text-[11px] text-zinc-500 dark:text-zinc-400 leading-relaxed">
              高风险重构或试错前可开启探索分支，文件改动、新工具与定时任务均受 MVCC 暂存隔离保护。
            </p>
            <div className="flex items-center gap-1.5">
              <input
                value={newBranchTitle}
                onChange={(e) => setNewBranchTitle(e.target.value)}
                onKeyDown={(e) => {
                  if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                  if (e.key === 'Enter') void handleOpenBranch();
                }}
                placeholder="分支名称（如：尝试重构认证模块）"
                className="flex-1 min-w-0 rounded-lg border border-zinc-200 dark:border-zinc-700 bg-zinc-50 dark:bg-zinc-950 px-2.5 py-1.5 text-[11px] focus:outline-none focus:border-indigo-500"
              />
              <button
                type="button"
                disabled={streaming || branchBusy}
                onClick={() => void handleOpenBranch()}
                className="shrink-0 inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-zinc-900 dark:bg-zinc-100 text-white dark:text-zinc-900 text-[11px] font-medium disabled:opacity-40 transition"
              >
                <GitBranch className="w-3 h-3" />
                开启分支
              </button>
            </div>
          </div>
        )}

        {branches.filter((b) => b.status !== 'active').length > 0 && (
          <div className="pt-2 border-t border-zinc-100 dark:border-zinc-800 space-y-1">
            <div className="text-[10px] font-medium text-zinc-400">历史分支记录</div>
            {branches
              .filter((b) => b.status !== 'active')
              .slice(0, 4)
              .map((b) => (
                <div
                  key={b.id}
                  className="flex items-center justify-between gap-2 text-[11px] py-1 px-2 rounded-lg bg-zinc-50 dark:bg-zinc-950/60"
                >
                  <span className="truncate text-zinc-700 dark:text-zinc-300">{b.title}</span>
                  <span
                    className={`shrink-0 text-[10px] px-1.5 py-0.5 rounded-full ${
                      b.status === 'committed'
                        ? 'bg-emerald-500/10 text-emerald-700 dark:text-emerald-300'
                        : 'bg-zinc-200/70 dark:bg-zinc-800 text-zinc-500'
                    }`}
                  >
                    {b.status === 'committed' ? '已合并' : '已回滚'}
                  </span>
                </div>
              ))}
          </div>
        )}
      </section>

      {/* 2. Latest Selective Recovery Report */}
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
          <summary className="cursor-pointer">运行配置 · {latestRun.generation.id.slice(-10)} · 引用知识 {latestRun.generation.knowledge.length} 条</summary>
          <p className="mt-1 break-words">{latestRun.generation.model} · {latestRun.generation.plugins.join(' · ')}</p>
          {latestRun.generation.knowledge.map(k => <p key={k.id}>{k.id} · v{k.version}</p>)}
        </details>}
        {recovery && recovery.runId === latestRun?.id && <p className="mb-2 text-xs text-amber-700 dark:text-amber-300">
          恢复建议 · {({ repair: '局部修复', retry: '检查后重试', trim: '缩短失败日志', review: '人工复核' })[recovery.action]}
          {' · '}影响 {recovery.impactedSteps} 步{recovery.action !== 'review' && recovery.costs.length ? ' · 预计 ' + recovery.costs[0].expectedTokens + ' tokens' : ''}
        </p>}
        {!latestRun ? (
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
                最近自动思考 · {effortNames[latestRun.usage.reasoningDecision.effort] ?? latestRun.usage.reasoningDecision.effort} · {latestRun.usage.reasoningDecision.reason}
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
                {latestVerification.checks.slice(0, 4).map((chk, idx) => (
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
                  溢写产物（.o-artifacts，点击预览）
                </div>
                {artifacts.slice(0, 5).map((art) => (
                  <button
                    key={art.id}
                    type="button"
                    onClick={() => onOpenArtifactFile(art.relPath)}
                    className="w-full text-left flex items-center justify-between gap-2 px-2 py-1 rounded-lg bg-zinc-50 dark:bg-zinc-950 hover:bg-zinc-100 dark:hover:bg-zinc-800 transition text-[11px]"
                  >
                    <span className="inline-flex items-center gap-1.5 truncate text-zinc-700 dark:text-zinc-300">
                      <FileCode2 className="w-3 h-3 text-indigo-500 shrink-0" />
                      <span className="truncate">{art.name}</span>
                    </span>
                    <span className="font-mono text-[10px] text-zinc-400 shrink-0">
                      {art.bytes < 1024 ? `${art.bytes}B` : `${(art.bytes / 1024).toFixed(1)}K`}
                    </span>
                  </button>
                ))}
              </div>
            )}
          </div>
        )}
      </section>

      {/* 4. Antigravity-Style Async Tasks & Parallel Subagents */}
      <section className="rounded-xl bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 p-3 space-y-2.5 text-xs">
        <div className="flex items-center justify-between gap-2">
          <span className="inline-flex items-center gap-1.5 font-medium text-zinc-800 dark:text-zinc-100">
            <Cpu className="w-3.5 h-3.5 text-sky-500" />
            异步任务与并行子代理
          </span>
          <span className="text-[10px] text-zinc-400">
            运行中 {asyncTasks.filter((t) => t.status === 'running').length}
          </span>
        </div>

        {asyncTasks.length === 0 ? (
          <div className="text-[11px] text-zinc-400 leading-relaxed py-1">
            长耗时命令自动转后台、并行异步子代理与定时唤醒任务会实时显示在此处，完成后自动唤醒主 Agent（无需轮询）。
          </div>
        ) : (
          <div className="space-y-1.5">
            {asyncTasks.slice(0, 6).map((t) => (
              <div
                key={t.id}
                className="rounded-lg border border-zinc-200/80 dark:border-zinc-800 bg-zinc-50/70 dark:bg-zinc-950/60 p-2 space-y-1"
              >
                <div className="flex items-center justify-between gap-1.5">
                  <span className="font-medium text-[11px] text-zinc-800 dark:text-zinc-200 truncate">
                    {t.title}
                  </span>
                  <div className="flex items-center gap-1 shrink-0">
                    {t.isDaemon && (
                      <span className="text-[9px] px-1 py-0.5 rounded bg-zinc-200/80 dark:bg-zinc-800 text-zinc-500 font-mono">
                        daemon
                      </span>
                    )}
                    <span
                      className={`text-[10px] px-1.5 py-0.5 rounded-full ${
                        t.status === 'running'
                          ? 'bg-sky-500/15 text-sky-600 dark:text-sky-300'
                          : t.status === 'completed'
                            ? 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'
                            : t.status === 'failed'
                              ? 'bg-rose-500/15 text-rose-700 dark:text-rose-300'
                              : 'bg-zinc-200 dark:bg-zinc-800 text-zinc-500'
                      }`}
                    >
                      {t.status === 'running'
                        ? '运行中'
                        : t.status === 'completed'
                          ? '已完成'
                          : t.status === 'failed'
                            ? '失败'
                            : t.status === 'interrupted'
                              ? '已中断'
                              : '已终止'}
                    </span>
                    {t.status === 'running' && (
                      <button
                        type="button"
                        onClick={() => void handleKillAsyncTask(t.id)}
                        className="p-1 rounded hover:bg-rose-100 dark:hover:bg-rose-950/40 text-zinc-400 hover:text-rose-600"
                        title="终止该后台任务"
                      >
                        <Square className="w-2.5 h-2.5 fill-current" />
                      </button>
                    )}
                  </div>
                </div>
                <div className="flex items-center justify-between text-[10px] text-zinc-400 font-mono">
                  <span>{t.kind}</span>
                  {t.logRelPath && (
                    <button
                      type="button"
                      onClick={() => onOpenArtifactFile(t.logRelPath!)}
                      className="text-indigo-600 dark:text-indigo-400 hover:underline"
                    >
                      查看日志
                    </button>
                  )}
                </div>
              </div>
            ))}
          </div>
        )}
      </section>

      {/* 5. Deterministic Preset Scripts & Iteration 3 Trace-Driven ROI Crystallizer */}
      <section className="rounded-xl bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 p-3 space-y-2.5 text-xs">
        <div className="flex items-center justify-between gap-2">
          <span className="inline-flex items-center gap-1.5 font-medium text-zinc-800 dark:text-zinc-100">
            <Wand2 className="w-3.5 h-3.5 text-violet-500" />
            预设脚本 &amp; 轨迹结晶
          </span>
          <button
            type="button"
            disabled={scanningTraces}
            onClick={() => void handleScanTraces()}
            className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-zinc-100 dark:bg-zinc-800 hover:bg-zinc-200 dark:hover:bg-zinc-700 text-[10px] font-medium text-zinc-700 dark:text-zinc-200 disabled:opacity-40 transition"
            title="扫描历史工具轨迹，按 ROI 净收益公式识别可沉淀的脚本或 Skill"
          >
            <ScanSearch className={`w-3 h-3 ${scanningTraces ? 'animate-spin' : ''}`} />
            扫描轨迹
          </button>
        </div>

        {presets.length > 0 && (
          <div className="space-y-1.5">
            <div className="text-[10px] font-medium text-zinc-400">工作区快捷预设（0 推理 Token 直达）</div>
            {presets.map((p) => (
              <div
                key={p.name}
                className="flex items-center justify-between gap-2 rounded-lg bg-zinc-50 dark:bg-zinc-950/60 border border-zinc-200/70 dark:border-zinc-800 px-2.5 py-1.5"
              >
                <div className="min-w-0">
                  <div className="font-mono text-[11px] font-medium text-zinc-800 dark:text-zinc-200 truncate">
                    {p.name}
                  </div>
                  <div className="text-[10px] text-zinc-400 truncate" title={p.command}>
                    {p.description}
                  </div>
                </div>
                <button
                  type="button"
                  disabled={runningPreset === p.name}
                  onClick={() => void handleRunPreset(p.name)}
                  className="shrink-0 inline-flex items-center gap-1 px-2 py-1 rounded-md bg-zinc-900 dark:bg-zinc-100 text-white dark:text-zinc-900 text-[10px] font-medium disabled:opacity-40 transition"
                >
                  <Play className="w-2.5 h-2.5 fill-current" />
                  运行
                </button>
              </div>
            ))}
          </div>
        )}

        {candidates.filter((c) => c.status !== 'dismissed').length > 0 ? (
          <div className="space-y-1.5 pt-1 border-t border-zinc-100 dark:border-zinc-800">
            <div className="text-[10px] font-medium text-zinc-400">ROI 轨迹结晶建议</div>
            {candidates
              .filter((c) => c.status !== 'dismissed')
              .slice(0, 4)
              .map((c) => (
                <div
                  key={c.id}
                  className="rounded-lg border border-violet-200/70 dark:border-violet-900/50 bg-violet-50/40 dark:bg-violet-950/20 p-2 space-y-1.5"
                >
                  <div className="flex items-center justify-between gap-1.5">
                    <span className="font-medium text-[11px] text-zinc-800 dark:text-zinc-200 truncate">
                      {c.title}
                    </span>
                    <span className="shrink-0 font-mono text-[10px] px-1.5 py-0.5 rounded-full bg-emerald-500/15 text-emerald-700 dark:text-emerald-300">
                      预计 {formatTokens(c.roi.netUtilityTokens)} tok
                    </span>
                  </div>
                  <div className="flex items-center justify-between text-[10px] text-zinc-500">
                    <span>
                      {c.roi.observations?.preset ? '已校准 · ' + c.roi.observations.preset + ' 次预设调用 · ' : ''}
                      重复 {c.occurrences} 次 · {c.recommendedForm === 'preset_script' ? '预设脚本' : 'Skill 工作流'}
                    </span>
                    {c.status === 'materialized' ? (
                      <span className="text-emerald-600 dark:text-emerald-400 font-medium">已沉淀</span>
                    ) : (
                      <div className="flex items-center gap-1">
                        <button
                          type="button"
                          onClick={() => void handleMaterializeCandidate(c.id)}
                          className="px-2 py-0.5 rounded bg-violet-600 hover:bg-violet-500 text-white font-medium transition"
                        >
                          沉淀入库
                        </button>
                        <button
                          type="button"
                          onClick={() => void handleDismissCandidate(c.id)}
                          className="p-0.5 rounded text-zinc-400 hover:text-zinc-700 dark:hover:text-zinc-200"
                          title="忽略建议"
                        >
                          <X className="w-3 h-3" />
                        </button>
                      </div>
                    )}
                  </div>
                </div>
              ))}
          </div>
        ) : (
          presets.length === 0 && (
            <div className="text-[11px] text-zinc-400 leading-relaxed py-1">
              可在工作区 `.o-agent/presets.json` 预设高频脚本，或点击「扫描轨迹」按 ROI 自动提炼重复操作。
            </div>
          )
        )}
      </section>

      {/* 6. Zero-Resident-Token Failure Immunity Cards */}
      <section className="rounded-xl bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 p-3 space-y-2.5 text-xs">
        <div className="flex items-center justify-between gap-2">
          <span className="inline-flex items-center gap-1.5 font-medium text-zinc-800 dark:text-zinc-100">
            <ShieldAlert className="w-3.5 h-3.5 text-amber-500" />
            踩坑免疫库
          </span>
          <span className="text-[10px] text-zinc-400">0 常驻 Token · 命中触发</span>
        </div>

        {immunityCards.length === 0 ? (
          <div className="text-[11px] text-zinc-400 leading-relaxed py-1">
            当工具执行失败并成功自愈后，系统会自动蒸馏执行指纹卡片（重复确认 ≥ 2 次激活，误报自动衰减）。平时零 Token 占用。
          </div>
        ) : (
          <div className="space-y-2">
            {immunityCards.map((card) => (
              <div
                key={card.id}
                className="rounded-lg border border-zinc-200/80 dark:border-zinc-800 bg-zinc-50/70 dark:bg-zinc-950/60 p-2.5 space-y-1.5"
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="font-mono text-[11px] font-medium text-zinc-800 dark:text-zinc-200 truncate">
                    {card.toolName}
                    {card.commandPrefix ? ` · ${card.commandPrefix}` : ''}
                  </span>
                  <div className="flex items-center gap-1 shrink-0">
                    <span
                      className={`text-[10px] px-1.5 py-0.5 rounded-full ${
                        card.status === 'active'
                          ? 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'
                          : card.status === 'candidate'
                            ? 'bg-amber-500/15 text-amber-700 dark:text-amber-300'
                            : 'bg-zinc-200 dark:bg-zinc-800 text-zinc-500'
                      }`}
                    >
                      {card.status === 'active' ? '已激活' : card.status === 'candidate' ? '候选中' : '已淘汰'}
                    </span>
                    <button
                      type="button"
                      onClick={() => void handleToggleImmunity(card)}
                      className="p-1 rounded hover:bg-zinc-200 dark:hover:bg-zinc-800 text-zinc-500 hover:text-zinc-900 dark:hover:text-zinc-100"
                      title={card.status === 'active' ? '停用卡片' : '立即激活卡片'}
                    >
                      <Power className="w-3 h-3" />
                    </button>
                    <button
                      type="button"
                      onClick={() => void handleDeleteImmunity(card.id)}
                      className="p-1 rounded hover:bg-rose-100 dark:hover:bg-rose-950/40 text-zinc-400 hover:text-rose-600"
                      title="删除卡片"
                    >
                      <Trash2 className="w-3 h-3" />
                    </button>
                  </div>
                </div>
                <div className="text-[10px] text-rose-600/90 dark:text-rose-400/90 truncate" title={card.errorPattern}>
                  特征：{card.errorPattern}
                </div>
                <div className="text-[11px] text-zinc-600 dark:text-zinc-300 leading-snug">
                  建议：{card.recommendedFix}
                </div>
                <div className="flex items-center gap-2.5 text-[10px] text-zinc-400 font-mono">
                  <span>确认 {card.confirmations}</span>
                  <span>命中 {card.hits}</span>
                  <span>反例 {card.falsePositives}</span>
                  <span>置信 {Math.round(card.confidence * 100)}%</span>
                </div>
              </div>
            ))}
          </div>
        )}
      </section>
    </div>
  );
}
