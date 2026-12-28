import { useState } from 'react';
import { BookOpen, Plus, Trash2, X } from 'lucide-react';
import { apiFetch, type ExperienceNote } from '../api';

export function NotesPage({
  notes,
  onRefresh,
  onToast,
}: {
  notes: ExperienceNote[];
  onRefresh: () => Promise<void>;
  onToast: (msg: string, err?: boolean) => void;
}) {
  const [creating, setCreating] = useState(false);
  const [title, setTitle] = useState('');
  const [content, setContent] = useState('');
  const [editing, setEditing] = useState<ExperienceNote>();
  const [tags, setTags] = useState('');
  const [systems, setSystems] = useState('');
  const [tools, setTools] = useState('');
  const [history, setHistory] = useState<{ id: string; rows: ExperienceNote[] }>();
  const split = (value: string) => value.split(/[,，]/).map(x => x.trim()).filter(Boolean);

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
    } catch (error) { onToast(String(error), true); }
  }

  const [busy, setBusy] = useState(false);

  async function handleSave() {
    if (!title.trim() || !content.trim()) return;
    setBusy(true);
    try {
      await apiFetch('/api/v2/notes', {
        method: 'POST',
        body: JSON.stringify({ ...editing, title: title.trim(), content: content.trim(), enabled: editing?.enabled ?? true,
          tags: split(tags), envConstraints: { ...editing?.envConstraints, os: split(systems), requiredCapabilities: split(tools) } }),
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
    <div id="knowledge-top" className="max-w-4xl mx-auto px-6 py-8 space-y-6">
      <div className="flex items-start justify-between gap-4">
        <div>
          <h1 className="text-xl font-semibold text-zinc-900 dark:text-zinc-100">领域知识</h1>
          <p className="text-sm text-zinc-500 dark:text-zinc-400 mt-1">
            启用后按标题和标签检索。系统会检查运行环境和所需工具，每轮最多引用 3 条、共 3000 字符。
          </p>
        </div>
        <button
          type="button"
          onClick={() => openEditor()}
          className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-zinc-900 dark:bg-zinc-100 text-white dark:text-zinc-900 text-xs font-medium hover:opacity-90 shrink-0"
        >
          <Plus className="w-4 h-4" />
          新建笔记
        </button>
      </div>

      {creating && (
        <div className="rounded-2xl border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 p-5 space-y-3 shadow-sm">
          <div className="flex items-center justify-between">
            <span className="text-sm font-medium">{editing ? '编辑知识 · v' + editing.version : '新增知识'}</span>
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
            {([['匹配标签', tags, setTags, '部署，构建'], ['系统限制', systems, setSystems, 'win32, linux, darwin'], ['必需工具', tools, setTools, 'read_file, run_command']] as const).map(([label, value, set, hint]) => (
              <label key={label}>{label}
                <input value={value} onChange={e => set(e.target.value)} placeholder={hint}
                  className="mt-1 w-full rounded-lg border border-zinc-200 dark:border-zinc-700 bg-transparent p-2 text-zinc-900 dark:text-zinc-100" />
              </label>
            ))}
          </div>
          <textarea
            value={content}
            onChange={(e) => setContent(e.target.value)}
            rows={5}
            placeholder="写下你希望助手记住的规则、命令或注意事项..."
            className="w-full rounded-xl border border-zinc-200 dark:border-zinc-700 bg-zinc-50 dark:bg-zinc-950 p-3 text-sm"
          />
          <div className="flex justify-end">
            <span className="mr-auto text-xs text-zinc-500">{title.trim().length + content.trim().length + 8} / 3000 字符（含标题格式）</span>
            <button
              type="button"
              onClick={handleSave}
              disabled={busy || !title.trim() || !content.trim() || title.trim().length + content.trim().length + 8 > 3000}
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
          <div className="text-xs text-zinc-400">你可以手动新建，或在对话完成后点击消息下方的「总结为经验笔记」自动提炼。</div>
        </div>
      ) : (
        <div className="space-y-3">
          {notes.map((n) => (
            <div
              key={n.id}
              className="rounded-2xl border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 p-5 space-y-2.5"
            >
              <div className="flex items-center justify-between gap-3">
                <h3 className="text-sm font-semibold text-zinc-900 dark:text-zinc-100">{n.title}</h3>
                <div className="flex items-center gap-3">
                  <button
                    type="button"
                    onClick={() => handleToggle(n)}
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
                    onClick={() => handleDelete(n.id)}
                    className="text-zinc-400 hover:text-rose-500"
                  >
                    <Trash2 className="w-4 h-4" />
                  </button>
                </div>
              </div>
              <div className="flex flex-wrap items-center gap-3 text-xs text-zinc-500">
                <span>v{n.version ?? 1}</span>
                {n.tags.map((tag,i) => <span key={i}>#{tag}</span>)}
                {n.envConstraints?.os?.length ? <span>系统 {n.envConstraints.os.join(' / ')}</span> : null}
                {n.envConstraints?.requiredCapabilities?.length ? <span>依赖 {n.envConstraints.requiredCapabilities.join(' · ')}</span> : null}
                <button className="ml-auto text-indigo-600 dark:text-indigo-300" onClick={() => { openEditor(n); document.getElementById('knowledge-top')?.scrollIntoView(); }}>编辑</button>
                {(n.version ?? 1) > 1 && <button onClick={() => history?.id === n.id ? setHistory(undefined) : void revisions(n.id)}>
                  {history?.id === n.id ? '收起版本' : '版本历史'}
                </button>}
              </div>
              <p className="text-sm text-zinc-600 dark:text-zinc-300 whitespace-pre-wrap break-words leading-relaxed">{n.content}</p>
              {history?.id === n.id && history.rows.map(old => (
                <details key={old.version} className="border-t border-zinc-200 dark:border-zinc-700 pt-2 text-xs">
                  <summary className="cursor-pointer">v{old.version} · {old.title} · {old.enabled ? '启用' : '停用'} · {new Date(old.updatedAt).toLocaleString()}</summary>
                  <p className="my-2 whitespace-pre-wrap break-words">{old.content}</p>
                  <button className="text-indigo-600 dark:text-indigo-300" onClick={() => void revisions(n.id, old.version)}>恢复这一版及启用状态</button>
                </details>
              ))}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
