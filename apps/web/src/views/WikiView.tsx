import { useState } from 'react';
import { BookOpen, GitMerge, PlayCircle, ShieldAlert, CheckCircle2, Tag } from 'lucide-react';
import { apiFetch, type TaskRecord, type WikiEntry } from '../api';

export function WikiView({
  entries,
  onRefresh,
  onCompiledTask,
  onToast,
}: {
  entries: WikiEntry[];
  onRefresh: () => Promise<void>;
  onCompiledTask: (taskId: string) => void;
  onToast: (msg: string, kind?: 'ok' | 'err') => void;
}) {
  const [busy, setBusy] = useState(false);

  async function handleMerge(id: string) {
    setBusy(true);
    try {
      await apiFetch(`/api/v2/wiki/${id}/merge`, { method: 'POST' });
      await onRefresh();
      onToast('候选词条已合并至 Stable 分支，现可用于快路径 SOP-to-DAG 编译');
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), 'err');
    } finally {
      setBusy(false);
    }
  }

  async function handleFastPathCompile(entry: WikiEntry) {
    setBusy(true);
    try {
      const res = await apiFetch<{ task: TaskRecord }>('/api/v2/tasks', {
        method: 'POST',
        body: JSON.stringify({
          title: `[快路径复现] ${entry.title}`,
          goal: `Execute verified SOP from Wiki ${entry.slug}`,
          wikiEntryId: entry.id,
          autoApproveIrreversible: true,
        }),
      });
      await onRefresh();
      onCompiledTask(res.task.id);
      onToast(`已将 Wiki SOP "${entry.title}" 直接编译为 ReAct-DAG 并完成快路径执行`);
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), 'err');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="space-y-4">
      <div className="rounded-xl border border-white/[0.08] bg-[#111114] p-4 flex flex-wrap items-center justify-between gap-2">
        <div>
          <h2 className="text-sm font-semibold text-zinc-100 flex items-center gap-2">
            <BookOpen className="w-4 h-4 text-emerald-400" />
            结构化领域 Wiki 与快慢路径演进库
          </h2>
          <p className="text-xs text-zinc-400 mt-0.5">
            由 Post-Task Reviewer 从长程任务轨迹自动脱水提炼，附带环境指纹、证据溯源与反模式防御断言；稳定词条可一键编译为初始 ReAct-DAG 骨架。
          </p>
        </div>
        <span className="font-mono text-xs text-zinc-400">共 {entries.length} 条知识词条</span>
      </div>

      {entries.length === 0 ? (
        <div className="rounded-xl border border-dashed border-white/10 bg-[#111114]/60 p-12 text-center text-xs text-zinc-500">
          暂无领域 Wiki 词条。可在「任务画布」中点击「复盘沉淀 Wiki」，或点击顶部「载入论文演示场景」。
        </div>
      ) : (
        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          {entries.map((entry) => (
            <div
              key={entry.id}
              className="rounded-xl border border-white/[0.08] bg-[#111114] p-4 flex flex-col justify-between gap-4"
            >
              <div className="space-y-3">
                <div className="flex items-start justify-between gap-2">
                  <div>
                    <div className="flex items-center gap-2">
                      <h3 className="text-sm font-semibold text-zinc-100">{entry.title}</h3>
                      <span
                        className={`text-[10px] font-mono px-2 py-0.5 rounded-full border ${
                          entry.status === 'stable'
                            ? 'bg-emerald-500/15 text-emerald-300 border-emerald-500/30'
                            : 'bg-amber-500/15 text-amber-300 border-amber-500/30'
                        }`}
                      >
                        {entry.status} · v{entry.version}
                      </span>
                    </div>
                    <div className="font-mono text-[11px] text-zinc-500 mt-0.5">
                      branch: {entry.branchName} · commit: {entry.gitCommit ?? 'local'} · OS:{' '}
                      {(entry.envConstraints.os ?? ['any']).join(',')}
                    </div>
                  </div>
                  <div className="text-right shrink-0">
                    <div className="text-[10px] text-zinc-400">置信度</div>
                    <div className="font-mono text-sm font-semibold text-indigo-300">
                      {Math.round(entry.confidence * 100)}%
                    </div>
                  </div>
                </div>

                {/* Tags */}
                <div className="flex flex-wrap gap-1.5">
                  {entry.intentTags.map((t) => (
                    <span
                      key={t}
                      className="inline-flex items-center gap-1 text-[10px] px-2 py-0.5 rounded bg-white/[0.05] text-zinc-300"
                    >
                      <Tag className="w-2.5 h-2.5 text-indigo-400" />
                      {t}
                    </span>
                  ))}
                </div>

                {/* SOP Steps */}
                <div className="rounded-lg bg-zinc-950/80 border border-white/[0.06] p-3 space-y-1.5">
                  <div className="text-[11px] font-medium text-zinc-300">标准作业流 SOP ({entry.sopSteps.length} 步)</div>
                  {entry.sopSteps.map((s) => (
                    <div key={s.order} className="text-xs text-zinc-400 flex items-center gap-2">
                      <span className="font-mono text-[10px] text-indigo-400 w-4">{s.order}.</span>
                      <span className="text-zinc-200">{s.title}</span>
                      {s.recommendedCapability && (
                        <span className="font-mono text-[10px] px-1.5 py-0.5 rounded bg-white/[0.05] text-zinc-400 ml-auto">
                          {s.recommendedCapability}
                        </span>
                      )}
                    </div>
                  ))}
                </div>

                {entry.antiPatterns.length > 0 && (
                  <div className="rounded-lg bg-rose-950/20 border border-rose-500/20 p-2.5 space-y-1">
                    <div className="text-[11px] font-medium text-rose-300 flex items-center gap-1">
                      <ShieldAlert className="w-3.5 h-3.5" />
                      反模式防御 ({entry.antiPatterns.length})
                    </div>
                    {entry.antiPatterns.map((ap) => (
                      <div key={ap.id} className="text-[11px] text-zinc-300">
                        • {ap.defenseAssertion}
                      </div>
                    ))}
                  </div>
                )}
              </div>

              <div className="flex items-center justify-between pt-3 border-t border-white/[0.06]">
                <span className="text-[11px] text-zinc-500">证据样本：{entry.evidenceRefs.length} 次运行</span>
                <div className="flex items-center gap-2">
                  {entry.status === 'candidate' ? (
                    <button
                      onClick={() => handleMerge(entry.id)}
                      disabled={busy}
                      className="inline-flex items-center gap-1 px-3 py-1.5 rounded-lg bg-emerald-500/20 hover:bg-emerald-500/30 border border-emerald-500/40 text-xs text-emerald-200"
                    >
                      <GitMerge className="w-3.5 h-3.5" />
                      审批合入 Stable
                    </button>
                  ) : (
                    <span className="inline-flex items-center gap-1 text-xs text-emerald-400 mr-1">
                      <CheckCircle2 className="w-3.5 h-3.5" />
                      Stable
                    </span>
                  )}
                  <button
                    onClick={() => handleFastPathCompile(entry)}
                    disabled={busy}
                    className="inline-flex items-center gap-1 px-3 py-1.5 rounded-lg bg-indigo-500 hover:bg-indigo-400 text-xs font-medium text-white"
                  >
                    <PlayCircle className="w-3.5 h-3.5" />
                    编译为快路径 DAG
                  </button>
                </div>
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
