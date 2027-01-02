import { LoadStatus } from '../components/LoadStatus';
import { type DomainState } from '../services/httpClient';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { Check, X } from 'lucide-react';
import type { EvolutionInboxItem, MemoryCardKind, MemoryRecord, MemoryScope } from '@harness/api-contracts';
import { type ExperienceNote } from '../api';
import { memoryApi, type MemoryPrivacySettingsView } from '../services/workbenchApi';
import { splitTags, type KnowledgeView } from '../components/memory/memoryViews';
import { WikiHistory } from '../components/memory/WikiHistory';
import { MarkdownMemory, type MemoryTab } from '../components/memory/MarkdownMemory';
import { MemoryControls } from '../components/memory/MemoryControls';
import { MemoryCardViews } from '../components/memory/MemoryCardViews';

export function NotesPage({
  notes,
  activeWorkspaceDir,
  onRefresh,
  onToast,
}: {
  notes: ExperienceNote[];
  activeWorkspaceDir?: string;
  onRefresh: () => Promise<void>;
  onToast: (msg: string, err?: boolean) => void;
}) {
  const [tab, setTab] = useState<MemoryTab>('user');
  const [view, setView] = useState<KnowledgeView>('facts');

  // O-Memory V2 state
  const [memories, setMemories] = useState<MemoryRecord[]>([]);
  const [privacyState, setPrivacyState] = useState<DomainState>();
  const [memSource, setMemSource] = useState<DomainState>();
  const [creatingMem, setCreatingMem] = useState(false);
  const [newMemScope, setNewMemScope] = useState<MemoryScope>(activeWorkspaceDir ? 'project' : 'user');
  const [newMemKind, setNewMemKind] = useState<MemoryCardKind>('fact');
  const [newMemTitle, setNewMemTitle] = useState('');
  const [newMemSubject, setNewMemSubject] = useState('');
  const [newMemPredicate, setNewMemPredicate] = useState('');
  const [newMemContent, setNewMemContent] = useState('');
  const [newMemTags, setNewMemTags] = useState('');
  const [newMemPinned, setNewMemPinned] = useState(false);
  const [conflictHint, setConflictHint] = useState<MemoryRecord[] | null>(null);

  const [inbox, setInbox] = useState<EvolutionInboxItem[]>([]);
  const [inboxSource, setInboxSource] = useState<DomainState>();
  const [privacy, setPrivacy] = useState<MemoryPrivacySettingsView | null>(null);
  const loadMemoryData = useCallback(async () => {
    const [mRes, iRes, pRes] = await Promise.all([
      memoryApi.listMemories({ workspaceDir: activeWorkspaceDir }),
      memoryApi.listEvolutionInbox(activeWorkspaceDir),
      memoryApi.getPrivacy(),
    ]);
    setMemories(mRes.data);
    setMemSource(mRes);
    setInbox(iRes.data);
    setInboxSource(iRes);
    setPrivacyState(pRes);
    setPrivacy(pRes.data);
    return mRes;
  }, [activeWorkspaceDir]);

  useEffect(() => {
    void loadMemoryData();
  }, [loadMemoryData]);

  const activeMemories = useMemo(
    () => memories.filter((m) => (m.status ?? 'active') === 'active'),
    [memories],
  );
  const sopMemories = useMemo(
    () => activeMemories.filter((m) => m.kind === 'sop'),
    [activeMemories],
  );
  const pendingInboxCount = inbox.filter((i) => i.status === 'pending').length;

  function openNewMemoryForm(defaultKind: MemoryCardKind, defaultScope: MemoryScope, defaultPin = false) {
    setNewMemKind(defaultKind);
    setNewMemScope(defaultScope);
    setNewMemPinned(defaultPin);
    setConflictHint(null);
    setCreatingMem(true);
  }

  async function refreshMemoryCards() {
    const result = await loadMemoryData();
    if (result.source !== 'live') throw new Error(result.error);
  }

  async function handleSaveMemory() {
    if (!newMemTitle.trim() || !newMemContent.trim()) return;
    try {
      const res = await memoryApi.saveMemory({
        scope: newMemScope,
        kind: newMemKind,
        subject: newMemSubject.trim() || undefined,
        predicate: newMemPredicate.trim() || undefined,
        title: newMemTitle.trim(),
        content: newMemContent.trim(),
        tags: splitTags(newMemTags),
        pinned: newMemPinned,
        workspaceDir: activeWorkspaceDir,
      });
      setCreatingMem(false);
      setNewMemTitle('');
      setNewMemSubject('');
      setNewMemPredicate('');
      setNewMemContent('');
      setNewMemTags('');
      setNewMemPinned(false);
      const refreshed = await loadMemoryData();
      if (!refreshed.data.some(memory => memory.id === res.data.id)) throw new Error('未能确认记忆已保存');
      if (res.conflicts && res.conflicts.length > 0) {
        setConflictHint(res.conflicts);
        onToast(`已保存记忆，检测到 ${res.conflicts.length} 条同主题候选冲突，可考虑使用「替代升级」`);
      } else {
        setConflictHint(null);
        onToast('已保存记忆卡片');
      }
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), true);
    }
  }

  async function handleDecideInbox(id: string, action: 'accept' | 'dismiss') {
    try {
      await memoryApi.decideInboxItem(id, { action });
      onToast(action === 'accept' ? '已采纳并转正' : '已忽略该候选');
      await loadMemoryData();
      await onRefresh();
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), true);
    }
  }

  return (
    <div id="knowledge-top" className="max-w-5xl mx-auto px-6 py-7 space-y-6">
      <MemoryControls
        advanced={tab === 'advanced'}
        view={view}
        notes={notes}
        activeWorkspaceDir={activeWorkspaceDir}
        activeMemories={activeMemories}
        privacy={privacy}
        setPrivacy={setPrivacy}
        privacyState={privacyState}
        memSource={memSource}
        openNewMemoryForm={openNewMemoryForm}
        loadMemoryData={loadMemoryData}
        onRefresh={onRefresh}
        onToast={onToast}
      >
        <MarkdownMemory workspaceDir={activeWorkspaceDir} tab={tab} setTab={setTab} onToast={onToast} />
      </MemoryControls>
      <div hidden={tab !== 'advanced'} className="space-y-6">
      <MemoryCardViews
        memSource={memSource}
        view={view}
        setView={setView}
        memories={memories}
        activeMemories={activeMemories}
        sopMemories={sopMemories}
        pendingInboxCount={pendingInboxCount}
        notes={notes}
        refreshMemoryCards={refreshMemoryCards}
        onToast={onToast}
      >
        {/* Create Memory Card Form */}
        {creatingMem && (
          <div className="rounded-2xl border border-zinc-200 dark:border-zinc-700 bg-white dark:bg-[#16161a] p-5 space-y-3 text-xs shadow-sm">
            <div className="flex items-center justify-between font-semibold text-sm">
              <span>新增记忆</span>
              <button data-oa-tip="" aria-label="取消创建记忆" type="button" onClick={() => setCreatingMem(false)} className="text-zinc-400">
                <X className="w-4 h-4" />
              </button>
            </div>
            <div className="grid sm:grid-cols-4 gap-3">
              <select
                value={newMemKind}
                onChange={(e) => setNewMemKind(e.target.value as MemoryCardKind)}
                className="rounded-xl border border-zinc-200 dark:border-zinc-700 bg-white dark:bg-zinc-900 px-3 py-2"
              >
                <option value="preference">用户习惯</option>
                <option value="fact">项目事实</option>
                <option value="decision">架构决策</option>
                <option value="pitfall">避坑规则</option>
                <option value="sop">常用流程</option>
              </select>
              <select
                value={newMemScope}
                onChange={(e) => setNewMemScope(e.target.value as MemoryScope)}
                className="rounded-xl border border-zinc-200 dark:border-zinc-700 bg-white dark:bg-zinc-900 px-3 py-2"
              >
                <option value="user">用户全局</option>
                {activeWorkspaceDir && <option value="project">项目共享</option>}
                {activeWorkspaceDir && <option value="workspace">当前工作区</option>}
              </select>
              <input
                value={newMemSubject}
                onChange={(e) => setNewMemSubject(e.target.value)}
                placeholder="主题（可选）"
                className="rounded-xl border border-zinc-200 dark:border-zinc-700 bg-transparent px-3 py-2"
              />
              <input
                value={newMemPredicate}
                onChange={(e) => setNewMemPredicate(e.target.value)}
                placeholder="属性（可选）"
                className="rounded-xl border border-zinc-200 dark:border-zinc-700 bg-transparent px-3 py-2"
              />
            </div>
            <div className="grid sm:grid-cols-2 gap-3">
              <input
                value={newMemTitle}
                onChange={(e) => setNewMemTitle(e.target.value)}
                placeholder="标题"
                className="rounded-xl border border-zinc-200 dark:border-zinc-700 bg-transparent px-3 py-2"
              />
              <input
                value={newMemTags}
                onChange={(e) => setNewMemTags(e.target.value)}
                placeholder="标签（逗号分隔）"
                className="rounded-xl border border-zinc-200 dark:border-zinc-700 bg-transparent px-3 py-2"
              />
            </div>
            <textarea
              value={newMemContent}
              onChange={(e) => setNewMemContent(e.target.value)}
              rows={3}
              placeholder="记忆内容..."
              className="w-full rounded-xl border border-zinc-200 dark:border-zinc-700 bg-transparent p-3"
            />
            <div className="flex flex-wrap items-center justify-between gap-3">
              <label className="inline-flex items-center gap-2 text-zinc-600 dark:text-zinc-300 cursor-pointer">
                <input
                  type="checkbox"
                  checked={newMemPinned}
                  onChange={(e) => setNewMemPinned(e.target.checked)}
                  className="rounded accent-zinc-900 dark:accent-zinc-100"
                />
                <span>置顶为 L1 常驻记忆</span>
              </label>
              <button
                type="button"
                disabled={!newMemTitle.trim() || !newMemContent.trim()}
                onClick={() => void handleSaveMemory()}
                className="px-4 py-2 rounded-xl bg-zinc-900 hover:bg-zinc-800 dark:bg-zinc-100 dark:hover:bg-zinc-200 text-white dark:text-zinc-900 font-medium disabled:opacity-40"
              >
                保存
              </button>
            </div>
          </div>
        )}

        {conflictHint && conflictHint.length > 0 && (
          <div className="rounded-2xl border border-amber-300 dark:border-amber-800 bg-amber-50/70 dark:bg-amber-950/30 p-3.5 text-xs space-y-1.5">
            <div className="flex items-center justify-between">
              <span className="font-semibold text-amber-800 dark:text-amber-200">
                检测到同主题同属性（Subject + Predicate）既有生效记忆，建议对旧卡片执行「替代升级」以保持双时间轴一致
              </span>
              <button data-oa-tip="" aria-label="关闭冲突提示" type="button" onClick={() => setConflictHint(null)} className="text-amber-600">
                <X className="w-3.5 h-3.5" />
              </button>
            </div>
            <div className="text-amber-700 dark:text-amber-300">
              {conflictHint.map((c) => `${c.title} (${c.id})`).join(' | ')}
            </div>
          </div>
        )}

      </MemoryCardViews>
      <WikiHistory
        view={view}
        notes={notes}
        sopMemories={sopMemories}
        onToast={onToast}
        onRefresh={onRefresh}
        refreshMemoryCards={refreshMemoryCards}
      />
      {/* View: Auto-Distilled Evolution Inbox */}
      {view === 'inbox' && (
        <div className="space-y-3">
          {inboxSource?.source !== 'live' ? (
            <LoadStatus label="自动沉淀队列" state={inboxSource} retry={loadMemoryData} />
          ) : inbox.length === 0 ? (
            <div className="rounded-2xl border border-dashed border-zinc-200 dark:border-zinc-800 p-10 text-center text-xs text-zinc-400">
              当前没有待审核的自动沉淀建议
            </div>
          ) : (
            inbox.map((item) => (
              <div
                key={item.id}
                className="rounded-2xl border border-zinc-200/90 dark:border-zinc-800 bg-white dark:bg-[#16161a] p-4 space-y-2 text-xs"
              >
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <span className="font-semibold text-sm text-zinc-900 dark:text-zinc-100">{item.title}</span>
                    <span className="text-[10px] px-2 py-0.5 rounded-full bg-zinc-100 dark:bg-zinc-800 text-zinc-500">
                      {item.kind}
                    </span>
                  </div>
                  <span className="text-[11px] text-zinc-400 tabular-nums">
                    状态: {item.status} | 置信度 {Math.round(item.confidence * 100)}%
                  </span>
                </div>
                <p className="text-zinc-600 dark:text-zinc-300 leading-relaxed">{item.summary}</p>
                {item.status === 'pending' && (
                  <div className="flex items-center justify-end gap-2 pt-1">
                    <button
                      type="button"
                      onClick={() => void handleDecideInbox(item.id, 'dismiss')}
                      className="px-3 py-1.5 rounded-lg border border-zinc-200 dark:border-zinc-700 text-zinc-500 hover:text-zinc-900 dark:hover:text-zinc-100"
                    >
                      忽略
                    </button>
                    <button
                      type="button"
                      onClick={() => void handleDecideInbox(item.id, 'accept')}
                      className="inline-flex items-center gap-1 px-3 py-1.5 rounded-lg bg-zinc-900 hover:bg-zinc-800 dark:bg-zinc-100 dark:hover:bg-zinc-200 text-white dark:text-zinc-900 font-medium"
                    >
                      <Check className="w-3.5 h-3.5" />
                      采纳
                    </button>
                  </div>
                )}
              </div>
            ))
          )}
        </div>
      )}
      </div>
    </div>
  );
}
