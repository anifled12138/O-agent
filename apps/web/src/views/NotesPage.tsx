import { useCallback, useEffect, useState } from 'react';
import { BookOpen, Brain, Check, Inbox, Plus, Sparkles, Trash2, X } from 'lucide-react';
import type { EvolutionInboxItem, MemoryRecord, MemoryScope } from '@harness/api-contracts';
import { apiFetch, type ExperienceNote } from '../api';
import { memoryApi, type DataSourceKind } from '../services/workbenchApi';

type KnowledgeTab = 'wiki' | 'memory' | 'inbox';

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
  const [tab, setTab] = useState<KnowledgeTab>('wiki');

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

  // Track 5 Memory + Evolution Inbox state
  const [memScope, setMemScope] = useState<MemoryScope | 'all'>('all');
  const [memories, setMemories] = useState<MemoryRecord[]>([]);
  const [memSource, setMemSource] = useState<DataSourceKind>('unavailable');
  const [creatingMem, setCreatingMem] = useState(false);
  const [newMemScope, setNewMemScope] = useState<MemoryScope>('project');
  const [newMemTitle, setNewMemTitle] = useState('');
  const [newMemContent, setNewMemContent] = useState('');
  const [newMemTags, setNewMemTags] = useState('');

  const [inbox, setInbox] = useState<EvolutionInboxItem[]>([]);
  const [inboxSource, setInboxSource] = useState<DataSourceKind>('unavailable');

  const split = (value: string) => value.split(/[,，]/).map((x) => x.trim()).filter(Boolean);

  const loadMemoryData = useCallback(async () => {
    const [mRes, iRes] = await Promise.all([
      memoryApi.listMemories(memScope === 'all' ? undefined : memScope, activeWorkspaceDir),
      memoryApi.listEvolutionInbox(activeWorkspaceDir),
    ]);
    setMemories(mRes.data);
    setMemSource(mRes.source);
    setInbox(iRes.data);
    setInboxSource(iRes.source);
  }, [memScope, activeWorkspaceDir, contractMock]);

  useEffect(() => {
    void loadMemoryData();
  }, [loadMemoryData]);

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
      await memoryApi.saveMemory({
        scope: newMemScope,
        title: newMemTitle.trim(),
        content: newMemContent.trim(),
        tags: split(newMemTags),
        workspaceDir: activeWorkspaceDir,
      });
      setCreatingMem(false);
      setNewMemTitle('');
      setNewMemContent('');
      setNewMemTags('');
      onToast('已保存持久化记忆');
      await loadMemoryData();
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

  const pendingInboxCount = inbox.filter((i) => i.status === 'pending').length;

  return (
    <div id="knowledge-top" className="max-w-4xl mx-auto px-6 py-7 space-y-6">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <h1 className="text-xl font-semibold text-zinc-900 dark:text-zinc-100">记忆与领域知识</h1>
          <p className="text-xs text-zinc-500 dark:text-zinc-400 mt-1">
            管理版本化领域知识、三层长期记忆（用户/项目/会话）以及任务完成后自动提炼的待审核沉淀队列。
          </p>
        </div>

        <div className="inline-flex items-center gap-1 p-1 rounded-xl bg-zinc-100 dark:bg-zinc-900 border border-zinc-200/80 dark:border-zinc-800 text-xs">
          <button
            type="button"
            onClick={() => setTab('wiki')}
            className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg font-medium transition ${
              tab === 'wiki'
                ? 'bg-white dark:bg-zinc-800 text-zinc-900 dark:text-zinc-100 shadow-2xs'
                : 'text-zinc-500 hover:text-zinc-800 dark:hover:text-zinc-200'
            }`}
          >
            <BookOpen className="w-3.5 h-3.5" />
            领域知识 ({notes.length})
          </button>
          <button
            type="button"
            onClick={() => setTab('memory')}
            className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg font-medium transition ${
              tab === 'memory'
                ? 'bg-white dark:bg-zinc-800 text-zinc-900 dark:text-zinc-100 shadow-2xs'
                : 'text-zinc-500 hover:text-zinc-800 dark:hover:text-zinc-200'
            }`}
          >
            <Brain className="w-3.5 h-3.5" />
            长期记忆 ({memories.length})
          </button>
          <button
            type="button"
            onClick={() => setTab('inbox')}
            className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg font-medium transition ${
              tab === 'inbox'
                ? 'bg-white dark:bg-zinc-800 text-zinc-900 dark:text-zinc-100 shadow-2xs'
                : 'text-zinc-500 hover:text-zinc-800 dark:hover:text-zinc-200'
            }`}
          >
            <Inbox className="w-3.5 h-3.5" />
            待审核沉淀 {pendingInboxCount > 0 ? `(${pendingInboxCount})` : ''}
          </button>
        </div>
      </div>

      {/* Tab 1: Existing Versioned Domain Wiki Notes */}
      {tab === 'wiki' && (
        <div className="space-y-4">
          <div className="flex items-center justify-between text-xs text-zinc-500">
            <span>启用后按标题、标签、系统与必需工具自动匹配，每轮最多注入 3 条 / 3000 字符。</span>
            <button
              type="button"
              onClick={() => openEditor()}
              className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-zinc-900 dark:bg-zinc-100 text-white dark:text-zinc-900 text-xs font-medium hover:opacity-90 shrink-0"
            >
              <Plus className="w-3.5 h-3.5" />
              新建笔记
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
            <div className="rounded-2xl border border-dashed border-zinc-200 dark:border-zinc-800 p-12 text-center space-y-2">
              <BookOpen className="w-8 h-8 text-zinc-300 dark:text-zinc-700 mx-auto" />
              <div className="text-sm text-zinc-500">还没有经验笔记</div>
              <div className="text-xs text-zinc-400">
                可手动新建，或在对话完成后点击消息下方的「总结为经验笔记」自动提炼。
              </div>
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
      )}

      {/* Tab 2: 3-Tier Persistent Memory (Track 5 Contract) */}
      {tab === 'memory' && (
        <div className="space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="inline-flex items-center gap-1 text-xs">
              {(
                [
                  ['all', '全部'],
                  ['user', '用户全局'],
                  ['project', '项目工作区'],
                  ['session', '会话临时'],
                ] as const
              ).map(([val, label]) => (
                <button
                  key={val}
                  type="button"
                  onClick={() => setMemScope(val)}
                  className={`px-2.5 py-1 rounded-lg transition ${
                    memScope === val
                      ? 'bg-zinc-900 text-white dark:bg-zinc-100 dark:text-zinc-900 font-medium'
                      : 'bg-zinc-100 dark:bg-zinc-900 text-zinc-500'
                  }`}
                >
                  {label}
                </button>
              ))}
              {memSource === 'contract_preview' && (
                <span className="ml-2 text-[10px] px-2 py-0.5 rounded-full bg-amber-500/15 text-amber-700 dark:text-amber-300 font-medium">
                  契约预览
                </span>
              )}
            </div>

            {memSource !== 'unavailable' && (
              <button
                type="button"
                onClick={() => setCreatingMem(true)}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-zinc-900 dark:bg-zinc-100 text-white dark:text-zinc-900 text-xs font-medium"
              >
                <Plus className="w-3.5 h-3.5" />
                新增记忆
              </button>
            )}
          </div>

          {creatingMem && (
            <div className="rounded-2xl border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-[#16161a] p-5 space-y-3 text-xs">
              <div className="flex items-center justify-between font-semibold text-sm">
                <span>新增持久化记忆</span>
                <button type="button" onClick={() => setCreatingMem(false)} className="text-zinc-400">
                  <X className="w-4 h-4" />
                </button>
              </div>
              <div className="grid sm:grid-cols-3 gap-3">
                <select
                  value={newMemScope}
                  onChange={(e) => setNewMemScope(e.target.value as MemoryScope)}
                  className="rounded-xl border border-zinc-200 dark:border-zinc-700 bg-white dark:bg-zinc-900 px-3 py-2"
                >
                  <option value="user">用户全局偏好</option>
                  <option value="project">项目长期规范</option>
                  <option value="session">会话工作记忆</option>
                </select>
                <input
                  value={newMemTitle}
                  onChange={(e) => setNewMemTitle(e.target.value)}
                  placeholder="记忆标题"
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
                placeholder="记忆正文内容..."
                className="w-full rounded-xl border border-zinc-200 dark:border-zinc-700 bg-transparent p-3"
              />
              <div className="flex justify-end">
                <button
                  type="button"
                  disabled={!newMemTitle.trim() || !newMemContent.trim()}
                  onClick={() => void handleSaveMemory()}
                  className="px-4 py-2 rounded-xl bg-indigo-600 hover:bg-indigo-500 text-white font-medium disabled:opacity-40"
                >
                  保存记忆
                </button>
              </div>
            </div>
          )}

          {memSource === 'unavailable' ? (
            <div className="rounded-2xl border border-dashed border-zinc-200 dark:border-zinc-800 p-10 text-center space-y-3">
              <Brain className="w-8 h-8 text-zinc-300 dark:text-zinc-700 mx-auto" />
              <div className="text-sm font-medium text-zinc-700 dark:text-zinc-200">
                等待 Track 5（三层长期记忆）后端合并
              </div>
              <p className="text-xs text-zinc-500 max-w-md mx-auto">
                待 `/api/v2/memory` 路由合并后即可启用。现在你可以先在「领域知识」中管理笔记，或开启契约预览查看界面。
              </p>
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
          ) : (
            <div className="space-y-3">
              {memories.map((m) => (
                <div
                  key={m.id}
                  className="rounded-2xl border border-zinc-200/90 dark:border-zinc-800 bg-white dark:bg-[#16161a] p-4 space-y-2 text-xs"
                >
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-2">
                      <span className="font-semibold text-sm text-zinc-900 dark:text-zinc-100">{m.title}</span>
                      <span className="text-[10px] px-2 py-0.5 rounded-full bg-indigo-500/12 text-indigo-600 dark:text-indigo-300 font-medium">
                        {m.scope}
                      </span>
                      <span className="text-[10px] text-zinc-400">
                        {m.source === 'auto_distilled' ? '自动提炼' : '手动录入'} | 命中 {m.hits} 次
                      </span>
                    </div>
                    <button
                      type="button"
                      onClick={() => void memoryApi.deleteMemory(m.id).then(loadMemoryData)}
                      className="text-zinc-400 hover:text-rose-500"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
                  </div>
                  <p className="text-zinc-600 dark:text-zinc-300 leading-relaxed">{m.content}</p>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {/* Tab 3: Auto-Distilled Evolution Inbox (Track 5 Contract) */}
      {tab === 'inbox' && (
        <div className="space-y-3">
          {inboxSource === 'contract_preview' && (
            <div className="inline-flex items-center gap-1.5 text-[11px] px-2.5 py-1 rounded-lg bg-amber-500/15 text-amber-700 dark:text-amber-300 font-medium">
              契约预览数据
            </div>
          )}
          {inboxSource === 'unavailable' ? (
            <div className="rounded-2xl border border-dashed border-zinc-200 dark:border-zinc-800 p-10 text-center space-y-3">
              <Inbox className="w-8 h-8 text-zinc-300 dark:text-zinc-700 mx-auto" />
              <div className="text-sm font-medium text-zinc-700 dark:text-zinc-200">
                等待 Track 5（任务后零打扰自动沉淀队列）后端合并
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
