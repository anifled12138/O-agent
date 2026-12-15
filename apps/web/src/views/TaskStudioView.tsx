import { useState } from 'react';
import {
  Play,
  CloudUpload,
  ShieldCheck,
  RefreshCw,
  BookOpenCheck,
  CheckCircle2,
  XCircle,
  Terminal,
  Laptop,
  Cloud,
  Sparkles,
} from 'lucide-react';
import { apiFetch, type DAGNode, type EffectRecord, type RuntimeNodeInfo, type TaskRecord } from '../api';
import { DagCanvas } from '../components/DagCanvas';

export function TaskStudioView({
  tasks,
  nodes,
  selectedTaskId,
  onSelectTask,
  onRefresh,
  onToast,
}: {
  tasks: TaskRecord[];
  nodes: RuntimeNodeInfo[];
  selectedTaskId: string | null;
  onSelectTask: (id: string) => void;
  onRefresh: () => Promise<void>;
  onToast: (msg: string, kind?: 'ok' | 'err') => void;
}) {
  const [goal, setGoal] = useState('');
  const [targetNodeId, setTargetNodeId] = useState(nodes[0]?.nodeId ?? 'node_cloud_primary');
  const [busy, setBusy] = useState(false);
  const [selectedNode, setSelectedNode] = useState<DAGNode | null>(null);
  const [rewriteGoal, setRewriteGoal] = useState('');
  const [handoffEffects, setHandoffEffects] = useState<EffectRecord[] | null>(null);
  const [decisions, setDecisions] = useState<Record<string, 'confirmed_applied' | 'confirmed_not_applied' | 'unknown'>>({});

  const activeTask = tasks.find((t) => t.id === selectedTaskId) ?? tasks[0] ?? null;
  const activeDagNode =
    selectedNode && activeTask?.dag.nodes[selectedNode.id]
      ? activeTask.dag.nodes[selectedNode.id]
      : null;

  async function handleCreateTask() {
    if (!goal.trim() || busy) return;
    setBusy(true);
    try {
      const res = await apiFetch<{ task: TaskRecord }>('/api/v2/tasks', {
        method: 'POST',
        body: JSON.stringify({
          goal: goal.trim(),
          targetNodeId: targetNodeId || nodes[0]?.nodeId,
          autoApproveIrreversible: false,
        }),
      });
      setGoal('');
      await onRefresh();
      onSelectTask(res.task.id);
      onToast(`任务已在 ${res.task.executionNodeId} 启动并规划 ReAct-DAG`);
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), 'err');
    } finally {
      setBusy(false);
    }
  }

  async function handleApprove(nodeId: string, approved: boolean) {
    if (!activeTask) return;
    setBusy(true);
    try {
      await apiFetch(`/api/v2/tasks/${activeTask.id}/nodes/${nodeId}/approve`, {
        method: 'POST',
        body: JSON.stringify({ approved }),
      });
      await onRefresh();
      onToast(approved ? '已批准不可逆节点，DAG 继续推进' : '已拒绝该不可逆操作');
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), 'err');
    } finally {
      setBusy(false);
    }
  }

  async function handleRewrite(nodeId: string) {
    if (!activeTask) return;
    setBusy(true);
    try {
      await apiFetch(`/api/v2/tasks/${activeTask.id}/nodes/${nodeId}/rewrite`, {
        method: 'POST',
        body: JSON.stringify({ goal: rewriteGoal || undefined }),
      });
      setRewriteGoal('');
      await onRefresh();
      onToast('已派生修订节点并标记旧节点为 superseded，独立分支成果已 100% 保留');
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), 'err');
    } finally {
      setBusy(false);
    }
  }

  async function handleHandoff(withDecisions?: boolean) {
    if (!activeTask) return;
    setBusy(true);
    try {
      const cloudNode = nodes.find((n) => n.kind === 'cloud') ?? nodes[0];
      const payload: Record<string, unknown> = {
        targetNodeId: cloudNode?.nodeId,
        resumeImmediately: true,
      };
      if (withDecisions && handoffEffects) {
        payload.decisions = handoffEffects.map((e) => ({
          effectId: e.id,
          toolCallId: e.toolCallId,
          decision: decisions[e.toolCallId] ?? 'unknown',
        }));
      }
      const res = await apiFetch<{
        status: string;
        pendingEffects?: EffectRecord[];
        task?: TaskRecord;
        mountedCapabilities?: string[];
      }>(`/api/v2/tasks/${activeTask.id}/handoff`, {
        method: 'POST',
        body: JSON.stringify(payload),
      });

      if (res.status === 'needs_reconciliation' && res.pendingEffects) {
        setHandoffEffects(res.pendingEffects);
        const initDec: Record<string, 'confirmed_applied' | 'confirmed_not_applied' | 'unknown'> = {};
        res.pendingEffects.forEach((e) => {
          initDec[e.toolCallId] = 'unknown';
        });
        setDecisions(initDec);
        onToast('检测到待核查的外部副作用，请逐项确认后再执行云端接管');
      } else if (res.task) {
        setHandoffEffects(null);
        await onRefresh();
        onSelectTask(res.task.id);
        onToast(`已无损移交至云端继续执行（自动挂载便携能力 ${res.mountedCapabilities?.length ?? 0} 项）`);
      }
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), 'err');
    } finally {
      setBusy(false);
    }
  }

  async function handleReviewToWiki() {
    if (!activeTask) return;
    setBusy(true);
    try {
      await apiFetch(`/api/v2/wiki/review/${activeTask.id}`, {
        method: 'POST',
        body: JSON.stringify({ domain: 'engineering', intentTags: ['dag', 'sop'] }),
      });
      await onRefresh();
      onToast('Post-Task Reviewer 已从成功路径提炼候选 Domain Wiki 词条');
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), 'err');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="grid grid-cols-1 lg:grid-cols-12 gap-4 h-full">
      {/* Left Rail: Task List + Composer */}
      <div className="lg:col-span-4 flex flex-col gap-4 min-h-0">
        {/* Composer Card */}
        <div className="rounded-xl border border-white/[0.08] bg-[#111114] p-4 shadow-lg">
          <div className="flex items-center justify-between mb-2.5">
            <span className="text-xs font-medium text-zinc-300 flex items-center gap-1.5">
              <Sparkles className="w-3.5 h-3.5 text-indigo-400" />
              新长程任务（ReAct-DAG 编排）
            </span>
            <select
              value={targetNodeId}
              onChange={(e) => setTargetNodeId(e.target.value)}
              className="text-[11px] bg-zinc-900 border border-white/10 rounded-lg px-2 py-1 text-zinc-200 focus:outline-none focus:border-indigo-500"
            >
              {nodes.map((n) => (
                <option key={n.nodeId} value={n.nodeId}>
                  {n.kind === 'cloud' ? '☁ ' : '💻 '}
                  {n.name} ({n.status})
                </option>
              ))}
            </select>
          </div>
          <textarea
            value={goal}
            onChange={(e) => setGoal(e.target.value)}
            rows={3}
            placeholder="描述复杂长程目标，系统将拆解为并行可验证 ReAct-DAG 并附带四级副作用保护..."
            className="w-full rounded-lg bg-zinc-950/90 border border-white/10 px-3 py-2 text-sm text-zinc-100 placeholder:text-zinc-500 focus:outline-none focus:border-indigo-500 resize-none"
          />
          <div className="flex items-center justify-end mt-2.5">
            <button
              onClick={handleCreateTask}
              disabled={busy || !goal.trim()}
              className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-lg bg-indigo-500 hover:bg-indigo-400 disabled:opacity-40 text-xs font-medium text-white transition"
            >
              <Play className="w-3.5 h-3.5" />
              启动任务
            </button>
          </div>
        </div>

        {/* Task History List */}
        <div className="flex-1 min-h-0 rounded-xl border border-white/[0.08] bg-[#111114] p-3 flex flex-col">
          <div className="text-xs font-medium text-zinc-400 px-1 mb-2">
            任务执行段 ({tasks.length})
          </div>
          <div className="flex-1 overflow-y-auto space-y-2 pr-1">
            {tasks.length === 0 ? (
              <div className="text-xs text-zinc-500 text-center py-8">
                暂无任务。点击右上角「载入论文演示场景」或直接创建新任务。
              </div>
            ) : (
              tasks.map((t) => {
                const isSelected = activeTask?.id === t.id;
                const isCloud = nodes.find((n) => n.nodeId === t.executionNodeId)?.kind !== 'local';
                return (
                  <button
                    key={t.id}
                    onClick={() => {
                      onSelectTask(t.id);
                      setSelectedNode(null);
                    }}
                    className={`w-full text-left rounded-lg p-3 border transition ${
                      isSelected
                        ? 'border-indigo-500/60 bg-indigo-500/10'
                        : 'border-white/[0.06] bg-zinc-900/50 hover:bg-zinc-900'
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2 mb-1">
                      <span className="text-xs font-medium text-zinc-100 truncate">{t.title}</span>
                      <span className="font-mono text-[10px] px-1.5 py-0.5 rounded bg-white/[0.06] text-zinc-300 shrink-0">
                        seg#{t.segmentIndex}
                      </span>
                    </div>
                    <div className="flex items-center justify-between text-[11px] text-zinc-400">
                      <span className="inline-flex items-center gap-1">
                        {isCloud ? <Cloud className="w-3 h-3 text-sky-400" /> : <Laptop className="w-3 h-3 text-emerald-400" />}
                        {t.executionNodeId}
                      </span>
                      <span
                        className={
                          t.status === 'succeeded'
                            ? 'text-emerald-400'
                            : t.status === 'paused'
                              ? 'text-amber-400'
                              : t.status === 'failed'
                                ? 'text-rose-400'
                                : 'text-indigo-400'
                        }
                      >
                        {t.status}
                      </span>
                    </div>
                  </button>
                );
              })
            )}
          </div>
        </div>
      </div>

      {/* Right Pane: Interactive ReAct-DAG Canvas + Inspector */}
      <div className="lg:col-span-8 flex flex-col gap-4 min-h-0">
        {activeTask ? (
          <>
            {/* Top Action Bar */}
            <div className="rounded-xl border border-white/[0.08] bg-[#111114] px-4 py-3 flex flex-wrap items-center justify-between gap-3">
              <div className="min-w-0">
                <div className="flex items-center gap-2">
                  <h2 className="text-sm font-semibold text-zinc-100 truncate">{activeTask.title}</h2>
                  <span className="font-mono text-[10px] px-2 py-0.5 rounded-full bg-indigo-500/15 text-indigo-300 border border-indigo-500/30">
                    Epoch #{activeTask.dag.capabilityEpoch}
                  </span>
                  {activeTask.dag.compiledFromWikiId && (
                    <span className="font-mono text-[10px] px-2 py-0.5 rounded-full bg-emerald-500/15 text-emerald-300 border border-emerald-500/30">
                      Wiki SOP 快路径
                    </span>
                  )}
                </div>
                <p className="text-xs text-zinc-400 truncate mt-0.5">{activeTask.rootGoal}</p>
              </div>
              <div className="flex items-center gap-2 shrink-0">
                <button
                  onClick={handleReviewToWiki}
                  disabled={busy}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-white/10 bg-zinc-900 hover:bg-zinc-800 text-xs text-zinc-200 transition"
                >
                  <BookOpenCheck className="w-3.5 h-3.5 text-emerald-400" />
                  复盘沉淀 Wiki
                </button>
                <button
                  onClick={() => handleHandoff(false)}
                  disabled={busy}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-sky-500/20 hover:bg-sky-500/30 border border-sky-500/40 text-xs font-medium text-sky-200 transition"
                >
                  <CloudUpload className="w-3.5 h-3.5" />
                  云端继承接管
                </button>
              </div>
            </div>

            {/* Handoff Reconciliation Panel (when irreversible/pending effects exist) */}
            {handoffEffects && (
              <div className="rounded-xl border border-amber-500/40 bg-amber-950/20 p-4 space-y-3">
                <div className="flex items-center justify-between">
                  <div className="text-xs font-semibold text-amber-200 flex items-center gap-1.5">
                    <ShieldCheck className="w-4 h-4 text-amber-400" />
                    跨端续接副作用逐项核查（防盲目重放）
                  </div>
                  <button
                    onClick={() => setHandoffEffects(null)}
                    className="text-xs text-zinc-400 hover:text-zinc-200"
                  >
                    取消
                  </button>
                </div>
                <div className="space-y-2">
                  {handoffEffects.map((e) => (
                    <div
                      key={e.id}
                      className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-zinc-950/70 border border-white/10 px-3 py-2 text-xs"
                    >
                      <div>
                        <span className="font-mono text-amber-300">{e.toolName}</span>
                        <span className="text-zinc-400 ml-2">{e.summary}</span>
                      </div>
                      <select
                        value={decisions[e.toolCallId] ?? 'unknown'}
                        onChange={(ev) =>
                          setDecisions((prev) => ({
                            ...prev,
                            [e.toolCallId]: ev.target.value as 'confirmed_applied' | 'confirmed_not_applied' | 'unknown',
                          }))
                        }
                        className="bg-zinc-900 border border-white/15 rounded px-2 py-1 text-xs text-zinc-100"
                      >
                        <option value="unknown">未知（注入防盲目重放负约束）</option>
                        <option value="confirmed_applied">已确认外部生效</option>
                        <option value="confirmed_not_applied">已确认未生效</option>
                      </select>
                    </div>
                  ))}
                </div>
                <button
                  onClick={() => handleHandoff(true)}
                  disabled={busy}
                  className="px-3.5 py-1.5 rounded-lg bg-amber-500 hover:bg-amber-400 text-xs font-medium text-zinc-950 transition"
                >
                  提交核查决定并立即在云端续跑
                </button>
              </div>
            )}

            {/* DAG Graph Canvas */}
            <div className="flex-1 min-h-[380px]">
              <DagCanvas
                graph={activeTask.dag}
                selectedNodeId={activeDagNode?.id ?? null}
                onSelectNode={(n) => {
                  setSelectedNode(n);
                  setRewriteGoal(n.goal);
                }}
              />
            </div>

            {/* Bottom Inspector Drawer */}
            <div className="rounded-xl border border-white/[0.08] bg-[#111114] p-4">
              {activeDagNode ? (
                <div className="space-y-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div>
                      <div className="text-xs font-semibold text-zinc-100">
                        节点检查器：{activeDagNode.title}
                        <span className="font-mono text-zinc-400 ml-2">
                          ({activeDagNode.id} · rev {activeDagNode.revision})
                        </span>
                      </div>
                      <div className="text-xs text-zinc-400 mt-0.5">{activeDagNode.goal}</div>
                    </div>
                    <div className="flex items-center gap-2">
                      {activeDagNode.status === 'blocked_approval' && (
                        <>
                          <button
                            onClick={() => handleApprove(activeDagNode.id, true)}
                            disabled={busy}
                            className="inline-flex items-center gap-1 px-3 py-1.5 rounded-lg bg-emerald-500 hover:bg-emerald-400 text-xs font-medium text-zinc-950"
                          >
                            <CheckCircle2 className="w-3.5 h-3.5" />
                            批准执行
                          </button>
                          <button
                            onClick={() => handleApprove(activeDagNode.id, false)}
                            disabled={busy}
                            className="inline-flex items-center gap-1 px-3 py-1.5 rounded-lg bg-rose-500/20 hover:bg-rose-500/30 border border-rose-500/40 text-xs text-rose-200"
                          >
                            <XCircle className="w-3.5 h-3.5" />
                            拒绝
                          </button>
                        </>
                      )}
                    </div>
                  </div>

                  {/* Surgical Rewrite Row */}
                  <div className="flex flex-wrap items-center gap-2">
                    <input
                      value={rewriteGoal}
                      onChange={(e) => setRewriteGoal(e.target.value)}
                      placeholder="输入修订后的子目标，仅局部重写该节点（保留独立成功分支）..."
                      className="flex-1 min-w-[200px] rounded-lg bg-zinc-950 border border-white/10 px-3 py-1.5 text-xs text-zinc-100 focus:outline-none focus:border-indigo-500"
                    />
                    <button
                      onClick={() => handleRewrite(activeDagNode.id)}
                      disabled={busy}
                      className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-indigo-500/40 bg-indigo-500/15 hover:bg-indigo-500/25 text-xs text-indigo-200"
                    >
                      <RefreshCw className="w-3.5 h-3.5" />
                      局部重写节点
                    </button>
                  </div>

                  {activeDagNode.output && (
                    <div className="rounded-lg bg-zinc-950 border border-white/[0.06] p-2.5">
                      <div className="text-[10px] font-mono text-zinc-500 mb-1 flex items-center gap-1">
                        <Terminal className="w-3 h-3" /> OUTPUT DIGEST: {activeDagNode.outputDigest}
                      </div>
                      <pre className="text-[11px] font-mono text-zinc-300 overflow-x-auto max-h-28">
                        {JSON.stringify(activeDagNode.output, null, 2)}
                      </pre>
                    </div>
                  )}
                </div>
              ) : (
                <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-zinc-400">
                  <span>点击画布中任意 DAG 节点，查看 CAS 检查点、输出摘要、审批不可逆副作用或发起局部重写。</span>
                  <span className="font-mono text-[11px] text-zinc-500">
                    Checkpoints: {Object.keys(activeTask.dag.checkpoints).length} · Effects: {activeTask.dag.effects.length}
                  </span>
                </div>
              )}
            </div>
          </>
        ) : (
          <div className="flex-1 rounded-xl border border-dashed border-white/10 bg-[#111114]/60 flex items-center justify-center text-sm text-zinc-500">
            请先选择任务或点击右上角「载入论文演示场景」
          </div>
        )}
      </div>
    </div>
  );
}
