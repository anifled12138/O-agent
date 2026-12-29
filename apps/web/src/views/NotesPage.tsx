import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  Archive,
  BookOpen,
  Brain,
  Check,
  Download,
  Inbox,
  PauseCircle,
  Pin,
  PlayCircle,
  Plus,
  Sparkles,
  Trash2,
  UserCheck,
  X,
} from 'lucide-react';
import type {
  EvolutionInboxItem,
  MemoryCardKind,
  MemoryRecord,
  MemoryScope,
} from '@harness/api-contracts';
import { apiFetch, type ExperienceNote } from '../api';
import {
  memoryApi,
  type DataSourceKind,
  type MemoryPrivacySettingsView,
} from '../services/workbenchApi';
import { MemoryRecallSandbox } from '../components/memory/MemoryRecallSandbox';
import { MemoryCardItem } from '../components/memory/MemoryCardItem';
import { copyTextToClipboard } from '../utils/clipboard';

type KnowledgeView = 'preferences' | 'facts' | 'pitfalls' | 'wiki' | 'inbox' | 'archived';

const L1_TOKEN_BUDGET = 400;

function estimateTokensApprox(text: string): number {
  let cjk = 0;
  for (const ch of text) {
    if (/[\u4e00-\u9fff]/.test(ch)) cjk += 1;
  }
  const rest = text.length - cjk;
  return Math.ceil(cjk * 1.1 + rest / 3.5);
}

export function NotesPage({
  notes,
  activeWorkspaceDir,
  contractMock = false,
  onToggleContractMock,
  onRefresh,
  onToast,
}: {
  notes: ExperienceNote[];
  activeWorkspaceDir?: string;
  contractMock?: boolean;
  onToggleContractMock?: () => void;
  onRefresh: () => Promise<void>;
  onToast: (msg: string, err?: boolean) => void;
}) {
  const [view, setView] = useState<KnowledgeView>('facts');

  // Wiki notes state (100% existing capability)
  const [creating, setCreating] = useState(false);
  const [title, setTitle] = useState('');
  const [content, setContent] = useState('');
  const [editing, setEditing] = useState<ExperienceNote>();
  const [tags, setTags] = useState('');
  const [systems, setSystems] = useState('');
  const [tools, setTools] = useState('');
  const [history, setHistory] = useState<{ id: string; rows: ExperienceNote[] }>();
  const [busy, setBusy] = useState(false);

  // O-Memory V2 state
  const [memories, setMemories] = useState<MemoryRecord[]>([]);
  const [memSource, setMemSource] = useState<DataSourceKind>('unavailable');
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
  const [inboxSource, setInboxSource] = useState<DataSourceKind>('unavailable');
  const [privacy, setPrivacy] = useState<MemoryPrivacySettingsView | null>(null);
  const [exportingMd, setExportingMd] = useState(false);
  const [migratingNotes, setMigratingNotes] = useState(false);

  const split = (value: string) => value.split(/[,，]/).map((x) => x.trim()).filter(Boolean);

  const loadMemoryData = useCallback(async () => {
    const [mRes, iRes, pRes] = await Promise.all([
      memoryApi.listMemories({ workspaceDir: activeWorkspaceDir }),
      memoryApi.listEvolutionInbox(activeWorkspaceDir),
      memoryApi.getPrivacy().catch(() => ({ data: null, source: 'unavailable' as DataSourceKind })),
    ]);
    setMemories(mRes.data);
    setMemSource(mRes.source);
    setInbox(iRes.data);
    setInboxSource(iRes.source);
    setPrivacy(pRes.data);
  }, [activeWorkspaceDir, contractMock]);

  useEffect(() => {
    void loadMemoryData();
  }, [loadMemoryData]);

  const activeMemories = useMemo(
    () => memories.filter((m) => (m.status ?? 'active') === 'active'),
    [memories],
  );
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
  const sopMemories = useMemo(
    () => activeMemories.filter((m) => m.kind === 'sop'),
    [activeMemories],
  );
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
  const pendingInboxCount = inbox.filter((i) => i.status === 'pending').length;

  function openNewMemoryForm(defaultKind: MemoryCardKind, defaultScope: MemoryScope, defaultPin = false) {
    setNewMemKind(defaultKind);
    setNewMemScope(defaultScope);
    setNewMemPinned(defaultPin);
    setConflictHint(null);
    setCreatingMem(true);
  }

  function openEditor(note?: ExperienceNote) {
    setEditing(note);
    setTitle(note?.title ?? '');
    setContent(note?.content ?? '');
    setTags(note?.tags.join(', ') ?? '');
    setSystems(note?.envConstraints?.os?.join(', ') ?? '');
    setTools(note?.envConstraints?.requiredCapabilities?.join(', ') ?? '');
    setCreating(true);
  }

  async function revisions(id: string, version?: number) {
    try {
      if (version !== undefined) {
        await apiFetch('/api/v2/notes/' + encodeURIComponent(id) + '/restore/' + version, { method: 'POST' });
        setHistory(undefined);
        await onRefresh();
        onToast('历史内容已恢复为新版本');
      } else {
        const res = await apiFetch<{ history: ExperienceNote[] }>('/api/v2/notes/' + encodeURIComponent(id) + '/history');
        setHistory({ id, rows: res.history });
      }
    } catch (error) {
      onToast(String(error), true);
    }
  }

  async function handleSave() {
    if (!title.trim() || !content.trim()) return;
    setBusy(true);
    try {
      await apiFetch('/api/v2/notes', {
        method: 'POST',
        body: JSON.stringify({
          ...editing,
          title: title.trim(),
          content: content.trim(),
          enabled: editing?.enabled ?? true,
          tags: split(tags),
          envConstraints: { ...editing?.envConstraints, os: split(systems), requiredCapabilities: split(tools) },
        }),
      });
      setTitle('');
      setContent('');
      setCreating(false);
      setHistory(undefined);
      await onRefresh();
      onToast('已保存知识版本');
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), true);
    } finally {
      setBusy(false);
    }
  }

  async function handleToggle(note: ExperienceNote) {
    await apiFetch('/api/v2/notes', {
      method: 'POST',
      body: JSON.stringify({ ...note, enabled: !note.enabled }),
    });
    await onRefresh();
  }

  async function handleDelete(id: string) {
    await apiFetch(`/api/v2/notes/${id}`, { method: 'DELETE' });
    await onRefresh();
    onToast('已删除笔记');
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
        tags: split(newMemTags),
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
      if (res.conflicts && res.conflicts.length > 0) {
        setConflictHint(res.conflicts);
        onToast(`已保存记忆，检测到 ${res.conflicts.length} 条同主题候选冲突，可考虑使用「替代升级」`);
      } else {
        setConflictHint(null);
        onToast('已保存记忆卡片');
      }
      await loadMemoryData();
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), true);
    }
  }

  async function handleToggleAutoLearn() {
    if (!privacy) return;
    try {
      const next = await memoryApi.updatePrivacy({ autoLearnPaused: !privacy.autoLearnPaused });
      setPrivacy(next);
      onToast(next.autoLearnPaused ? '已暂停后台自动学习提炼' : '已恢复后台自动学习提炼');
    } catch (err) {
      onToast(err instanceof Error ? err.message : '更新隐私设置失败', true);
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
    <div id="knowledge-top" className="max-w-5xl mx-auto px-6 py-7 space-y-6">
      {/* Header + L1 Budget + Privacy Controls */}
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="space-y-1">
          <h1 className="text-xl font-semibold text-zinc-900 dark:text-zinc-100">记忆与知识中心</h1>
          <p className="text-xs text-zinc-500 dark:text-zinc-400">
            四层记忆与双时间轴知识库：L1 置顶核心习惯受 400 Token 预算保护不破坏 KV Cache，L2 项目知识与避坑规则按需两段式召回。
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2 text-xs">
          {privacy && (
            <button
              type="button"
              onClick={() => void handleToggleAutoLearn()}
              className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl border font-medium transition ${
                privacy.autoLearnPaused
                  ? 'border-amber-300 dark:border-amber-800 bg-amber-50 dark:bg-amber-950/30 text-amber-700 dark:text-amber-300'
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
          {notes.length > 0 && memSource === 'live' && (
            <button
              type="button"
              disabled={migratingNotes}
              onClick={() => void handleMigrateLegacyNotes()}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl border border-indigo-200 dark:border-indigo-800 text-indigo-600 dark:text-indigo-300 bg-indigo-50/50 dark:bg-indigo-950/20 font-medium disabled:opacity-40"
            >
              <Sparkles className="w-3.5 h-3.5" />
              {migratingNotes ? '归并中...' : `归并 ${notes.length} 条旧笔记`}
            </button>
          )}
          {memSource !== 'unavailable' && (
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
              新增记忆卡片
            </button>
          )}
        </div>
      </div>

      {/* L1 KV-Cache Core Budget Strip */}
      <div className="rounded-2xl border border-zinc-200/80 dark:border-zinc-800 bg-white dark:bg-[#16161a] px-4 py-3 flex flex-wrap items-center justify-between gap-3 text-xs">
        <div className="flex items-center gap-2.5">
          <Pin className="w-4 h-4 text-emerald-500 shrink-0" />
          <div>
            <span className="font-semibold text-zinc-900 dark:text-zinc-100">
              L1 常驻核心记忆快照 ({pinnedL1.length} 条置顶)
            </span>
            <span className="text-zinc-500 ml-2">
              仅置顶项进入稳定 System Prompt 前缀，按 ID 确定性排序，零时间戳扰动
            </span>
          </div>
        </div>
        <div className="flex items-center gap-2.5 tabular-nums">
          <span
            className={`font-mono font-medium ${
              l1EstimatedTokens > L1_TOKEN_BUDGET
                ? 'text-amber-600 dark:text-amber-400'
                : 'text-emerald-600 dark:text-emerald-400'
            }`}
          >
            约 {l1EstimatedTokens} / {L1_TOKEN_BUDGET} Tokens
          </span>
          <div className="w-24 h-1.5 rounded-full bg-zinc-100 dark:bg-zinc-800 overflow-hidden">
            <div
              className={`h-full ${l1EstimatedTokens > L1_TOKEN_BUDGET ? 'bg-amber-500' : 'bg-emerald-500'}`}
              style={{ width: `${Math.min(100, (l1EstimatedTokens / L1_TOKEN_BUDGET) * 100)}%` }}
            />
          </div>
        </div>
      </div>

      {/* Live Two-Stage Recall Debugger */}
      {memSource !== 'unavailable' && (
        <MemoryRecallSandbox activeWorkspaceDir={activeWorkspaceDir} onToast={onToast} />
      )}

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

      {/* Create Memory Card Form */}
      {creatingMem && (
        <div className="rounded-2xl border border-indigo-200 dark:border-indigo-900/60 bg-white dark:bg-[#16161a] p-5 space-y-3 text-xs shadow-sm">
          <div className="flex items-center justify-between font-semibold text-sm">
            <span>新增结构化记忆卡片</span>
            <button type="button" onClick={() => setCreatingMem(false)} className="text-zinc-400">
              <X className="w-4 h-4" />
            </button>
          </div>
          <div className="grid sm:grid-cols-4 gap-3">
            <select
              value={newMemKind}
              onChange={(e) => setNewMemKind(e.target.value as MemoryCardKind)}
              className="rounded-xl border border-zinc-200 dark:border-zinc-700 bg-white dark:bg-zinc-900 px-3 py-2"
            >
              <option value="preference">用户习惯 (preference)</option>
              <option value="fact">项目事实 (fact)</option>
              <option value="decision">架构决策 (decision)</option>
              <option value="pitfall">避坑规则 (pitfall)</option>
              <option value="sop">常用流程 (sop)</option>
            </select>
            <select
              value={newMemScope}
              onChange={(e) => setNewMemScope(e.target.value as MemoryScope)}
              className="rounded-xl border border-zinc-200 dark:border-zinc-700 bg-white dark:bg-zinc-900 px-3 py-2"
            >
              <option value="user">用户全局 (user)</option>
              {activeWorkspaceDir && <option value="project">项目共享 (project)</option>}
              {activeWorkspaceDir && <option value="workspace">当前 Worktree (workspace)</option>}
            </select>
            <input
              value={newMemSubject}
              onChange={(e) => setNewMemSubject(e.target.value)}
              placeholder="主题 Subject（可选，用于冲突识别）"
              className="rounded-xl border border-zinc-200 dark:border-zinc-700 bg-transparent px-3 py-2"
            />
            <input
              value={newMemPredicate}
              onChange={(e) => setNewMemPredicate(e.target.value)}
              placeholder="属性 Predicate（可选，如 framework）"
              className="rounded-xl border border-zinc-200 dark:border-zinc-700 bg-transparent px-3 py-2"
            />
          </div>
          <div className="grid sm:grid-cols-2 gap-3">
            <input
              value={newMemTitle}
              onChange={(e) => setNewMemTitle(e.target.value)}
              placeholder="记忆标题（例如：后端 HTTP 框架采用 Hono）"
              className="rounded-xl border border-zinc-200 dark:border-zinc-700 bg-transparent px-3 py-2"
            />
            <input
              value={newMemTags}
              onChange={(e) => setNewMemTags(e.target.value)}
              placeholder="标签（逗号分隔，例如：backend, hono）"
              className="rounded-xl border border-zinc-200 dark:border-zinc-700 bg-transparent px-3 py-2"
            />
          </div>
          <textarea
            value={newMemContent}
            onChange={(e) => setNewMemContent(e.target.value)}
            rows={3}
            placeholder="记忆正文内容（落盘前会自动过滤 Bearer / Secret 等敏感凭据）..."
            className="w-full rounded-xl border border-zinc-200 dark:border-zinc-700 bg-transparent p-3"
          />
          <div className="flex flex-wrap items-center justify-between gap-3">
            <label className="inline-flex items-center gap-2 text-zinc-600 dark:text-zinc-300 cursor-pointer">
              <input
                type="checkbox"
                checked={newMemPinned}
                onChange={(e) => setNewMemPinned(e.target.checked)}
                className="rounded"
              />
              <span>置顶为 L1 核心记忆（常驻 System Prompt 前缀，不建议勾选过多以保持在 400 Token 内）</span>
            </label>
            <button
              type="button"
              disabled={!newMemTitle.trim() || !newMemContent.trim()}
              onClick={() => void handleSaveMemory()}
              className="px-4 py-2 rounded-xl bg-indigo-600 hover:bg-indigo-500 text-white font-medium disabled:opacity-40"
            >
              保存记忆卡片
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
            <button type="button" onClick={() => setConflictHint(null)} className="text-amber-600">
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
          <div className="text-amber-700 dark:text-amber-300">
            {conflictHint.map((c) => `${c.title} (${c.id})`).join(' | ')}
          </div>
        </div>
      )}

      {/* Memory Card Views: preferences / facts / pitfalls / archived */}
      {(view === 'preferences' || view === 'facts' || view === 'pitfalls' || view === 'archived') && (
        <div className="space-y-3">
          {memSource === 'unavailable' ? (
            <div className="rounded-2xl border border-dashed border-zinc-200 dark:border-zinc-800 p-10 text-center space-y-3">
              <Brain className="w-8 h-8 text-zinc-300 dark:text-zinc-700 mx-auto" />
              <div className="text-sm font-medium text-zinc-700 dark:text-zinc-200">
                当前未连接到长期记忆后端
              </div>
              {onToggleContractMock && (
                <button
                  type="button"
                  onClick={onToggleContractMock}
                  className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-zinc-900 dark:bg-zinc-100 text-white dark:text-zinc-900 text-xs font-medium"
                >
                  <Sparkles className="w-3.5 h-3.5" />
                  开启契约预览
                </button>
              )}
            </div>
          ) : currentMemoryList.length === 0 ? (
            <div className="rounded-2xl border border-dashed border-zinc-200 dark:border-zinc-800 p-10 text-center text-xs text-zinc-400">
              该分类下暂无记忆卡片
            </div>
          ) : (
            currentMemoryList.map((m) => (
              <MemoryCardItem key={m.id} memory={m} onMutated={loadMemoryData} onToast={onToast} />
            ))
          )}
        </div>
      )}

      {/* View: SOP & Versioned Domain Wiki Notes */}
      {view === 'wiki' && (
        <div className="space-y-5">
          {sopMemories.length > 0 && (
            <div className="space-y-3">
              <div className="text-xs font-semibold text-zinc-500">已转正的常用流程 (SOP 记忆卡片)</div>
              {sopMemories.map((m) => (
                <MemoryCardItem key={m.id} memory={m} onMutated={loadMemoryData} onToast={onToast} />
              ))}
            </div>
          )}

          <div className="space-y-4">
            <div className="flex items-center justify-between text-xs text-zinc-500">
              <span>版本化领域知识：启用后按标题、标签、系统与必需工具自动匹配。</span>
              <button
                type="button"
                onClick={() => openEditor()}
                className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-zinc-900 dark:bg-zinc-100 text-white dark:text-zinc-900 text-xs font-medium hover:opacity-90 shrink-0"
              >
                <Plus className="w-3.5 h-3.5" />
                新建领域笔记
              </button>
            </div>

            {creating && (
              <div className="rounded-2xl border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-[#16161a] p-5 space-y-3 shadow-sm">
                <div className="flex items-center justify-between">
                  <span className="text-sm font-medium">
                    {editing ? `编辑知识 (v${editing.version})` : '新增知识'}
                  </span>
                  <button type="button" onClick={() => setCreating(false)} className="text-zinc-400 hover:text-zinc-700">
                    <X className="w-4 h-4" />
                  </button>
                </div>
                <input
                  value={title}
                  onChange={(e) => setTitle(e.target.value)}
                  placeholder="笔记标题（例如：部署 Ubuntu 服务的标准步骤）"
                  className="w-full rounded-xl border border-zinc-200 dark:border-zinc-700 bg-zinc-50 dark:bg-zinc-950 px-3 py-2 text-sm"
                />
                <div className="grid gap-3 sm:grid-cols-3 text-xs text-zinc-500">
                  {(
                    [
                      ['匹配标签', tags, setTags, '部署，构建'],
                      ['系统限制', systems, setSystems, 'win32, linux, darwin'],
                      ['必需工具', tools, setTools, 'read_file, run_command'],
                    ] as const
                  ).map(([label, value, set, hint]) => (
                    <label key={label}>
                      {label}
                      <input
                        value={value}
                        onChange={(e) => set(e.target.value)}
                        placeholder={hint}
                        className="mt-1 w-full rounded-lg border border-zinc-200 dark:border-zinc-700 bg-transparent p-2 text-zinc-900 dark:text-zinc-100"
                      />
                    </label>
                  ))}
                </div>
                <textarea
                  value={content}
                  onChange={(e) => setContent(e.target.value)}
                  rows={5}
                  placeholder="写下希望助手记住的规范、命令或避坑注意事项..."
                  className="w-full rounded-xl border border-zinc-200 dark:border-zinc-700 bg-zinc-50 dark:bg-zinc-950 p-3 text-sm"
                />
                <div className="flex justify-end items-center">
                  <span className="mr-auto text-xs text-zinc-500 tabular-nums">
                    {title.trim().length + content.trim().length + 8} / 3000 字符
                  </span>
                  <button
                    type="button"
                    onClick={() => void handleSave()}
                    disabled={
                      busy || !title.trim() || !content.trim() || title.trim().length + content.trim().length + 8 > 3000
                    }
                    className="px-4 py-2 rounded-xl bg-indigo-600 hover:bg-indigo-500 text-white text-xs font-medium disabled:opacity-40"
                  >
                    保存笔记
                  </button>
                </div>
              </div>
            )}

            {notes.length === 0 ? (
              <div className="rounded-2xl border border-dashed border-zinc-200 dark:border-zinc-800 p-10 text-center space-y-2">
                <BookOpen className="w-8 h-8 text-zinc-300 dark:text-zinc-700 mx-auto" />
                <div className="text-sm text-zinc-500">还没有领域知识笔记</div>
              </div>
            ) : (
              <div className="space-y-3">
                {notes.map((n) => (
                  <div
                    key={n.id}
                    className="rounded-2xl border border-zinc-200/90 dark:border-zinc-800 bg-white dark:bg-[#16161a] p-5 space-y-2.5"
                  >
                    <div className="flex items-center justify-between gap-3">
                      <h3 className="text-sm font-semibold text-zinc-900 dark:text-zinc-100">{n.title}</h3>
                      <div className="flex items-center gap-3">
                        <button
                          type="button"
                          onClick={() => void handleToggle(n)}
                          className={`text-xs px-2.5 py-1 rounded-full font-medium transition ${
                            n.enabled
                              ? 'bg-emerald-50 text-emerald-700 dark:bg-emerald-500/15 dark:text-emerald-300'
                              : 'bg-zinc-100 text-zinc-500 dark:bg-zinc-800 dark:text-zinc-400'
                          }`}
                        >
                          {n.enabled ? '生效中' : '已停用'}
                        </button>
                        <button
                          type="button"
                          onClick={() => void handleDelete(n.id)}
                          className="text-zinc-400 hover:text-rose-500"
                        >
                          <Trash2 className="w-4 h-4" />
                        </button>
                      </div>
                    </div>
                    <div className="flex flex-wrap items-center gap-3 text-xs text-zinc-500">
                      <span>v{n.version ?? 1}</span>
                      {n.tags.map((tag, i) => (
                        <span key={i}>#{tag}</span>
                      ))}
                      {n.envConstraints?.os?.length ? <span>系统 {n.envConstraints.os.join(' / ')}</span> : null}
                      {n.envConstraints?.requiredCapabilities?.length ? (
                        <span>依赖 {n.envConstraints.requiredCapabilities.join(', ')}</span>
                      ) : null}
                      <button
                        type="button"
                        className="ml-auto text-indigo-600 dark:text-indigo-300"
                        onClick={() => {
                          openEditor(n);
                          document.getElementById('knowledge-top')?.scrollIntoView();
                        }}
                      >
                        编辑
                      </button>
                      {(n.version ?? 1) > 1 && (
                        <button
                          type="button"
                          onClick={() => (history?.id === n.id ? setHistory(undefined) : void revisions(n.id))}
                        >
                          {history?.id === n.id ? '收起版本' : '版本历史'}
                        </button>
                      )}
                    </div>
                    <p className="text-sm text-zinc-600 dark:text-zinc-300 whitespace-pre-wrap break-words leading-relaxed">
                      {n.content}
                    </p>
                    {history?.id === n.id &&
                      history.rows.map((old) => (
                        <details key={old.version} className="border-t border-zinc-200 dark:border-zinc-700 pt-2 text-xs">
                          <summary className="cursor-pointer">
                            v{old.version} | {old.title} | {old.enabled ? '启用' : '停用'} | {new Date(old.updatedAt).toLocaleString()}
                          </summary>
                          <p className="my-2 whitespace-pre-wrap break-words">{old.content}</p>
                          <button
                            type="button"
                            className="text-indigo-600 dark:text-indigo-300"
                            onClick={() => void revisions(n.id, old.version)}
                          >
                            恢复这一版及启用状态
                          </button>
                        </details>
                      ))}
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      )}

      {/* View: Auto-Distilled Evolution Inbox */}
      {view === 'inbox' && (
        <div className="space-y-3">
          {inboxSource === 'contract_preview' && (
            <div className="inline-flex items-center gap-1.5 text-[11px] px-2.5 py-1 rounded-lg bg-amber-500/15 text-amber-700 dark:text-amber-300 font-medium">
              契约预览数据
            </div>
          )}
          {inboxSource === 'unavailable' ? (
            <div className="rounded-2xl border border-dashed border-zinc-200 dark:border-zinc-800 p-10 text-center text-xs text-zinc-400">
              当前未连接到自动沉淀队列
            </div>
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
                      className="inline-flex items-center gap-1 px-3 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white font-medium"
                    >
                      <Check className="w-3.5 h-3.5" />
                      一键采纳转正
                    </button>
                  </div>
                )}
              </div>
            ))
          )}
        </div>
      )}
    </div>
  );
}
