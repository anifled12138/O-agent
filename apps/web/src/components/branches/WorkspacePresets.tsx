import { formatTokens } from './formatTokens';
import { LoadStatus } from '../LoadStatus';
import { useState } from 'react';
import { Play, Wand2, ScanSearch, X } from 'lucide-react';
import {
  apiFetch, type ChatSession, type CrystallizationCandidateView, type WorkspacePresetView,
} from '../../api';
import type { BranchSources } from './types';

export function WorkspacePresets({
  session, presets, candidates, setCandidates, sources, onToast, loadAll,
}: {
  session: ChatSession;
  presets: WorkspacePresetView[];
  candidates: CrystallizationCandidateView[];
  setCandidates: (items: CrystallizationCandidateView[]) => void;
  sources: BranchSources;
  onToast: (msg: string, err?: boolean) => void;
  loadAll: () => Promise<void>;
}) {
  const [runningPreset, setRunningPreset] = useState<string | null>(null);
  const [scanningTraces, setScanningTraces] = useState(false);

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

  return (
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

      <LoadStatus label="预设脚本" state={sources.presets} retry={loadAll} />
      <LoadStatus label="沉淀候选" state={sources.candidates} retry={loadAll} />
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
                    {c.roi.observations?.preset ? '已校准 / ' + c.roi.observations.preset + ' 次预设调用 / ' : ''}
                    重复 {c.occurrences} 次 / {c.recommendedForm === 'preset_script' ? '预设脚本' : 'Skill 工作流'}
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
        sources.presets?.source === 'live' && sources.candidates?.source === 'live' && presets.length === 0 && (
          <div className="text-[11px] text-zinc-400 leading-relaxed py-1">
            可在工作区 `.o-agent/presets.json` 预设高频脚本，或点击「扫描轨迹」按 ROI 自动提炼重复操作。
          </div>
        )
      )}
    </section>
  );
}
