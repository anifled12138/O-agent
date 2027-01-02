import { useState } from 'react';
import { BookOpen, Plus, Trash2, X } from 'lucide-react';
import type { MemoryRecord } from '@harness/api-contracts';
import { apiFetch, type ExperienceNote } from '../../api';
import { MemoryCardItem } from './MemoryCardItem';
import type { KnowledgeView } from './memoryViews';
import { splitTags } from './memoryViews';

export function WikiHistory({
  view, notes, sopMemories, onToast, onRefresh, refreshMemoryCards,
}: {
  view: KnowledgeView;
  notes: ExperienceNote[];
  sopMemories: MemoryRecord[];
  onToast: (msg: string, err?: boolean) => void;
  onRefresh: () => Promise<void>;
  refreshMemoryCards: () => Promise<void>;
}) {
  const [creating, setCreating] = useState(false);
  const [title, setTitle] = useState('');
  const [content, setContent] = useState('');
  const [editing, setEditing] = useState<ExperienceNote>();
  const [tags, setTags] = useState('');
  const [systems, setSystems] = useState('');
  const [tools, setTools] = useState('');
  const [history, setHistory] = useState<{ id: string; rows: ExperienceNote[] }>();
  const [busy, setBusy] = useState(false);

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
          tags: splitTags(tags),
          envConstraints: { ...editing?.envConstraints, os: splitTags(systems), requiredCapabilities: splitTags(tools) },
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

  return (
    <>
      {view === 'wiki' && (
        <div className="space-y-5">
          {sopMemories.length > 0 && (
            <div className="space-y-3">
              <div className="text-xs font-semibold text-zinc-500">已转正的常用流程 (SOP 记忆卡片)</div>
              {sopMemories.map((m) => (
                <MemoryCardItem key={m.id} memory={m} onMutated={refreshMemoryCards} onToast={onToast} />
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
                  <button data-oa-tip="" aria-label="取消创建" type="button" onClick={() => setCreating(false)} className="text-zinc-400 hover:text-zinc-700">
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
                    className="px-4 py-2 rounded-xl bg-zinc-900 hover:bg-zinc-800 dark:bg-zinc-100 dark:hover:bg-zinc-200 text-white dark:text-zinc-900 text-xs font-medium disabled:opacity-40"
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
                        <button data-oa-tip="" aria-label="删除笔记"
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
                        className="ml-auto text-zinc-700 dark:text-zinc-200 hover:underline font-medium"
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
                            className="text-zinc-800 dark:text-zinc-200 hover:underline font-medium"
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
    </>
  );
}
