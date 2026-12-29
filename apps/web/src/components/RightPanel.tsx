import { lazy, Suspense, useEffect, useMemo, useRef, useState } from 'react';
import {
  FolderOpen,
  FileText,
  RefreshCw,
  X,
  ListChecks,
  ExternalLink,
  GitBranch,
  List,
  RotateCcw,
  PencilLine,
  BookmarkCheck,
  Play,
  Activity,
  Sparkles,
} from 'lucide-react';
import {
  apiFetch,
  type ChatSession,
  type ContextRecoveryReport,
  type PlanStep,
  type WorkspaceFile,
} from '../api';
import { StepDependencyGraph, StepStatusIcon } from './StepDependencyGraph';
import { RuntimeBranchPane } from './RuntimeBranchPane';

const BrowserPane = lazy(() => import('./BrowserPane'));

const STATUS_LABEL: Record<PlanStep['status'], string> = {
  pending: '待执行',
  in_progress: '进行中',
  done: '已完成',
  failed: '失败',
  invalidated: '待重跑',
};

export type RightPanelTab = 'files' | 'steps' | 'runtime' | 'browser';

export function RightPanel({
  session,
  streaming,
  preferredTab,
  fileToOpen,
  lastRecoveryReport,
  onRewriteStep,
  onRollbackStep,
  onSessionMutated,
  onToast,
  onClose,
}: {
  session: ChatSession;
  streaming: boolean;
  preferredTab?: RightPanelTab | null;
  fileToOpen?: string | null;
  lastRecoveryReport: ContextRecoveryReport | null;
  onRewriteStep: (stepId: string, instruction: string, restoreCheckpoint: boolean) => Promise<void>;
  onRollbackStep: (stepId: string) => Promise<void>;
  onSessionMutated: () => Promise<void>;
  onToast: (msg: string, err?: boolean) => void;
  onClose: () => void;
}) {
  const [tab, setTab] = useState<RightPanelTab>(
    preferredTab ?? (session.activeBranchId ? 'runtime' : session.planSteps.length > 0 ? 'steps' : 'files'),
  );
  const [stepView, setStepView] = useState<'list' | 'graph'>('list');
  const [selectedStepId, setSelectedStepId] = useState<string | null>(null);
  const [rewritingStepId, setRewritingStepId] = useState<string | null>(null);
  const [rewriteText, setRewriteText] = useState('');
  const [restoreUpstream, setRestoreUpstream] = useState(true);
  const [busyStepId, setBusyStepId] = useState<string | null>(null);

  const [files, setFiles] = useState<WorkspaceFile[]>([]);
  const [selectedFile, setSelectedFile] = useState<string | null>(null);
  const [fileContent, setFileContent] = useState<string>('');
  const [loadingFiles, setLoadingFiles] = useState(false);
  const fileReqSeqRef = useRef(0);
  const listReqSeqRef = useRef(0);

  const stepIndexMap = useMemo(
    () => new Map(session.planSteps.map((s, i) => [s.id, i + 1])),
    [session.planSteps],
  );
  const doneCount = session.planSteps.filter((s) => s.status === 'done').length;
  const totalCount = session.planSteps.length;
  const progressPct = totalCount > 0 ? Math.round((doneCount / totalCount) * 100) : 0;

  async function loadFiles() {
    const seq = ++listReqSeqRef.current;
    setLoadingFiles(true);
    try {
      const res = await apiFetch<{ files: WorkspaceFile[] }>(`/api/v2/sessions/${session.id}/files`);
      if (seq === listReqSeqRef.current) {
        setFiles(res.files);
      }
    } catch {
      // ignore
    } finally {
      if (seq === listReqSeqRef.current) {
        setLoadingFiles(false);
      }
    }
  }

  // Only reset previewed file when switching to a different session (not on updatedAt ticks)
  useEffect(() => {
    setSelectedFile(null);
    setFileContent('');
    setTab(session.activeBranchId ? 'runtime' : session.planSteps.length > 0 ? 'steps' : 'files');
  }, [session.id]);

  useEffect(() => {
    if (preferredTab) setTab(preferredTab);
  }, [preferredTab]);

  useEffect(() => {
    if (fileToOpen) {
      setTab('files');
      void openFile(fileToOpen);
    }
  }, [fileToOpen]);

  useEffect(() => {
    void loadFiles();
  }, [session.id, session.updatedAt]);

  useEffect(() => {
    if (session.planSteps.length > 0 && selectedStepId && !session.planSteps.some((s) => s.id === selectedStepId)) {
      setSelectedStepId(null);
    }
  }, [session.planSteps, selectedStepId]);

  async function openFile(relPath: string) {
    const seq = ++fileReqSeqRef.current;
    setSelectedFile(relPath);
    setFileContent('读取中...');
    try {
      const res = await apiFetch<{ content: string }>(
        `/api/v2/sessions/${session.id}/file?path=${encodeURIComponent(relPath)}`,
      );
      if (seq === fileReqSeqRef.current) {
        setFileContent(res.content);
      }
    } catch {
      if (seq === fileReqSeqRef.current) {
        setFileContent('无法预览该文件');
      }
    }
  }

  function startRewrite(step: PlanStep) {
    setRewritingStepId(step.id);
    setRewriteText('');
    setRestoreUpstream(true);
  }

  async function submitRewrite(stepId: string) {
    if (streaming) return;
    const instruction = rewriteText.trim();
    setRewritingStepId(null);
    setRewriteText('');
    await onRewriteStep(stepId, instruction, restoreUpstream);
  }

  async function handleRollbackClick(stepId: string) {
    if (streaming || busyStepId) return;
    setBusyStepId(stepId);
    try {
      await onRollbackStep(stepId);
      await loadFiles();
    } finally {
      setBusyStepId(null);
    }
  }

  function renderStepCard(step: PlanStep, idx: number) {
    const deps = (step.dependsOn ?? []).filter((d) => stepIndexMap.has(d));
    const isEditing = rewritingStepId === step.id;
    const isBusy = busyStepId === step.id;

    return (
      <div
        key={step.id}
        className="rounded-xl bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 p-3 text-xs space-y-2 transition"
      >
        <div className="flex items-start gap-2">
          <div className="mt-0.5">
            <StepStatusIcon status={step.status} />
          </div>
          <div className="min-w-0 flex-1 space-y-1">
            <div className="flex items-start justify-between gap-2">
              <div className="font-medium text-zinc-800 dark:text-zinc-100 leading-snug">
                {idx + 1}. {step.title}
              </div>
              <span
                className={`shrink-0 text-[10px] px-1.5 py-0.5 rounded-full font-medium ${
                  step.status === 'done'
                    ? 'bg-emerald-500/10 text-emerald-700 dark:text-emerald-300'
                    : step.status === 'in_progress'
                      ? 'bg-indigo-500/10 text-indigo-700 dark:text-indigo-300'
                      : step.status === 'failed'
                        ? 'bg-rose-500/10 text-rose-700 dark:text-rose-300'
                        : step.status === 'invalidated'
                          ? 'bg-amber-500/15 text-amber-700 dark:text-amber-300'
                          : 'bg-zinc-100 dark:bg-zinc-800 text-zinc-500'
                }`}
              >
                {STATUS_LABEL[step.status]}
              </span>
            </div>

            {step.goal && (
              <p className="text-[11px] text-zinc-500 dark:text-zinc-400 leading-relaxed">
                {step.goal}
              </p>
            )}

            {step.summary && step.status === 'done' && (
              <p className="text-[11px] text-emerald-700/90 dark:text-emerald-300/90 bg-emerald-50/70 dark:bg-emerald-950/30 rounded-lg px-2 py-1 leading-relaxed">
                {step.summary}
              </p>
            )}

            {step.failureReason && step.status === 'failed' && (
              <p className="text-[11px] text-rose-700 dark:text-rose-300 bg-rose-50 dark:bg-rose-950/30 rounded-lg px-2 py-1 leading-relaxed">
                {step.failureReason}
              </p>
            )}

            <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
              {(step.revision ?? 1) > 1 && (
                <span className="text-[10px] font-mono px-1.5 py-0.5 rounded bg-indigo-500/10 text-indigo-600 dark:text-indigo-300">
                  v{step.revision}
                </span>
              )}
              {step.checkpointId && (
                <span
                  className="inline-flex items-center gap-1 text-[10px] px-1.5 py-0.5 rounded bg-emerald-500/10 text-emerald-700 dark:text-emerald-300"
                  title={`已保存工作区快照 ${step.checkpointId}`}
                >
                  <BookmarkCheck className="w-3 h-3" />
                  已存检查点
                </span>
              )}
              {deps.length > 0 && (
                <span className="text-[10px] font-mono px-1.5 py-0.5 rounded bg-zinc-100 dark:bg-zinc-800 text-zinc-500 dark:text-zinc-400">
                  依赖 {deps.map((d) => `#${stepIndexMap.get(d)}`).join(' · ')}
                </span>
              )}
            </div>
          </div>
        </div>

        {/* Inline Rewrite Form */}
        {isEditing ? (
          <div className="pt-1 border-t border-zinc-100 dark:border-zinc-800 space-y-2">
            <textarea
              value={rewriteText}
              onChange={(e) => setRewriteText(e.target.value)}
              rows={2}
              placeholder="输入对这一步的修改意见（留空则直接重跑该步骤及受影响下游）..."
              className="w-full rounded-lg border border-zinc-200 dark:border-zinc-700 bg-zinc-50 dark:bg-zinc-950 px-2.5 py-1.5 text-xs focus:outline-none focus:border-indigo-500 resize-none"
              autoFocus
            />
            <label className="flex items-center gap-1.5 text-[11px] text-zinc-500 dark:text-zinc-400 select-none cursor-pointer">
              <input
                type="checkbox"
                checked={restoreUpstream}
                onChange={(e) => setRestoreUpstream(e.target.checked)}
                className="rounded border-zinc-300 dark:border-zinc-700"
              />
              重跑前先恢复至最近上游检查点（保留独立分支成果）
            </label>
            <div className="flex items-center justify-end gap-1.5">
              <button
                type="button"
                onClick={() => setRewritingStepId(null)}
                className="px-2 py-1 rounded-lg text-[11px] text-zinc-500 hover:bg-zinc-100 dark:hover:bg-zinc-800"
              >
                取消
              </button>
              <button
                type="button"
                disabled={streaming}
                onClick={() => void submitRewrite(step.id)}
                className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-zinc-900 dark:bg-zinc-100 text-white dark:text-zinc-900 text-[11px] font-medium disabled:opacity-40"
              >
                <Play className="w-3 h-3" />
                局部重跑
              </button>
            </div>
          </div>
        ) : (
          <div className="flex items-center justify-end gap-1.5 pt-1 border-t border-zinc-100 dark:border-zinc-800/80">
            {step.checkpointId && (
              <button
                type="button"
                disabled={streaming || isBusy}
                onClick={() => void handleRollbackClick(step.id)}
                className="inline-flex items-center gap-1 px-2 py-1 rounded-lg text-[11px] text-zinc-600 dark:text-zinc-300 hover:bg-zinc-100 dark:hover:bg-zinc-800 disabled:opacity-40 transition"
                title="将工作区文件恢复到此步骤完成时的检查点，并仅重置其下游步骤"
              >
                <RotateCcw className={`w-3 h-3 ${isBusy ? 'animate-spin' : ''}`} />
                恢复检查点
              </button>
            )}
            <button
              type="button"
              disabled={streaming}
              onClick={() => startRewrite(step)}
              className="inline-flex items-center gap-1 px-2 py-1 rounded-lg text-[11px] text-indigo-600 dark:text-indigo-300 hover:bg-indigo-50 dark:hover:bg-indigo-950/40 disabled:opacity-40 transition"
              title="修改该步骤需求并仅重跑此步骤及受影响的下游分支"
            >
              <PencilLine className="w-3 h-3" />
              修改重跑
            </button>
          </div>
        )}
      </div>
    );
  }

  const selectedGraphStep = selectedStepId
    ? session.planSteps.find((s) => s.id === selectedStepId) ?? null
    : null;
  const selectedGraphIndex = selectedGraphStep
    ? session.planSteps.findIndex((s) => s.id === selectedGraphStep.id)
    : -1;

  return (
    <aside className={(tab === 'browser' ? 'w-[min(100vw,42rem)] lg:w-[46vw]' : 'w-80 sm:w-96') + ' shrink-0 border-l border-zinc-200 dark:border-zinc-800 bg-zinc-50/70 dark:bg-zinc-950/60 flex flex-col h-full'}>
      <div className="h-13 px-3 border-b border-zinc-200 dark:border-zinc-800 flex items-center justify-between gap-1">
        <div className="flex items-center overflow-x-auto whitespace-nowrap gap-0.5 bg-zinc-200/60 dark:bg-zinc-900 p-0.5 rounded-lg">
          <button
            type="button"
            onClick={() => setTab('files')}
            className={`inline-flex items-center gap-1 px-2 py-1 rounded-md text-xs font-medium transition ${
              tab === 'files'
                ? 'bg-white dark:bg-zinc-800 text-zinc-900 dark:text-zinc-100 shadow-xs'
                : 'text-zinc-500 hover:text-zinc-800 dark:hover:text-zinc-200'
            }`}
          >
            <FolderOpen className="w-3.5 h-3.5" />
            文件
          </button>
          <button
            type="button"
            onClick={() => setTab('steps')}
            className={`inline-flex items-center gap-1 px-2 py-1 rounded-md text-xs font-medium transition ${
              tab === 'steps'
                ? 'bg-white dark:bg-zinc-800 text-zinc-900 dark:text-zinc-100 shadow-xs'
                : 'text-zinc-500 hover:text-zinc-800 dark:hover:text-zinc-200'
            }`}
          >
            <ListChecks className="w-3.5 h-3.5" />
            步骤
            {totalCount > 0 && (
              <span className="text-[10px] px-1 rounded-full bg-indigo-500/15 text-indigo-600 dark:text-indigo-300">
                {doneCount}/{totalCount}
              </span>
            )}
          </button>
          <button
            type="button"
            onClick={() => setTab('runtime')}
            className={`inline-flex items-center gap-1 px-2 py-1 rounded-md text-xs font-medium transition ${
              tab === 'runtime'
                ? 'bg-white dark:bg-zinc-800 text-zinc-900 dark:text-zinc-100 shadow-xs'
                : 'text-zinc-500 hover:text-zinc-800 dark:hover:text-zinc-200'
            }`}
          >
            <Activity className="w-3.5 h-3.5" />
            运行
            {session.activeBranchId && (
              <span className="w-1.5 h-1.5 rounded-full bg-indigo-500" title="存在活跃隔离分支" />
            )}
          </button>
          <button type="button" onClick={() => setTab('browser')}
            className={'px-2 py-1 rounded-md text-xs font-medium transition ' + (tab === 'browser'
              ? 'bg-white dark:bg-zinc-800 text-zinc-900 dark:text-zinc-100 shadow-xs'
              : 'text-zinc-500 hover:text-zinc-800 dark:hover:text-zinc-200')}>
            浏览器
          </button>
        </div>
        <button
          type="button"
          onClick={onClose}
          className="p-1.5 rounded-lg text-zinc-400 hover:text-zinc-700 dark:hover:text-zinc-200 hover:bg-zinc-200/60 dark:hover:bg-zinc-800 shrink-0"
        >
          <X className="w-4 h-4" />
        </button>
      </div>

      {tab === 'browser' ? (
        <Suspense fallback={<p className="p-3 text-xs text-zinc-500">加载浏览器面板…</p>}>
          <BrowserPane key={session.id} sessionId={session.id} onEnabled={onSessionMutated}/>
        </Suspense>
      ) : tab === 'runtime' ? (
        <RuntimeBranchPane
          session={session}
          streaming={streaming}
          lastRecoveryReport={lastRecoveryReport}
          onOpenArtifactFile={(relPath) => {
            setTab('files');
            void openFile(relPath);
          }}
          onSessionMutated={async () => {
            await onSessionMutated();
            await loadFiles();
          }}
          onToast={onToast}
        />
      ) : tab === 'steps' ? (
        <div className="flex-1 flex flex-col min-h-0">
          {lastRecoveryReport && (
            <div className="mx-3.5 mt-3 rounded-xl bg-emerald-50/70 dark:bg-emerald-950/25 border border-emerald-200/80 dark:border-emerald-900/60 px-3 py-2 text-[11px] text-emerald-800 dark:text-emerald-200 flex items-center justify-between gap-2">
              <span className="inline-flex items-center gap-1.5 truncate">
                <Sparkles className="w-3.5 h-3.5 shrink-0" />
                局部恢复已裁剪 {lastRecoveryReport.prunedTurns} 轮失效历史
              </span>
              <span className="font-mono text-[10px] shrink-0">
                -{lastRecoveryReport.savedTokens} tok
              </span>
            </div>
          )}
          {totalCount > 0 && (
            <div className="px-4 py-2.5 border-b border-zinc-200/70 dark:border-zinc-800/70 space-y-2">
              <div className="flex items-center justify-between gap-2">
                <span className="text-[11px] font-medium text-zinc-600 dark:text-zinc-300">
                  已完成 {doneCount} / {totalCount} 步（{progressPct}%）
                </span>
                <div className="inline-flex items-center gap-0.5 bg-zinc-200/60 dark:bg-zinc-900 p-0.5 rounded-lg text-[11px]">
                  <button
                    type="button"
                    onClick={() => setStepView('list')}
                    className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-md transition ${
                      stepView === 'list'
                        ? 'bg-white dark:bg-zinc-800 text-zinc-900 dark:text-zinc-100 shadow-2xs font-medium'
                        : 'text-zinc-500 hover:text-zinc-800 dark:hover:text-zinc-200'
                    }`}
                  >
                    <List className="w-3 h-3" />
                    列表
                  </button>
                  <button
                    type="button"
                    onClick={() => setStepView('graph')}
                    className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-md transition ${
                      stepView === 'graph'
                        ? 'bg-white dark:bg-zinc-800 text-zinc-900 dark:text-zinc-100 shadow-2xs font-medium'
                        : 'text-zinc-500 hover:text-zinc-800 dark:hover:text-zinc-200'
                    }`}
                  >
                    <GitBranch className="w-3 h-3" />
                    依赖图
                  </button>
                </div>
              </div>
              <div className="h-1.5 w-full rounded-full bg-zinc-200 dark:bg-zinc-800 overflow-hidden">
                <div
                  className="h-full rounded-full bg-emerald-500 transition-all duration-300"
                  style={{ width: `${progressPct}%` }}
                />
              </div>
            </div>
          )}

          <div className="flex-1 overflow-y-auto p-3.5 space-y-2.5">
            {totalCount === 0 ? (
              <div className="text-xs text-zinc-400 text-center py-10 leading-relaxed px-2">
                当执行复杂多步任务时，助手会自动拆解步骤与依赖关系，并在每步完成后自动保存检查点，支持随时局部修改重跑或回滚。
              </div>
            ) : stepView === 'list' ? (
              session.planSteps.map((step, i) => renderStepCard(step, i))
            ) : (
              <div className="space-y-3">
                <StepDependencyGraph
                  steps={session.planSteps}
                  selectedStepId={selectedStepId}
                  onSelectStep={(id) => setSelectedStepId((prev) => (prev === id ? null : id))}
                />
                {selectedGraphStep && selectedGraphIndex >= 0 && (
                  <div className="pt-2 border-t border-zinc-200 dark:border-zinc-800 space-y-1.5">
                    <div className="text-[11px] font-medium text-zinc-500">已选中步骤详情与操作</div>
                    {renderStepCard(selectedGraphStep, selectedGraphIndex)}
                  </div>
                )}
              </div>
            )}
          </div>
        </div>
      ) : (
        <div className="flex-1 flex flex-col min-h-0">
          <div className="px-3 py-2 flex items-center justify-between border-b border-zinc-200/70 dark:border-zinc-800/70">
            <span className="text-[11px] font-mono text-zinc-500 truncate" title={session.workspaceDir}>
              {session.workspaceDir}
            </span>
            <div className="flex items-center gap-1 shrink-0">
              {window.oDesktop?.isDesktop && (
                <button
                  type="button"
                  onClick={() => void window.oDesktop?.openPath(session.workspaceDir)}
                  className="p-1 rounded text-zinc-400 hover:text-zinc-700 dark:hover:text-zinc-200"
                  title="在资源管理器中打开"
                >
                  <ExternalLink className="w-3.5 h-3.5" />
                </button>
              )}
              <button
                type="button"
                onClick={loadFiles}
                className="p-1 rounded text-zinc-400 hover:text-zinc-700 dark:hover:text-zinc-200"
                title="刷新文件列表"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${loadingFiles ? 'animate-spin' : ''}`} />
              </button>
            </div>
          </div>

          <div className="flex-1 overflow-y-auto p-2 space-y-1">
            {files.length === 0 ? (
              <div className="text-xs text-zinc-400 text-center py-10">当前工作区暂无文件</div>
            ) : (
              files.map((f) => (
                <button
                  key={f.path}
                  type="button"
                  onClick={() => openFile(f.path)}
                  className={`w-full text-left px-2.5 py-1.5 rounded-lg text-xs flex items-center justify-between gap-2 transition ${
                    selectedFile === f.path
                      ? 'bg-zinc-200/80 dark:bg-zinc-800 text-zinc-900 dark:text-zinc-100 font-medium'
                      : 'text-zinc-600 dark:text-zinc-300 hover:bg-zinc-200/40 dark:hover:bg-zinc-900'
                  }`}
                >
                  <span className="inline-flex items-center gap-1.5 truncate">
                    <FileText className="w-3.5 h-3.5 text-zinc-400 shrink-0" />
                    <span className="truncate">{f.path}</span>
                  </span>
                  <span className="font-mono text-[10px] text-zinc-400 shrink-0">
                    {f.size < 1024 ? `${f.size}B` : `${(f.size / 1024).toFixed(1)}K`}
                  </span>
                </button>
              ))
            )}
          </div>

          {selectedFile && (
            <div className="h-64 border-t border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-950 flex flex-col">
              <div className="px-3 py-1.5 border-b border-zinc-200 dark:border-zinc-800 flex items-center justify-between text-[11px] font-mono text-zinc-500">
                <span className="truncate">{selectedFile}</span>
                <button type="button" onClick={() => setSelectedFile(null)} className="hover:text-zinc-900 dark:hover:text-zinc-100">
                  <X className="w-3.5 h-3.5" />
                </button>
              </div>
              <pre className="flex-1 overflow-auto p-3 text-[11px] font-mono text-zinc-700 dark:text-zinc-300 whitespace-pre-wrap">
                {fileContent}
              </pre>
            </div>
          )}
        </div>
      )}
    </aside>
  );
}
