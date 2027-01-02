import { LoadStatus } from '../LoadStatus';
import { getDomain, type DomainResult, type DomainState } from '../../services/httpClient';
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
  Square,
  Terminal,
  Wand2,
} from 'lucide-react';
import type { SubagentTaskView } from '@harness/api-contracts';
import { apiFetch, type AsyncTaskView, type ChatSession, type WorkspacePresetView } from '../../api';
import { agentsApi, dagApi, type DagGraph, type DagNodeView } from '../../services/workbenchApi';

const DAG_STATUS_BADGE: Record<DagNodeView['status'], { label: string; cls: string }> = {
  pending: { label: '待执行', cls: 'bg-zinc-200/70 dark:bg-zinc-800 text-zinc-500' },
  running: { label: '运行中', cls: 'bg-zinc-900/10 text-zinc-900 dark:bg-zinc-100/15 dark:text-zinc-100' },
  done: { label: '完成', cls: 'bg-emerald-500/12 text-emerald-700 dark:text-emerald-300' },
  failed: { label: '失败', cls: 'bg-rose-500/12 text-rose-600 dark:text-rose-300' },
  interrupted: { label: '中断', cls: 'bg-amber-500/12 text-amber-700 dark:text-amber-300' },
  skipped: { label: '跳过', cls: 'bg-zinc-200/70 dark:bg-zinc-800 text-zinc-600 dark:text-zinc-300' },
  invalidated: { label: '待重跑', cls: 'bg-amber-500/12 text-amber-700 dark:text-amber-300' },
};

export function TasksAgentsPane({
  session,
  onSessionMutated,
  onToast,
}: {
  session: ChatSession;
  onSessionMutated: () => Promise<void>;
  onToast: (msg: string, err?: boolean) => void;
}) {
  const [loading, setLoading] = useState(false);
  const [asyncTasks, setAsyncTasks] = useState<AsyncTaskView[]>([]);
  const [presets, setPresets] = useState<WorkspacePresetView[]>([]);
  const [subagents, setSubagents] = useState<SubagentTaskView[]>([]);
  const [taskState, setTaskState] = useState<DomainState>();
  const [presetState, setPresetState] = useState<DomainState>();
  const [subagentSource, setSubagentSource] = useState<DomainState>();
  const [runningPreset, setRunningPreset] = useState<string | null>(null);
  const [cancellingSubId, setCancellingSubId] = useState<string | null>(null);
  const [expandedSubIds, setExpandedSubIds] = useState<Record<string, boolean>>({});
  const [dag, setDag] = useState<DomainResult<DagGraph | null>>();
  const [editingNode, setEditingNode] = useState<string | null>(null);
  const nodes = dag?.data?.sessionId === session.id ? dag.data.nodes : [];
  const dagBusy = Boolean(editingNode || session.activeBranchId || nodes.some(n => n.status === 'running') ||
    ['running', 'verifying', 'waiting_approval', 'waiting_user', 'needs_reconciliation'].includes(session.status));
  const loadSeqRef = useRef(0);
  const activeSession = useRef(session.id);

  const loadAll = useCallback(async (opts?: { silent?: boolean }) => {
    const seq = ++loadSeqRef.current;
    if (!opts?.silent) setLoading(true);
    try {
      const [asyncRes, presetRes, subRes, dagRes] = await Promise.all([
        getDomain<{ tasks: AsyncTaskView[] }>(`/api/v2/sessions/${session.id}/async-tasks`),
        getDomain<{ presets: WorkspacePresetView[] }>(`/api/v2/sessions/${session.id}/presets`),
        agentsApi.listSessionTasks(session.id),
        dagApi.get(session.id),
      ]);
      if (seq !== loadSeqRef.current) return;
      setDag(dagRes);
      setTaskState(asyncRes);
      setPresetState(presetRes);
      setAsyncTasks(asyncRes.data?.tasks ?? []);
      setPresets(presetRes.data?.presets ?? []);
      setSubagents(subRes.data);
      setSubagentSource(subRes);
    } finally {
      if (seq === loadSeqRef.current) setLoading(false);
    }
  }, [session.id]);

  useEffect(() => {
    activeSession.current = session.id;
    setEditingNode(null);
  }, [session.id]);

  useEffect(() => {
    void loadAll();
  }, [loadAll, session.updatedAt, session.status]);

  useEffect(() => {
    const onTaskChanged = (event: Event) => {
      const sid = (event as CustomEvent<{ sessionId?: string }>).detail?.sessionId;
      if (!sid || sid === session.id) {
        void loadAll({ silent: true });
      }
    };
    window.addEventListener('oagent:async-task-changed', onTaskChanged);
    return () => window.removeEventListener('oagent:async-task-changed', onTaskChanged);
  }, [session.id, loadAll]);

  const hasActiveWork =
    subagents.some((t) => t.status === 'running' || t.status === 'queued') ||
    asyncTasks.some((t) => t.status === 'running') ||
    session.status === 'running' || nodes.some(n => n.status === 'running');

  useEffect(() => {
    if (!hasActiveWork) return;
    const timer = window.setInterval(() => {
      if (!document.hidden) void loadAll({ silent: true });
    }, 2000);
    return () => window.clearInterval(timer);
  }, [hasActiveWork, loadAll]);

  async function handleNode(node: DagNodeView, action: 'retry' | 'skip') {
    if (dagBusy) return;
    setEditingNode(node.id);
    try {
      const graph = action === 'retry'
        ? await dagApi.retryNode(session.id, node.id)
        : await dagApi.skipNode(session.id, node.id);
      if (activeSession.current !== session.id) return;
      // A poll started before the mutation must not overwrite the verified response.
      ++loadSeqRef.current;
      setLoading(false);
      setDag({ source: 'live', data: graph });
      onToast(action === 'retry' ? `「${node.title}」将在下次运行时重试` : `已跳过「${node.title}」`);
      await onSessionMutated();
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), true);
      if (activeSession.current === session.id) await loadAll({ silent: true });
    } finally {
      if (activeSession.current === session.id) setEditingNode(null);
    }
  }

  async function handleCancelSubagent(taskId: string) {
    if (cancellingSubId) return;
    setCancellingSubId(taskId);
    try {
      const result = await agentsApi.cancelTask(session.id, taskId);
      if (!result.ok || result.status !== 'cancelled') throw new Error('未能确认子代理任务已取消');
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
      const result = await apiFetch<{ task: AsyncTaskView }>(`/api/v2/sessions/${session.id}/async-tasks/${taskId}/kill`, { method: 'POST' });
      if (result.task.id !== taskId || result.task.status !== 'killed') throw new Error('未能确认后台任务已终止');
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
      if (!res.ok && !res.result.backgrounded) throw new Error(`预设执行失败 (${res.result.status})`);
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
        <span className="text-[11px] font-medium text-zinc-500">子代理与后台进程</span>
        <button
          type="button"
          onClick={() => void loadAll()}
          className="p-1 rounded-md text-zinc-400 hover:text-zinc-800 dark:hover:text-zinc-100"
          aria-label="刷新任务状态" data-oa-tip=""
        >
          <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
        </button>
      </div>

      {(nodes.length > 0 || (session.planSteps.length > 0 && dag?.source !== 'live')) && (
        <section className="rounded-xl border border-zinc-200/80 dark:border-zinc-800 bg-white dark:bg-[#16161a] p-3">
          <div className="flex flex-wrap items-center justify-between gap-2 pb-2">
            <h3 className="inline-flex items-center gap-1.5 text-xs font-semibold">
              <Network className="w-3.5 h-3.5 text-zinc-500" />
              DAG 节点
            </h3>
            <span className="text-[11px] tabular-nums text-zinc-500 dark:text-zinc-400">
              {nodes.filter(n => n.status === 'done').length}/{nodes.length} 已完成
              {nodes.some(n => n.status === 'skipped') && `，${nodes.filter(n => n.status === 'skipped').length} 已跳过`}
            </span>
          </div>
          <LoadStatus label="节点状态" state={dag} retry={loadAll} />
          <ul className="divide-y divide-zinc-200/70 dark:divide-zinc-800">
            {nodes.map(node => {
              const badge = DAG_STATUS_BADGE[node.status];
              const ms = node.durationMs;
              return (
                <li key={node.id} aria-busy={editingNode === node.id} className="py-2 last:pb-0 space-y-1.5 text-xs">
                  <div className="flex items-start gap-2">
                    <code className="shrink-0 max-w-1/3 truncate text-zinc-500 dark:text-zinc-400" title={node.id}>
                      {node.id}
                    </code>
                    <span className="flex-1 min-w-0 font-medium break-words">{node.title}</span>
                    <span className={`shrink-0 text-[10px] px-1.5 py-0.5 rounded font-medium ${badge.cls}`}>
                      {badge.label}
                    </span>
                  </div>
                  {node.dependsOn.length > 0 && (
                    <div className="flex flex-wrap items-center gap-1 text-[11px] text-zinc-600 dark:text-zinc-400">
                      依赖:
                      {node.dependsOn.map(id => (
                        <code key={id} className="break-all rounded px-1 bg-zinc-100 dark:bg-zinc-800">{id}</code>
                      ))}
                    </div>
                  )}
                  <div className="flex flex-wrap items-center gap-x-2 text-[11px] tabular-nums text-zinc-500 dark:text-zinc-400">
                    <span>{node.attemptCount ? `第 ${node.attemptCount} 次` : '暂无执行记录'}</span>
                    {ms != null && <span>{ms < 1000 ? `${ms} ms` : `${(ms / 1000).toFixed(1)} s`}</span>}
                    <div className="ml-auto flex gap-1">
                      <button type="button" disabled={dagBusy}
                        title="下次运行时重试此节点"
                        onClick={() => void handleNode(node, 'retry')}
                        className="py-1 px-1.5 rounded text-zinc-800 dark:text-zinc-200 hover:bg-zinc-200/60 dark:hover:bg-zinc-800 disabled:opacity-40">
                        重试
                      </button>
                      <button type="button" disabled={dagBusy || node.status === 'done' || node.status === 'skipped'}
                        title="跳过此节点，允许后续节点继续执行"
                        onClick={() => void handleNode(node, 'skip')}
                        className="py-1 px-1.5 rounded text-zinc-700 dark:text-zinc-300 hover:bg-zinc-500/10 disabled:opacity-40">
                        跳过
                      </button>
                    </div>
                  </div>
                  {(node.failureReason || node.summary) && (
                    <details className="text-[11px] leading-relaxed">
                      <summary className="cursor-pointer text-zinc-600 dark:text-zinc-300">
                        {node.failureReason ? '失败或中断原因' : node.status === 'skipped' ? '跳过原因' : '执行摘要'}
                      </summary>
                      {node.failureReason && <p className="whitespace-pre-wrap break-words text-rose-700 dark:text-rose-300">{node.failureReason}</p>}
                      {node.summary && <p className="whitespace-pre-wrap break-words">{node.summary}</p>}
                    </details>
                  )}
                </li>
              );
            })}
          </ul>
        </section>
      )}

      {/* Section 1: Multi-Agent Subagents (Track 3 Contract) */}
      <section className="rounded-xl border border-zinc-200/80 dark:border-zinc-800 bg-white dark:bg-[#16161a] p-3 space-y-2.5">
        <div className="flex items-center justify-between gap-2">
          <div className="inline-flex items-center gap-1.5 text-xs font-semibold">
            <Bot className="w-3.5 h-3.5 text-zinc-500" />
            <span>子代理</span>
          </div>
        </div>

        {subagentSource?.source !== 'live' ? (
          <LoadStatus label="子代理任务" state={subagentSource} retry={loadAll} />
        ) : subagents.length === 0 ? (
          <div className="text-[11px] text-zinc-400 py-2">暂无子代理任务</div>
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
                      <span className="text-[10px] px-1.5 py-0.5 rounded shrink-0 bg-zinc-200/80 dark:bg-zinc-800 text-zinc-600 dark:text-zinc-300">
                        {t.mode === 'writable_worktree' ? '可写隔离' : '只读'}
                      </span>
                    </button>
                    <div className="inline-flex items-center gap-1.5 shrink-0">
                      <span
                        className={`text-[10px] px-1.5 py-0.5 rounded-full font-medium ${
                          isActive
                            ? 'bg-zinc-900/10 text-zinc-900 dark:bg-zinc-100/15 dark:text-zinc-100'
                            : t.status === 'completed'
                              ? 'bg-emerald-500/12 text-emerald-700 dark:text-emerald-300'
                              : t.status === 'cancelled'
                                ? 'bg-zinc-200 dark:bg-zinc-800 text-zinc-500'
                                : 'bg-rose-500/12 text-rose-600 dark:text-rose-300'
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
                      <span className="inline-flex items-center gap-0.5 text-zinc-600 dark:text-zinc-300">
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
          <Terminal className="w-3.5 h-3.5 text-zinc-500" />
          <span>后台进程 ({asyncTasks.length})</span>
        </div>

        {taskState?.source !== 'live' ? (
          <LoadStatus label="异步任务" state={taskState} retry={loadAll} />
        ) : asyncTasks.length === 0 ? (
          <div className="text-[11px] text-zinc-400 py-2">暂无后台进程</div>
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
                        aria-label="终止任务" data-oa-tip=""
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
          <Wand2 className="w-3.5 h-3.5 text-zinc-500" />
          <span>预设脚本 ({presets.length})</span>
        </div>

        {presetState?.source !== 'live' ? (
          <LoadStatus label="预设脚本" state={presetState} retry={loadAll} />
        ) : presets.length === 0 ? (
          <div className="text-[11px] text-zinc-400 py-2">
            暂无 `.o-agent/presets.json` 预设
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
