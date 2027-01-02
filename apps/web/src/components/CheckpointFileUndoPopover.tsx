import { useEffect, useRef, useState } from 'react';
import { X } from 'lucide-react';
import { previewCheckpointFiles, rollbackCheckpointPaths, type CheckpointFileChange } from '../services/workbenchApi';

const labels = { modified: '已修改', added_since_checkpoint: '新增', deleted_since_checkpoint: '已删除' };
const primary = 'rounded-lg px-3 py-2 font-medium bg-zinc-900 text-white dark:bg-zinc-100 dark:text-zinc-900 disabled:opacity-50';

export function CheckpointFileUndoPopover({ sessionId, checkpointId, onClose, onToast }: {
  sessionId: string;
  checkpointId: string;
  onClose: () => void;
  onToast?: (message: string, error?: boolean) => void;
}) {
  const [changes, setChanges] = useState<CheckpointFileChange[]>();
  const [selected, setSelected] = useState(new Set<string>());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [conflicts, setConflicts] = useState<string[]>([]);
  const [summary, setSummary] = useState('');
  const closeButton = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    let active = true;
    previewCheckpointFiles(sessionId, checkpointId).then(
      preview => { if (active) setChanges(preview.changes); },
      err => { if (active) setError(err instanceof Error ? err.message : '无法读取文件差异'); },
    );
    return () => { active = false; };
  }, [sessionId, checkpointId]);

  function select(next: Set<string>) {
    setSelected(next);
    setConflicts([]);
    setError('');
  }

  async function undo(force = false) {
    // Keep Escape within the panel when the initiating button is disabled or removed.
    closeButton.current?.focus({ preventScroll: true });
    setBusy(true);
    setError('');
    setConflicts([]);
    try {
      const result = await rollbackCheckpointPaths(sessionId, checkpointId, [...selected], force);
      if (result.status === 'conflict') {
        setConflicts(result.conflicts);
        setError(result.error || '所选文件存在外部修改');
        return;
      }
      const message = `已恢复 ${result.restoredPaths.length} 个文件 / 移除 ${result.removedPaths.length} 个文件`;
      setSummary(message);
      onToast?.(message);
    } catch (err) {
      const message = err instanceof Error ? err.message : '撤回失败';
      setError(message);
      onToast?.(message, true);
    } finally {
      setBusy(false);
    }
  }

  const all = selected.size === changes?.length;
  return (
    <section aria-label="按文件撤回" onKeyDown={event => {
      if (event.key === 'Escape') {
        event.stopPropagation();
        onClose();
      }
    }} className="rounded-xl border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 text-zinc-700 dark:text-zinc-200 text-xs p-3 space-y-2">
      <div className="flex items-center justify-between">
        <strong className="font-medium">按文件撤回</strong>
        <button data-oa-tip="" ref={closeButton} autoFocus type="button" aria-label="关闭按文件撤回" onClick={onClose}
          className="rounded-md p-1 hover:bg-zinc-100 dark:hover:bg-zinc-800"><X size={16} /></button>
      </div>
      {error && <div role="alert" className="break-all">
        {error}
        {conflicts.map(path => <div key={path} className="font-mono">{path}</div>)}
        {conflicts.length > 0 && (
          <button type="button" className="mt-2 underline underline-offset-4" onClick={() => void undo(true)}>
            忽略外部冲突并强制覆盖
          </button>
        )}
      </div>}
      {summary ? <p role="status">{summary}</p> : !changes ? (
        !error && <p role="status">正在读取文件差异...</p>
      ) : !changes.length ? <p>当前工作区与该检查点一致，无文件差异</p> : (
        <>
          {changes.some(change => change.kind === 'added_since_checkpoint') && <p>撤回新增文件会将其从工作区移除。</p>}
          <div className="divide-y divide-zinc-200 dark:divide-zinc-800">
            {changes.map(({ path, kind }) => (
              <label key={path} className="flex items-center gap-2 py-2 cursor-pointer hover:bg-zinc-50 dark:hover:bg-zinc-800">
                <input type="checkbox" aria-label={path} checked={selected.has(path)} disabled={busy}
                  className="accent-zinc-900 dark:accent-zinc-100" onChange={event => {
                    const next = new Set(selected);
                    if (event.target.checked) next.add(path);
                    else next.delete(path);
                    select(next);
                  }} />
                <span className="flex-1 font-mono break-all whitespace-pre-wrap">{path}</span>
                <span className="text-zinc-600 dark:text-zinc-300">{labels[kind]}</span>
              </label>
            ))}
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <button type="button" disabled={busy} className="hover:underline"
              onClick={() => select(new Set(all ? [] : changes.map(change => change.path)))}>
              {all ? '清空选择' : '全选'}
            </button>
            <span className="mr-auto">已选 {selected.size} / {changes.length}</span>
            <button type="button" className={primary} disabled={!selected.size || busy} onClick={() => void undo()}>
              {busy ? '正在撤回...' : '撤回所选文件'}
            </button>
          </div>
        </>
      )}
    </section>
  );
}
