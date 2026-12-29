import { useState } from 'react';
import {
  AlertTriangle,
  ArrowRightLeft,
  History,
  Pencil,
  Pin,
  PinOff,
  RotateCcw,
  Trash2,
} from 'lucide-react';
import type { MemoryCardKind, MemoryRecord } from '@harness/api-contracts';
import { memoryApi, type MemoryVersionSnapshot } from '../../services/workbenchApi';

const KIND_BADGES: Record<string, { label: string; cls: string }> = {
  preference: { label: '用户习惯', cls: 'bg-sky-500/12 text-sky-700 dark:text-sky-300' },
  fact: { label: '项目事实', cls: 'bg-indigo-500/12 text-indigo-700 dark:text-indigo-300' },
  decision: { label: '架构决策', cls: 'bg-violet-500/12 text-violet-700 dark:text-violet-300' },
  pitfall: { label: '避坑规则', cls: 'bg-amber-500/15 text-amber-700 dark:text-amber-300' },
  sop: { label: '常用流程', cls: 'bg-emerald-500/12 text-emerald-700 dark:text-emerald-300' },
};

const SCOPE_LABELS: Record<string, string> = {
  user: '用户全局',
  project: '项目仓库',
  workspace: '当前 Worktree',
  session: '当前会话',
};

export function MemoryCardItem({
  memory,
  onMutated,
  onToast,
}: {
  memory: MemoryRecord;
  onMutated: () => Promise<void>;
  onToast: (msg: string, err?: boolean) => void;
}) {
  const [busy, setBusy] = useState(false);
  const [editing, setEditing] = useState(false);
  const [superseding, setSuperseding] = useState(false);
  const [confirmHardDelete, setConfirmHardDelete] = useState(false);
  const [historyRows, setHistoryRows] = useState<MemoryVersionSnapshot[] | null>(null);

  const [editTitle, setEditTitle] = useState(memory.title);
  const [editContent, setEditContent] = useState(memory.content);
  const [editTags, setEditTags] = useState(memory.tags.join(', '));
  const [editKind, setEditKind] = useState<MemoryCardKind>(memory.kind ?? 'fact');

  const [supTitle, setSupTitle] = useState(memory.title);
  const [supContent, setSupContent] = useState('');

  const status = memory.status ?? 'active';
  const kindMeta = KIND_BADGES[memory.kind ?? 'fact'] ?? KIND_BADGES.fact;
  const splitTags = (v: string) => v.split(/[,，]/).map((x) => x.trim()).filter(Boolean);

  async function handleTogglePin() {
    setBusy(true);
    try {
      await memoryApi.patchMemory(memory.id, { pinned: !memory.pinned });
      onToast(memory.pinned ? '已取消 L1 常驻置顶' : '已置顶为 L1 核心记忆（受 400 Token 预算保护）');
      await onMutated();
    } catch (err) {
      onToast(err instanceof Error ? err.message : '操作失败', true);
    } finally {
      setBusy(false);
    }
  }

  async function handleSaveEdit() {
    if (!editTitle.trim() || !editContent.trim()) return;
    setBusy(true);
    try {
      await memoryApi.patchMemory(memory.id, {
        title: editTitle.trim(),
        content: editContent.trim(),
        tags: splitTags(editTags),
        kind: editKind,
      });
      setEditing(false);
      onToast('记忆已更新并记录历史版本');
      await onMutated();
    } catch (err) {
      onToast(err instanceof Error ? err.message : '更新失败', true);
    } finally {
      setBusy(false);
    }
  }

  async function handleSupersede() {
    if (!supContent.trim()) return;
    setBusy(true);
    try {
      await memoryApi.supersedeMemory(memory.id, {
        title: supTitle.trim() || memory.title,
        content: supContent.trim(),
      });
      setSuperseding(false);
      setSupContent('');
      onToast('已用新事实替代旧卡片，旧卡片自动归档保留历史溯源');
      await onMutated();
    } catch (err) {
      onToast(err instanceof Error ? err.message : '替代升级失败', true);
    } finally {
      setBusy(false);
    }
  }

  async function handleToggleHistory() {
    if (historyRows) {
      setHistoryRows(null);
      return;
    }
    try {
      const rows = await memoryApi.getHistory(memory.id);
      setHistoryRows(rows);
    } catch (err) {
      onToast(err instanceof Error ? err.message : '读取版本历史失败', true);
    }
  }

  async function handleRestoreVersion(version: number) {
    setBusy(true);
    try {
      await memoryApi.restoreVersion(memory.id, version);
      setHistoryRows(null);
      onToast(`已恢复到 v${version}`);
      await onMutated();
    } catch (err) {
      onToast(err instanceof Error ? err.message : '恢复版本失败', true);
    } finally {
      setBusy(false);
    }
  }

  async function handleCounterexample() {
    setBusy(true);
    try {
      await memoryApi.reportCounterexample(memory.id);
      onToast('已记录 1 次反例反馈，降低该规则置信权重');
      await onMutated();
    } catch (err) {
      onToast(err instanceof Error ? err.message : '反馈失败', true);
    } finally {
      setBusy(false);
    }
  }

  async function handleHardDelete() {
    setBusy(true);
    try {
      await memoryApi.deleteMemory(memory.id, true);
      onToast('已彻底物理删除该记忆及其全文索引与关联');
      await onMutated();
    } catch (err) {
      onToast(err instanceof Error ? err.message : '删除失败', true);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="rounded-2xl border border-zinc-200/90 dark:border-zinc-800 bg-white dark:bg-[#16161a] p-4 space-y-2.5 text-xs">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="flex flex-wrap items-center gap-1.5 min-w-0">
          <span className={`text-[10px] px-2 py-0.5 rounded-full font-medium ${kindMeta.cls}`}>
            {kindMeta.label}
          </span>
          <span className="text-[10px] px-2 py-0.5 rounded-full bg-zinc-100 dark:bg-zinc-800 text-zinc-600 dark:text-zinc-300 font-medium">
            {SCOPE_LABELS[memory.scope] ?? memory.scope}
          </span>
          {memory.pinned && status === 'active' && (
            <span className="inline-flex items-center gap-1 text-[10px] px-2 py-0.5 rounded-full bg-emerald-500/12 text-emerald-700 dark:text-emerald-300 font-semibold">
              <Pin className="w-2.5 h-2.5" />
              L1 常驻置顶
            </span>
          )}
          {status !== 'active' && (
            <span className="text-[10px] px-2 py-0.5 rounded-full bg-zinc-200/80 dark:bg-zinc-800 text-zinc-500">
              {status === 'archived' ? '已归档' : '候选态'}
            </span>
          )}
          <h3 className="font-semibold text-sm text-zinc-900 dark:text-zinc-100 break-words">
            {memory.title}
          </h3>
        </div>

        <div className="flex flex-wrap items-center gap-1 shrink-0">
          {status === 'active' && (
            <button
              type="button"
              disabled={busy}
              onClick={() => void handleTogglePin()}
              title={memory.pinned ? '取消 L1 常驻置顶' : '置顶为 L1 核心记忆'}
              className={`inline-flex items-center gap-1 px-2 py-1 rounded-lg border transition ${
                memory.pinned
                  ? 'border-emerald-300 dark:border-emerald-800 text-emerald-700 dark:text-emerald-300 bg-emerald-50/70 dark:bg-emerald-950/30'
                  : 'border-zinc-200 dark:border-zinc-700 text-zinc-500 hover:text-zinc-900 dark:hover:text-zinc-100'
              }`}
            >
              {memory.pinned ? <PinOff className="w-3 h-3" /> : <Pin className="w-3 h-3" />}
              <span>{memory.pinned ? '取消置顶' : '置顶 L1'}</span>
            </button>
          )}
          {status === 'active' && (
            <button
              type="button"
              disabled={busy}
              onClick={() => {
                setSuperseding((v) => !v);
                setEditing(false);
              }}
              title="用新事实替代该记忆（保留双时间轴历史）"
              className="inline-flex items-center gap-1 px-2 py-1 rounded-lg border border-zinc-200 dark:border-zinc-700 text-zinc-500 hover:text-indigo-600 dark:hover:text-indigo-400"
            >
              <ArrowRightLeft className="w-3 h-3" />
              <span>替代升级</span>
            </button>
          )}
          <button
            type="button"
            disabled={busy}
            onClick={() => {
              setEditing((v) => !v);
              setSuperseding(false);
            }}
            className="p-1.5 rounded-lg border border-zinc-200 dark:border-zinc-700 text-zinc-500 hover:text-zinc-900 dark:hover:text-zinc-100"
            title="编辑"
          >
            <Pencil className="w-3 h-3" />
          </button>
          <button
            type="button"
            disabled={busy}
            onClick={() => void handleToggleHistory()}
            className="p-1.5 rounded-lg border border-zinc-200 dark:border-zinc-700 text-zinc-500 hover:text-zinc-900 dark:hover:text-zinc-100"
            title="查看版本历史"
          >
            <History className="w-3 h-3" />
          </button>
          {status === 'active' && (
            <button
              type="button"
              disabled={busy}
              onClick={() => void handleCounterexample()}
              className="p-1.5 rounded-lg border border-zinc-200 dark:border-zinc-700 text-zinc-500 hover:text-amber-600"
              title="记录反例（内容已过时或不适用）"
            >
              <AlertTriangle className="w-3 h-3" />
            </button>
          )}
          {!confirmHardDelete ? (
            <button
              type="button"
              disabled={busy}
              onClick={() => setConfirmHardDelete(true)}
              className="p-1.5 rounded-lg border border-zinc-200 dark:border-zinc-700 text-zinc-400 hover:text-rose-500"
              title="彻底物理删除"
            >
              <Trash2 className="w-3 h-3" />
            </button>
          ) : (
            <span className="inline-flex items-center gap-1">
              <button
                type="button"
                disabled={busy}
                onClick={() => void handleHardDelete()}
                className="px-2 py-1 rounded-lg bg-rose-600 text-white font-medium"
              >
                确认彻底删除
              </button>
              <button
                type="button"
                onClick={() => setConfirmHardDelete(false)}
                className="px-1.5 py-1 rounded-lg text-zinc-400"
              >
                取消
              </button>
            </span>
          )}
        </div>
      </div>

      {!editing ? (
        <p className="text-zinc-700 dark:text-zinc-300 whitespace-pre-wrap break-words leading-relaxed">
          {memory.content}
        </p>
      ) : (
        <div className="rounded-xl border border-indigo-200 dark:border-indigo-900/60 bg-indigo-50/40 dark:bg-indigo-950/20 p-3 space-y-2">
          <div className="grid sm:grid-cols-3 gap-2">
            <select
              value={editKind}
              onChange={(e) => setEditKind(e.target.value as MemoryCardKind)}
              className="rounded-lg border border-zinc-200 dark:border-zinc-700 bg-white dark:bg-zinc-900 px-2.5 py-1.5"
            >
              <option value="preference">用户习惯</option>
              <option value="fact">项目事实</option>
              <option value="decision">架构决策</option>
              <option value="pitfall">避坑规则</option>
              <option value="sop">常用流程</option>
            </select>
            <input
              value={editTitle}
              onChange={(e) => setEditTitle(e.target.value)}
              className="rounded-lg border border-zinc-200 dark:border-zinc-700 bg-white dark:bg-zinc-900 px-2.5 py-1.5"
            />
            <input
              value={editTags}
              onChange={(e) => setEditTags(e.target.value)}
              placeholder="标签（逗号分隔）"
              className="rounded-lg border border-zinc-200 dark:border-zinc-700 bg-white dark:bg-zinc-900 px-2.5 py-1.5"
            />
          </div>
          <textarea
            value={editContent}
            onChange={(e) => setEditContent(e.target.value)}
            rows={3}
            className="w-full rounded-lg border border-zinc-200 dark:border-zinc-700 bg-white dark:bg-zinc-900 p-2.5"
          />
          <div className="flex justify-end gap-2">
            <button type="button" onClick={() => setEditing(false)} className="px-2.5 py-1 text-zinc-500">
              取消
            </button>
            <button
              type="button"
              disabled={busy || !editTitle.trim() || !editContent.trim()}
              onClick={() => void handleSaveEdit()}
              className="px-3 py-1 rounded-lg bg-indigo-600 text-white font-medium disabled:opacity-40"
            >
              保存修改
            </button>
          </div>
        </div>
      )}

      {superseding && (
        <div className="rounded-xl border border-amber-200 dark:border-amber-900/60 bg-amber-50/40 dark:bg-amber-950/20 p-3 space-y-2">
          <div className="font-medium text-amber-800 dark:text-amber-200">
            替代升级（旧事实自动归档并保留双时间轴追溯链路）
          </div>
          <input
            value={supTitle}
            onChange={(e) => setSupTitle(e.target.value)}
            placeholder="新事实标题"
            className="w-full rounded-lg border border-zinc-200 dark:border-zinc-700 bg-white dark:bg-zinc-900 px-2.5 py-1.5"
          />
          <textarea
            value={supContent}
            onChange={(e) => setSupContent(e.target.value)}
            rows={3}
            placeholder="写下新的生效事实或迁移后的决策..."
            className="w-full rounded-lg border border-zinc-200 dark:border-zinc-700 bg-white dark:bg-zinc-900 p-2.5"
          />
          <div className="flex justify-end gap-2">
            <button type="button" onClick={() => setSuperseding(false)} className="px-2.5 py-1 text-zinc-500">
              取消
            </button>
            <button
              type="button"
              disabled={busy || !supContent.trim()}
              onClick={() => void handleSupersede()}
              className="px-3 py-1 rounded-lg bg-amber-600 hover:bg-amber-500 text-white font-medium disabled:opacity-40"
            >
              确认替代升级
            </button>
          </div>
        </div>
      )}

      {/* Tags & Bitemporal / Metrics Footer */}
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-zinc-400 pt-0.5 tabular-nums">
        <span>{memory.source === 'auto_distilled' ? '自动提炼' : '手动录入'}</span>
        <span>
          检索 {memory.retrievedCount ?? memory.hits ?? 0} | 采用 {memory.usedCount ?? 0} | 验收通过{' '}
          {memory.verifiedSuccessCount ?? 0}
        </span>
        {(memory.counterexamples ?? 0) > 0 && (
          <span className="text-amber-600 dark:text-amber-400">反例 {memory.counterexamples}</span>
        )}
        {memory.validFrom && (
          <span>
            生效 {new Date(memory.validFrom).toLocaleDateString()}
            {memory.validTo ? ` -> ${new Date(memory.validTo).toLocaleDateString()}` : ''}
          </span>
        )}
        {memory.supersededBy && (
          <span className="text-amber-700 dark:text-amber-300 font-mono">
            已被替代: {memory.supersededBy}
          </span>
        )}
        {memory.tags.length > 0 && (
          <span className="flex flex-wrap items-center gap-1.5 text-zinc-500">
            {memory.tags.map((tag, i) => (
              <span key={i}>#{tag}</span>
            ))}
          </span>
        )}
      </div>

      {historyRows && (
        <div className="border-t border-zinc-100 dark:border-zinc-800 pt-2 space-y-1.5">
          {historyRows.length === 0 ? (
            <div className="text-zinc-400">暂无历史版本快照</div>
          ) : (
            historyRows.map((row) => (
              <div
                key={row.version}
                className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-zinc-50 dark:bg-zinc-900/60 px-2.5 py-1.5"
              >
                <div className="min-w-0">
                  <span className="font-mono text-zinc-500 mr-2">v{row.version}</span>
                  <span className="font-medium text-zinc-800 dark:text-zinc-200">{row.title}</span>
                  <span className="text-zinc-400 ml-2">{new Date(row.updatedAt).toLocaleString()}</span>
                </div>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void handleRestoreVersion(row.version)}
                  className="inline-flex items-center gap-1 text-indigo-600 dark:text-indigo-400 hover:underline"
                >
                  <RotateCcw className="w-3 h-3" />
                  恢复此版
                </button>
              </div>
            ))
          )}
        </div>
      )}
    </div>
  );
}
