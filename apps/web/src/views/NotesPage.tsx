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
  const [busy, setBusy] = useState(false);

  async function handleSave() {
    if (!title.trim() || !content.trim()) return;
    setBusy(true);
    try {
      await apiFetch('/api/v2/notes', {
        method: 'POST',
        body: JSON.stringify({ title: title.trim(), content: content.trim(), enabled: true }),
      });
      setTitle('');
      setContent('');
      setCreating(false);
      await onRefresh();
      onToast('经验笔记已保存，后续对话中助手将自动参考');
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
    <div className="max-w-4xl mx-auto px-6 py-8 space-y-6">
      <div className="flex items-start justify-between gap-4">
        <div>
          <h1 className="text-xl font-semibold text-zinc-900 dark:text-zinc-100">经验笔记</h1>
          <p className="text-sm text-zinc-500 dark:text-zinc-400 mt-1">
            记录常用的项目规范、命令习惯或踩坑总结。开启状态的笔记会自动注入到新对话中，让助手越用越懂你。
          </p>
        </div>
        <button
          type="button"
          onClick={() => setCreating((v) => !v)}
          className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-zinc-900 dark:bg-zinc-100 text-white dark:text-zinc-900 text-xs font-medium hover:opacity-90 shrink-0"
        >
          <Plus className="w-4 h-4" />
          新建笔记
        </button>
      </div>

      {creating && (
        <div className="rounded-2xl border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 p-5 space-y-3 shadow-sm">
          <div className="flex items-center justify-between">
            <span className="text-sm font-medium">新增经验笔记</span>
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
          <textarea
            value={content}
            onChange={(e) => setContent(e.target.value)}
            rows={5}
            placeholder="写下你希望助手记住的规则、命令或注意事项..."
            className="w-full rounded-xl border border-zinc-200 dark:border-zinc-700 bg-zinc-50 dark:bg-zinc-950 p-3 text-sm"
          />
          <div className="flex justify-end">
            <button
              type="button"
              onClick={handleSave}
              disabled={busy || !title.trim() || !content.trim()}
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
              <p className="text-sm text-zinc-600 dark:text-zinc-300 whitespace-pre-wrap leading-relaxed">{n.content}</p>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
