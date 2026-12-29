import type { DomainState } from '../../services/httpClient';
import { useMemo } from 'react';
import { AlertTriangle, Archive, BookOpen, Brain, Inbox, UserCheck } from 'lucide-react';
import type { MemoryRecord } from '@harness/api-contracts';
import { type ExperienceNote } from '../../api';
import { MemoryCardItem } from './MemoryCardItem';
import type { KnowledgeView } from './memoryViews';

export function MemoryCardViews({
  children, memSource, view, setView, memories, activeMemories, sopMemories, pendingInboxCount, notes, refreshMemoryCards,
  onToast,
}: {
  children: React.ReactNode;
  memSource?: DomainState;
  view: KnowledgeView;
  setView: (value: KnowledgeView) => void;
  memories: MemoryRecord[];
  activeMemories: MemoryRecord[];
  sopMemories: MemoryRecord[];
  pendingInboxCount: number;
  notes: ExperienceNote[];
  refreshMemoryCards: () => Promise<void>;
  onToast: (msg: string, err?: boolean) => void;
}) {
  const archivedMemories = useMemo(
    () => memories.filter((m) => m.status === 'archived'),
    [memories],
  );
  const preferenceMemories = useMemo(
    () => activeMemories.filter((m) => m.scope === 'user' || m.kind === 'preference'),
    [activeMemories],
  );
  const factMemories = useMemo(
    () =>
      activeMemories.filter(
        (m) =>
          m.scope !== 'user' &&
          m.kind !== 'preference' &&
          m.kind !== 'pitfall' &&
          m.kind !== 'sop',
      ),
    [activeMemories],
  );
  const pitfallMemories = useMemo(
    () => activeMemories.filter((m) => m.kind === 'pitfall'),
    [activeMemories],
  );
  const navTabs: Array<{ id: KnowledgeView; label: string; count: number; icon: typeof Brain }> = [
    { id: 'preferences', label: '用户习惯', count: preferenceMemories.length, icon: UserCheck },
    { id: 'facts', label: '项目事实', count: factMemories.length, icon: Brain },
    { id: 'pitfalls', label: '避坑规则', count: pitfallMemories.length, icon: AlertTriangle },
    { id: 'wiki', label: '常用流程与知识', count: notes.length + sopMemories.length, icon: BookOpen },
    { id: 'inbox', label: '待审核', count: pendingInboxCount, icon: Inbox },
    { id: 'archived', label: '历史与归档', count: archivedMemories.length, icon: Archive },
  ];

  const currentMemoryList =
    view === 'preferences'
      ? preferenceMemories
      : view === 'facts'
        ? factMemories
        : view === 'pitfalls'
          ? pitfallMemories
          : view === 'archived'
            ? archivedMemories
            : [];

  return (
    <>
      {/* Primary View Switcher */}
      <div className="flex flex-wrap items-center gap-1 p-1 rounded-xl bg-zinc-100 dark:bg-zinc-900 border border-zinc-200/80 dark:border-zinc-800 text-xs w-fit max-w-full">
        {navTabs.map(({ id, label, count, icon: Icon }) => (
          <button
            key={id}
            type="button"
            onClick={() => setView(id)}
            className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg font-medium transition ${
              view === id
                ? 'bg-white dark:bg-zinc-800 text-zinc-900 dark:text-zinc-100 shadow-2xs'
                : 'text-zinc-500 hover:text-zinc-800 dark:hover:text-zinc-200'
            }`}
          >
            <Icon className="w-3.5 h-3.5" />
            <span>{label}</span>
            <span className="text-[10px] px-1.5 py-0.5 rounded-full bg-zinc-200/70 dark:bg-zinc-700/70 tabular-nums">
              {count}
            </span>
          </button>
        ))}
      </div>
      {children}
      {/* Memory Card Views: preferences / facts / pitfalls / archived */}
      {(view === 'preferences' || view === 'facts' || view === 'pitfalls' || view === 'archived') && (
        <div className="space-y-3">
          {memSource?.source !== 'live' ? null : currentMemoryList.length === 0 ? (
            <div className="rounded-2xl border border-dashed border-zinc-200 dark:border-zinc-800 p-10 text-center text-xs text-zinc-400">
              该分类下暂无记忆卡片
            </div>
          ) : (
            currentMemoryList.map((m) => (
              <MemoryCardItem key={m.id} memory={m} onMutated={refreshMemoryCards} onToast={onToast} />
            ))
          )}
        </div>
      )}
    </>
  );
}
