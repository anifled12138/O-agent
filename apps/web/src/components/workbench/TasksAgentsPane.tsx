import { useCallback, useEffect, useRef, useState } from 'react';
import {
  Bot,
  ChevronDown,
  ChevronRight,
  Cpu,
  GitBranch,
  Network,
  Play,
  RefreshCw,
  Sparkles,
  Square,
  Terminal,
  Wand2,
} from 'lucide-react';
import type { SubagentTaskView } from '@harness/api-contracts';
import { apiFetch, type AsyncTaskView, type ChatSession, type PlanStep, type WorkspacePresetView } from '../../api';
import { agentsApi, type DataSourceKind } from '../../services/workbenchApi';

const DAG_STATUS_BADGE: Record<PlanStep['status'], { label: string; cls: string }> = {
  pending: { label: '待执行', cls: 'bg-zinc-200/70 dark:bg-zinc-800 text-zinc-500' },
  in_progress: { label: '运行中', cls: 'bg-indigo-500/15 text-indigo-600 dark:text-indigo-300' },
  done: { label: '已完成', cls: 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300' },
  failed: { label: '失败', cls: 'bg-rose-500/15 text-rose-600 dark:text-rose-300' },
  invalidated: { label: '待重跑', cls: 'bg-amber-500/15 text-amber-700 dark:text-amber-300' },
};

export function TasksAgentsPane({
  session,
  contractMock,
  onToggleContractMock,
  onSessionMutated,
  onToast,
}: {
  session: ChatSession;
  contractMock: boolean;
  onToggleContractMock: () => void;
  onSessionMutated: () => Promise<void>;
  onToast: (msg: string, err?: boolean) => void;
}) {
  const [loading, setLoading] = useState(false);
  const [asyncTasks, setAsyncTasks] = useState<AsyncTaskView[]>([]);
  const [presets, setPresets] = useState<WorkspacePresetView[]>([]);
  const [subagents, setSubagents] = useState<SubagentTaskView[]>([]);
  const [subagentSource, setSubagentSource] = useState<DataSourceKind>('unavailable');
  const [runningPreset, setRunningPreset] = useState<string | null>(null);
  const [cancellingSubId, setCancellingSubId] = useState<string | null>(null);
  const [expandedSubIds, setExpandedSubIds] = useState<Record<string, boolean>>({});
  const loadSeqRef = useRef(0);

  const loadAll = useCallback(async (opts?: { silent?: boolean }) => {
    const seq = ++loadSeqRef.current;
    if (!opts?.silent) setLoading(true);
    try {
      const [asyncRes, presetRes, subRes] = await Promise.all([
        apiFetch<{ tasks: AsyncTaskView[] }>(`/api/v2/sessions/${session.id}/async-tasks`).catch(() => ({
          tasks: [],
        })),
        apiFetch<{ presets: WorkspacePresetView[] }>(`/api/v2/sessions/${session.id}/presets`).catch(() => ({
          presets: [],
        })),
        agentsApi.listSessionTasks(session.id),
      ]);
      if (seq !== loadSeqRef.current) return;
      setAsyncTasks(asyncRes.tasks);
      setPresets(presetRes.presets);
      setSubagents(subRes.data);
      setSubagentSource(subRes.source);
    } finally {
      if (seq === loadSeqRef.current && !opts?.silent) setLoading(false);
    }
  }, [session.id, contractMock]);

  useEffect(() => {
    void loadAll();
  }, [loadAll, session.updatedAt, session.status]);

  const hasActiveWork =
    subagents.some((t) => t.status === 'running' || t.status === 'queued') ||
    asyncTasks.some((t) => t.status === 'running') ||
    session.planSteps.some((s) => s.status === 'in_progress');

  useEffect(() => {
    if (!hasActiveWork) return;
    const timer = window.setInterval(() => {
      if (!document.hidden) void loadAll({ silent: true });
    }, 2000);
    return () => window.clearInterval(timer);
  }, [hasActiveWork, loadAll]);

  async function handleCancelSubagent(taskId: string) {
    if (cancellingSubId) return;
    setCancellingSubId(taskId);
    try {
      await agentsApi.cancelTask(session.id, taskId);
      onToast('已终止该子代理任务');
      await onSessionMutated();
      await loadAll({ silent: true });
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), true);
    } finally {
      setCancellingSubId(null);
    }
  }

  async function handleKillTask(taskId: string) {
    try {
      await apiFetch(`/api/v2/sessions/${session.id}/async-tasks/${taskId}/kill`, { method: 'POST' });
      onToast('已终止后台任务');
      await onSessionMutated();
      await loadAll();
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), true);
    }
  }

  async function handleRunPreset(name: string) {
    setRunningPreset(name);
    try {
      const res = await apiFetch<{ ok: boolean; result: { status: string; backgrounded?: boolean } }>(
        `/api/v2/sessions/${session.id}/presets/${encodeURIComponent(name)}/run`,
        { method: 'POST', body: JSON.stringify({}) },
      );
      onToast(
        res.result.backgrounded
          ? `预设「${name}」已转入后台运行，完成后自动唤醒`
          : `预设「${name}」执行完成 (${res.result.status})`,
      );
      await loadAll();
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), true);
    } finally {
      setRunningPreset(null);
    }
  }

  return (
    <div className="flex-1 overflow-y-auto p-3 space-y-4">
      <div className="flex items-center justify-between">
        <span className="text-[11px] font-medium text-zinc-500">并发子代理、后台进程与预设脚本</span>
        <button
          type="button"
          onClick={() => void loadAll()}
          className="p-1 rounded-md text-zinc-400 hover:text-zinc-800 dark:hover:text-zinc-100"
          title="刷新任务状态"
        >
          <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
        </button>
      </div>

      {/* Section 0: Live ReAct-DAG Node Execution Status */}
      {session.planSteps.length > 0 && (
        <section className="rounded-xl border border-zinc-200/80 dark:border-zinc-800 bg-white dark:bg-[#16161a] p-3 space-y-2.5">
          <div className="flex items-center justify-between gap-2">
            <div className="inline-flex items-center gap-1.5 text-xs font-semibold">
              <Network className="w-3.5 h-3.5 text-indigo-500" />
              <span>ReAct-DAG 节点执行进度</span>
            </div>
            <span className="text-[10px] font-mono tabular-nums text-zinc-500">
              {session.planSteps.filter((s) => s.status === 'done').length}/{session.planSteps.length} 已完成
            </span>
          </div>
          <div className="space-y-1.5">
            {session.planSteps.map((step, idx) => {
              const badge = DAG_STATUS_BADGE[step.status] ?? DAG_STATUS_BADGE.pending;
              return (
                <div
                  key={step.id}
                  className="rounded-lg border border-zinc-200/70 dark:border-zinc-800 bg-zinc-50/70 dark:bg-zinc-900/50 px-2.5 py-2 text-xs space-y-1"
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-medium text-zinc-800 dark:text-zinc-100 truncate">
                      {idx + 1}. {step.title}
                    </span>
                    <span className="inline-flex items-center gap-1 shrink-0">
                      {(step.revision ?? 1) > 1 && (
                        <span className="text-[10px] font-mono px-1 rounded bg-indigo-500/10 text-indigo-600 dark:text-indigo-300">
                          v{step.revision}
                        </span>
                      )}
                      <span className={`text-[10px] px-1.5 py-0.5 rounded-full font-medium ${badge.cls}`}>
                        {badge.label}
                      </span>
                    </span>
                  </div>
                  {step.dependsOn && step.dependsOn.length > 0 && (
                    <div className="text-[10px] font-mono text-zinc-400">
                      依赖节点: {step.dependsOn.join(', ')}
                    </div>
                  )}
                  {step.failureReason && step.status === 'failed' && (
                    <p className="text-[11px] text-rose-600 dark:text-rose-400 bg-rose-50/70 dark:bg-rose-950/30 rounded px-2 py-1">
                      {step.failureReason}
                    </p>
                  )}
                </div>
              );
            })}
          </div>
        </section>
      )}

      {/* Section 1: Multi-Agent Subagents (Track 3 Contract) */}
      <section className="rounded-xl border border-zinc-200/80 dark:border-zinc-800 bg-white dark:bg-[#16161a] p-3 space-y-2.5">
        <div className="flex items-center justify-between gap-2">
          <div className="inline-flex items-center gap-1.5 text-xs font-semibold">
            <Bot className="w-3.5 h-3.5 text-indigo-500" />
            <span>并发多代理 Subagents</span>
          </div>
          {subagentSource === 'contract_preview' && (
            <span className="text-[10px] px-1.5 py-0.5 rounded bg-amber-500/15 text-amber-700 dark:text-amber-300 font-medium">
              契约预览
            </span>
          )}
        </div>

        {subagentSource === 'unavailable' ? (
          <div className="rounded-lg bg-zinc-50 dark:bg-zinc-900/70 p-3 text-[11px] text-zinc-500 space-y-2">
            <p>可写 Worktree 多代理接口待 Track 3 合并后自动实时显示（当前只读子代理会直接呈现在下方异步任务中）。</p>
            <button
              type="button"
              onClick={onToggleContractMock}
              className="inline-flex items-center gap-1 text-indigo-600 dark:text-indigo-400 font-medium hover:underline"
            >
              <Sparkles className="w-3 h-3" />
              开启契约预览查看多代理卡片
            </button>
          </div>
        ) : subagents.length === 0 ? (
          <div className="text-[11px] text-zinc-400 py-2">当前会话尚未派发并发子代理</div>
        ) : (
          <div className="space-y-2">
            {subagents.map((t) => {
              const isActive = t.status === 'running' || t.status === 'queued';
              const isExpanded = Boolean(expandedSubIds[t.id]);
              return (
                <div
                  key={t.id}
                  className="rounded-lg border border-zinc-200/80 dark:border-zinc-800 bg-zinc-50/70 dark:bg-zinc-900/50 p-2.5 text-xs space-y-1.5"
                >
                  <div className="flex items-center justify-between gap-2">
                    <button
                      type="button"
                      onClick={() =>
                        setExpandedSubIds((prev) => ({ ...prev, [t.id]: !prev[t.id] }))
                      }
                      className="inline-flex items-center gap-1.5 font-medium text-zinc-800 dark:text-zinc-100 text-left min-w-0"
                    >
                      {isExpanded ? (
                        <ChevronDown className="w-3.5 h-3.5 text-zinc-400 shrink-0" />
                      ) : (
                        <ChevronRight className="w-3.5 h-3.5 text-zinc-400 shrink-0" />
                      )}
                      <span className="truncate">{t.roleName}</span>
                      <span
                        className={`text-[10px] px-1.5 py-0.5 rounded shrink-0 ${
                          t.mode === 'writable_worktree'
                            ? 'bg-indigo-500/12 text-indigo-600 dark:text-indigo-300'
                            : 'bg-zinc-200/80 dark:bg-zinc-800 text-zinc-500'
                        }`}
                      >
                        {t.mode === 'writable_worktree' ? '可写隔离' : '只读调研'}
                      </span>
                    </button>
                    <div className="inline-flex items-center gap-1.5 shrink-0">
                      <span
                        className={`text-[10px] px-1.5 py-0.5 rounded-full font-medium ${
                          isActive
                            ? 'bg-indigo-500/15 text-indigo-600 dark:text-indigo-300'
                            : t.status === 'completed'
                              ? 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'
                              : t.status === 'cancelled'
                                ? 'bg-zinc-200 dark:bg-zinc-800 text-zinc-500'
                                : 'bg-rose-500/15 text-rose-600 dark:text-rose-300'
                        }`}
                      >
                        {t.status}
                      </span>
                      {isActive && (
                        <button
                          type="button"
                          disabled={cancellingSubId === t.id}
                          onClick={() => void handleCancelSubagent(t.id)}
                          className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[10px] text-rose-600 dark:text-rose-400 hover:bg-rose-500/10 disabled:opacity-40"
                          title="终止该子代理任务"
                        >
                          <Square className="w-2.5 h-2.5 fill-current" />
                          终止
                        </button>
                      )}
                    </div>
                  </div>
                  <p className="text-[11px] text-zinc-600 dark:text-zinc-300 leading-relaxed">{t.prompt}</p>
                  <div className="flex flex-wrap items-center gap-2 text-[10px] font-mono text-zinc-400 tabular-nums">
                    {t.modelUsed && <span>{t.modelUsed}</span>}
                    <span>{t.steps} 步 / {t.toolCalls} 工具</span>
                    {t.branchName && (
                      <span className="inline-flex items-center gap-0.5 text-indigo-500">
                        <GitBranch className="w-2.5 h-2.5" />
                        {t.branchName}
                      </span>
                    )}
                  </div>
                  {t.summary && (
                    <p className="text-[11px] text-emerald-700 dark:text-emerald-300 bg-emerald-50/70 dark:bg-emerald-950/30 rounded px-2 py-1">
                      {t.summary}
                    </p>
                  )}
                  {t.error && (
                    <p className="text-[11px] text-rose-700 dark:text-rose-300 bg-rose-50/70 dark:bg-rose-950/30 rounded px-2 py-1 font-mono">
                      {t.error}
                    </p>
                  )}
                  {isExpanded && (
                    <div className="pt-1.5 border-t border-zinc-200/70 dark:border-zinc-800 space-y-1.5 text-[11px]">
                      {t.changedFiles && t.changedFiles.length > 0 && (
                        <div>
                          <div className="text-[10px] text-zinc-400 mb-0.5">变更文件 ({t.changedFiles.length})</div>
                          <div className="font-mono text-[10px] text-zinc-600 dark:text-zinc-300 space-y-0.5">
                            {t.changedFiles.map((f) => (
                              <div key={f}>{f}</div>
                            ))}
                          </div>
                        </div>
                      )}
                      {t.worktreePath && (
                        <div className="text-[10px] font-mono text-zinc-400 break-all">
                          工作树: {t.worktreePath}
                        </div>
                      )}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </section>

      {/* Section 2: Live Background Async Tasks & Daemons */}
      <section className="rounded-xl border border-zinc-200/80 dark:border-zinc-800 bg-white dark:bg-[#16161a] p-3 space-y-2.5">
        <div className="inline-flex items-center gap-1.5 text-xs font-semibold">
          <Terminal className="w-3.5 h-3.5 text-sky-500" />
          <span>后台命令与异步任务 ({asyncTasks.length})</span>
        </div>

        {asyncTasks.length === 0 ? (
          <div className="text-[11px] text-zinc-400 py-2">暂无运行中或历史后台进程</div>
        ) : (
          <div className="space-y-2">
            {asyncTasks.slice(0, 10).map((task) => (
              <div
                key={task.id}
                className="rounded-lg border border-zinc-200/80 dark:border-zinc-800 bg-zinc-50/70 dark:bg-zinc-900/50 p-2.5 text-xs space-y-1"
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="font-medium truncate text-zinc-800 dark:text-zinc-100">
                    {task.title}
                  </span>
                  <div className="flex items-center gap-1.5 shrink-0">
                    <span className="text-[10px] px-1.5 py-0.5 rounded bg-zinc-200/80 dark:bg-zinc-800 text-zinc-600 dark:text-zinc-300">
                      {task.status}
                    </span>
                    {task.status === 'running' && (
                      <button
                        type="button"
                        onClick={() => void handleKillTask(task.id)}
                        className="p-1 rounded text-rose-500 hover:bg-rose-500/10"
                        title="终止任务"
                      >
                        <Square className="w-3 h-3 fill-current" />
                      </button>
                    )}
                  </div>
                </div>
                {task.command && (
                  <div className="font-mono text-[10px] text-zinc-500 truncate">{task.command}</div>
                )}
                {task.resultSummary && (
                  <p className="text-[11px] text-zinc-600 dark:text-zinc-300 line-clamp-2">
                    {task.resultSummary}
                  </p>
                )}
              </div>
            ))}
          </div>
        )}
      </section>

      {/* Section 3: Deterministic Workspace Presets */}
      <section className="rounded-xl border border-zinc-200/80 dark:border-zinc-800 bg-white dark:bg-[#16161a] p-3 space-y-2.5">
        <div className="inline-flex items-center gap-1.5 text-xs font-semibold">
          <Wand2 className="w-3.5 h-3.5 text-emerald-500" />
          <span>工作区预设脚本 ({presets.length})</span>
        </div>

        {presets.length === 0 ? (
          <div className="text-[11px] text-zinc-400 py-2">
            未检测到 `.o-agent/presets.json` 预设，可在「洞察」面板从高频轨迹中一键结晶。
          </div>
        ) : (
          <div className="space-y-1.5">
            {presets.map((p) => (
              <div
                key={p.name}
                className="flex items-center justify-between gap-2 rounded-lg border border-zinc-200/70 dark:border-zinc-800 px-2.5 py-2 text-xs"
              >
                <div className="min-w-0">
                  <div className="font-medium text-zinc-800 dark:text-zinc-100 truncate">{p.name}</div>
                  <div className="font-mono text-[10px] text-zinc-400 truncate">{p.command}</div>
                </div>
                <button
                  type="button"
                  disabled={runningPreset === p.name}
                  onClick={() => void handleRunPreset(p.name)}
                  className="inline-flex items-center gap-1 px-2 py-1 rounded-md bg-zinc-900 dark:bg-zinc-100 text-white dark:text-zinc-900 text-[11px] font-medium disabled:opacity-40 shrink-0"
                >
                  {runningPreset === p.name ? (
                    <Cpu className="w-3 h-3 animate-spin" />
                  ) : (
                    <Play className="w-3 h-3 fill-current" />
                  )}
                  运行
                </button>
              </div>
            ))}
          </div>
        )}
      </section>
    </div>
  );
}
