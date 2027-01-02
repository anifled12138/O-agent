import { LoadStatus } from '../LoadStatus';
import { type DomainState } from '../../services/httpClient';
import { useMemo, useState } from 'react';
import { Download, PauseCircle, Pin, PlayCircle, Plus, Sparkles } from 'lucide-react';
import type { MemoryCardKind, MemoryRecord, MemoryScope } from '@harness/api-contracts';
import { type ExperienceNote } from '../../api';
import { memoryApi, type MemoryPrivacySettingsView } from '../../services/workbenchApi';
import { MemoryRecallSandbox } from './MemoryRecallSandbox';
import { copyTextToClipboard } from '../../utils/clipboard';
import type { KnowledgeView } from './memoryViews';

const L1_TOKEN_BUDGET = 400;

function estimateTokensApprox(text: string): number {
  let cjk = 0;
  for (const ch of text) {
    if (/[\u4e00-\u9fff]/.test(ch)) cjk += 1;
  }
  const rest = text.length - cjk;
  return Math.ceil(cjk * 1.1 + rest / 3.5);
}

export function MemoryControls({
  children, advanced, view, notes, activeWorkspaceDir, activeMemories, privacy, setPrivacy, privacyState, memSource,
  openNewMemoryForm, loadMemoryData, onRefresh, onToast,
}: {
  children: React.ReactNode;
  advanced: boolean;
  view: KnowledgeView;
  notes: ExperienceNote[];
  activeWorkspaceDir: string | undefined;
  activeMemories: MemoryRecord[];
  privacy: MemoryPrivacySettingsView | null;
  setPrivacy: (value: MemoryPrivacySettingsView) => void;
  privacyState: DomainState | undefined;
  memSource: DomainState | undefined;
  openNewMemoryForm: (kind: MemoryCardKind, scope: MemoryScope, pinned: boolean) => void;
  loadMemoryData: () => ReturnType<typeof memoryApi.listMemories>;
  onRefresh: () => Promise<void>;
  onToast: (msg: string, err?: boolean) => void;
}) {
  const [updating, setUpdating] = useState(false);
  const [exportingMd, setExportingMd] = useState(false);
  const [migratingNotes, setMigratingNotes] = useState(false);

  const pinnedL1 = useMemo(
    () => activeMemories.filter((m) => Boolean(m.pinned)),
    [activeMemories],
  );
  const l1EstimatedTokens = useMemo(
    () =>
      pinnedL1.reduce(
        (sum, m) => sum + estimateTokensApprox(`${m.title}\n${m.content}`) + 8,
        0,
      ),
    [pinnedL1],
  );
  async function handleToggleAutoLearn() {
    if (!privacy || updating) return;
    setUpdating(true);
    try {
      const next = await memoryApi.updatePrivacy({ autoLearnPaused: !privacy.autoLearnPaused });
      const result = await memoryApi.getPrivacy();
      if (result.source !== 'live' || result.data?.autoLearnPaused !== next.autoLearnPaused)
        throw new Error('未能确认自动学习状态，请刷新后重试');
      setPrivacy(result.data);
      onToast(next.autoLearnPaused ? '已暂停后台自动学习提炼' : '已恢复后台自动学习提炼');
    } catch (err) {
      onToast(err instanceof Error ? err.message : '更新隐私设置失败', true);
    } finally {
      setUpdating(false);
    }
  }

  async function handleExportMarkdown() {
    setExportingMd(true);
    try {
      const res = await memoryApi.exportMarkdown(activeWorkspaceDir);
      const copied = await copyTextToClipboard(res.markdown);
      onToast(
        copied
          ? `已导出并复制 ${res.count} 条生效记忆的 Markdown 快照`
          : `已生成 ${res.count} 条记忆的 Markdown 快照`,
      );
    } catch (err) {
      onToast(err instanceof Error ? err.message : '导出失败（请先确保记忆隐私与导出后端就绪）', true);
    } finally {
      setExportingMd(false);
    }
  }

  async function handleMigrateLegacyNotes() {
    setMigratingNotes(true);
    try {
      const res = await memoryApi.migrateLegacyNotes();
      onToast(`已将 ${res.migrated} 条旧笔记归并入统一记忆库 SOP（跳过 ${res.skipped} 条）`);
      await loadMemoryData();
      await onRefresh();
    } catch (err) {
      onToast(err instanceof Error ? err.message : '归并旧笔记失败', true);
    } finally {
      setMigratingNotes(false);
    }
  }

  return (
    <>
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="space-y-1">
          <h1 className="text-xl font-semibold text-zinc-900 dark:text-zinc-100">记忆与知识</h1>
        </div>

        <div className="flex flex-wrap items-center gap-2 text-xs">
          {privacy && (
            <button
              type="button"
              disabled={updating}
              onClick={() => void handleToggleAutoLearn()}
              title="模型可提名用户的选择与纠偏。同一主题有独立证据时才会后台归纳，可能产生费用。暂停后停止学习，已有记忆保留。"
              className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl border font-medium transition ${
                privacy.autoLearnPaused
                  ? 'border-zinc-300 dark:border-zinc-600 bg-zinc-100 dark:bg-zinc-800 text-zinc-700 dark:text-zinc-300'
                  : 'border-zinc-200 dark:border-zinc-800 bg-white dark:bg-[#16161a] text-zinc-700 dark:text-zinc-200'
              }`}
            >
              {privacy.autoLearnPaused ? <PlayCircle className="w-3.5 h-3.5" /> : <PauseCircle className="w-3.5 h-3.5" />}
              {privacy.autoLearnPaused ? '自动学习已暂停' : '自动学习运行中'}
            </button>
          )}
          <button
            type="button"
            disabled={exportingMd}
            onClick={() => void handleExportMarkdown()}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-[#16161a] text-zinc-700 dark:text-zinc-200 hover:border-zinc-300 disabled:opacity-40"
          >
            <Download className="w-3.5 h-3.5" />
            {exportingMd ? '导出中...' : '导出 Markdown'}
          </button>
        </div>
      </div>
      <LoadStatus label="隐私设置" state={privacyState} retry={loadMemoryData} />
      {children}
      {advanced && (
        <div className="flex flex-wrap items-center justify-end gap-2 text-xs">
          {notes.length > 0 && memSource?.source === 'live' && (
            <button
              type="button"
              disabled={migratingNotes}
              onClick={() => void handleMigrateLegacyNotes()}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl border border-zinc-200 dark:border-zinc-700 text-zinc-700 dark:text-zinc-200 bg-zinc-50 dark:bg-zinc-900 font-medium disabled:opacity-40"
            >
              <Sparkles className="w-3.5 h-3.5" />
              {migratingNotes ? '归并中...' : `归并旧笔记 (${notes.length})`}
            </button>
          )}
          {memSource?.source === 'live' && (
            <button
              type="button"
              onClick={() =>
                openNewMemoryForm(
                  view === 'preferences' ? 'preference' : view === 'pitfalls' ? 'pitfall' : 'fact',
                  view === 'preferences' ? 'user' : activeWorkspaceDir ? 'project' : 'user',
                  view === 'preferences',
                )
              }
              className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-xl bg-zinc-900 dark:bg-zinc-100 text-white dark:text-zinc-900 font-medium"
            >
              <Plus className="w-3.5 h-3.5" />
              新增记忆
            </button>
          )}
        </div>
      )}
      {advanced && (memSource?.source !== 'live' ? (
        <LoadStatus label="长期记忆" state={memSource} retry={loadMemoryData} />
      ) : (
        <div className="rounded-2xl border border-zinc-200/80 dark:border-zinc-800 bg-white dark:bg-[#16161a] px-4 py-3 flex flex-wrap items-center justify-between gap-3 text-xs">
          <div className="flex items-center gap-2">
            <Pin className="w-4 h-4 text-zinc-500 shrink-0" />
            <span className="font-semibold text-zinc-900 dark:text-zinc-100">
              L1 常驻记忆 ({pinnedL1.length})
            </span>
          </div>
          <div className="flex items-center gap-2.5 tabular-nums">
            <span
              className={`font-mono font-medium ${
                l1EstimatedTokens > L1_TOKEN_BUDGET
                  ? 'text-amber-600 dark:text-amber-400'
                  : 'text-zinc-600 dark:text-zinc-300'
              }`}
            >
              {l1EstimatedTokens} / {L1_TOKEN_BUDGET} tok
            </span>
            <div className="w-24 h-1.5 rounded-full bg-zinc-100 dark:bg-zinc-800 overflow-hidden">
              <div
                className={`h-full ${l1EstimatedTokens > L1_TOKEN_BUDGET ? 'bg-amber-500' : 'bg-zinc-900 dark:bg-zinc-100'}`}
                style={{ width: `${Math.min(100, (l1EstimatedTokens / L1_TOKEN_BUDGET) * 100)}%` }}
              />
            </div>
          </div>
        </div>
      ))}

      {/* Live Two-Stage Recall Debugger */}
      {advanced && memSource?.source === 'live' && (
        <MemoryRecallSandbox activeWorkspaceDir={activeWorkspaceDir} onToast={onToast} />
      )}
    </>
  );
}
