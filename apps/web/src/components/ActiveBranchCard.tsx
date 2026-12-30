import { useCallback, useEffect, useRef, useState } from 'react';
import { GitMerge, GitPullRequestClosed, RefreshCw, ShieldAlert, Undo2 } from 'lucide-react';
import {
  apiFetch, previewSessionBranch, type BranchDetailView, type BranchFileDiff,
  type BranchPreviewView, type ChatSession,
} from '../api';

type Action = 'commit' | 'abort';
const button = 'inline-flex items-center justify-center gap-1.5 rounded-lg px-3 py-2 font-medium disabled:opacity-50 disabled:cursor-not-allowed';
const muted = 'text-zinc-600 dark:text-zinc-400';
const danger = 'text-rose-700 dark:text-rose-300';
const merge = 'bg-zinc-900 hover:bg-zinc-800 dark:bg-zinc-100 dark:hover:bg-zinc-200 text-white dark:text-zinc-900';

function staged(view: BranchPreviewView) {
  return {
    tools: view.stagedTools.filter(t => t.status === 'staged'),
    notes: view.stagedNotes.filter(n => n.status === 'staged'),
    jobs: view.stagedAutomations.filter(a => a.status === 'pending_commit'),
  };
}

function FileList({ diff, rollback }: { diff: BranchFileDiff; rollback: boolean }) {
  if (!diff.available) return <p role="alert" className={danger}>无法预览文件。{diff.reason}</p>;
  if (!diff.totalChanged) return <p className={muted}>{rollback ? '没有需要还原的文件' : '没有文件变更'}</p>;
  const groups = [
    { label: rollback ? '恢复' : '新增', files: diff.added, color: 'text-emerald-700 dark:text-emerald-300' },
    { label: rollback ? '还原' : '修改', files: diff.modified, color: 'text-zinc-700 dark:text-zinc-300' },
    { label: '删除', files: diff.deleted, color: danger },
  ];
  return (
    <ul className="divide-y divide-zinc-100 dark:divide-zinc-800">
      {groups.map(({ label, files, color }) => files.map(file => (
        <li key={file} className="flex gap-3 py-1.5">
          <span className={`shrink-0 font-medium ${color}`}>{label}</span>
          <code className="whitespace-pre-wrap break-all">{file}</code>
        </li>
      )))}
    </ul>
  );
}

function ImpactDialog({ action, title, view, busy, streaming, onCancel, onSubmit }: {
  action: Action;
  title: string;
  view: BranchPreviewView;
  busy: boolean;
  streaming: boolean;
  onCancel: () => void;
  onSubmit: (action: Action | 'restore', summary?: string) => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const cancel = useRef<HTMLButtonElement>(null);
  const [summary, setSummary] = useState('');
  const abort = action === 'abort';
  const diff = abort ? view.abortDiff : view.workspaceDiff;
  const { tools, notes, jobs } = staged(view);
  const checkpoint = view.branchCheckpoints.find(c => c.id === view.previousCheckpointId);
  const disabled = busy || streaming || !view.revision || !diff.available || view.status !== 'active';
  useEffect(() => {
    const el = dialog.current!;
    el.showModal();
    cancel.current?.focus({ preventScroll: true });
    return () => el.close();
  }, []);

  return (
    <dialog ref={dialog} aria-labelledby="branch-confirm-title"
      onCancel={e => { e.preventDefault(); if (!busy) onCancel(); }}
      className="m-auto w-[min(34rem,94vw)] rounded-2xl bg-white text-zinc-900 dark:bg-zinc-900 dark:text-zinc-100 shadow-xl backdrop:bg-black/45">
      <div className="flex max-h-[88dvh] flex-col text-[13px] leading-relaxed">
        <header className="flex items-center gap-2 px-5 pt-4 pb-3 border-b border-zinc-200 dark:border-zinc-800">
          {abort ? <ShieldAlert className={`size-5 shrink-0 ${danger}`} /> : <GitMerge className="size-5 shrink-0 text-emerald-600" />}
          <h2 id="branch-confirm-title" className="font-semibold text-base break-all max-h-[15dvh] overflow-y-auto">
            {abort ? `放弃「${title}」？` : `合并「${title}」到主线？`}
          </h2>
        </header>
        <div className="overflow-y-auto px-5 py-4 space-y-4">
          {abort ? (
            <p className={`rounded-lg bg-rose-50 dark:bg-rose-950/40 p-3 font-medium ${danger}`}>
              放弃后无法继续此分支。下列文件改动将被撤销，暂存资产将被丢弃，分支后台任务将停止。审计记录保留。
            </p>
          ) : (
            <p className={muted}>验证通过后，主线将保留下列文件变更和合并摘要。暂存工具和笔记将全局生效，定时任务将启用。</p>
          )}
          {abort && view.branchCheckpoints.length > 0 && (
            <section className="rounded-lg bg-zinc-50 dark:bg-zinc-800/60 border border-zinc-200 dark:border-zinc-700 p-3 space-y-2">
              <h3 className="font-semibold">保留分支，仅回退文件</h3>
              {checkpoint && view.checkpointDiff ? <>
                <p>{new Date(checkpoint.createdAt).toLocaleString()} / {checkpoint.fileCount} 个文件</p>
                <details>
                  <summary className="cursor-pointer">查看受影响的 {view.checkpointDiff.totalChanged} 个文件</summary>
                  <FileList diff={view.checkpointDiff} rollback />
                </details>
              </> : (
                <p>暂无可回退的检查点。</p>
              )}
              <button type="button" disabled={disabled || !checkpoint || !view.checkpointDiff} onClick={() => onSubmit('restore')}
                className={`${button} bg-zinc-900 hover:bg-zinc-800 dark:bg-zinc-100 dark:hover:bg-zinc-200 text-white dark:text-zinc-900 w-full`}>
                <Undo2 className="size-4 shrink-0" />回退到上一个检查点
              </button>
            </section>
          )}
          <section>
            <h3 className="font-semibold mb-1">{abort ? '放弃时的文件操作' : '并入主线的文件变更'}{diff.available && `（${diff.totalChanged}）`}</h3>
            <FileList diff={diff} rollback={abort} />
            {abort && diff.available && <p className={`mt-1 text-xs ${muted}`}>仅撤销分支记录的写入，保留受保护的外部编辑。</p>}
          </section>
          <section className="space-y-1">
            <h3 className="font-semibold">{abort ? '将丢弃的暂存资产' : '将全局生效的暂存资产'}</h3>
            {tools.length + notes.length + jobs.length === 0 && <p className={muted}>没有暂存资产</p>}
            <ul className="space-y-1 break-all">
              {tools.map((t, i) => <li key={i}>工具　{t.name} <code className={muted}>{t.tier}</code></li>)}
              {notes.map((n, i) => <li key={i}>笔记　{n.title}</li>)}
              {jobs.map((a, i) => <li key={i}>定时任务　{a.name} <code className={muted}>{a.cronExpr}</code></li>)}
            </ul>
          </section>
          {!abort && (
            <label className="block">
              合并摘要（可选）
              <input value={summary} onChange={e => setSummary(e.target.value)} disabled={busy}
                className="mt-1 w-full rounded-lg border border-zinc-300 dark:border-zinc-700 px-3 py-2 bg-transparent" />
            </label>
          )}
        </div>
        <footer className="flex items-center justify-end gap-2 border-t border-zinc-200 dark:border-zinc-800 px-5 py-3">
          <button type="button" ref={cancel} disabled={busy} onClick={onCancel} className={`${button} hover:bg-zinc-100 dark:hover:bg-zinc-800`}>取消</button>
          <button type="button" disabled={disabled} onClick={() => onSubmit(action, summary.trim() || undefined)}
            className={`${button} ${abort ? 'bg-rose-700 hover:bg-rose-800 text-white' : merge}`}>
            {busy ? '正在处理…' : abort ? '确认放弃整个分支' : '确认合并到主线'}
          </button>
        </footer>
      </div>
    </dialog>
  );
}

export function ActiveBranchCard({ branch, session, streaming, onRefresh, onToast }: {
  branch: BranchDetailView;
  session: ChatSession;
  streaming: boolean;
  onRefresh: () => Promise<void>;
  onToast: (message: string, error?: boolean) => void;
}) {
  const [preview, setPreview] = useState<BranchPreviewView>();
  const [action, setAction] = useState<Action>();
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const seq = useRef(0);
  const load = useCallback(async (next?: Action) => {
    const request = ++seq.current;
    setLoading(true);
    setError('');
    try {
      const latest = await previewSessionBranch(session.id, branch.id);
      if (request !== seq.current) return;
      if (latest.status !== 'active') throw new Error('分支已关闭，请刷新会话');
      setPreview(latest);
      setAction(next);
    } catch (err) {
      if (request !== seq.current) return;
      setPreview(undefined);
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (request === seq.current) setLoading(false);
    }
  }, [session.id, branch.id]);

  useEffect(() => {
    if (!action && !busy) void load();
    return () => { seq.current++; };
  }, [load, session.updatedAt, session.workspaceDir, session.executionNodeId, streaming, action, busy]);

  async function submit(choice: Action | 'restore', summary?: string) {
    if (!preview?.revision || !action || streaming || busy) return;
    if (choice === 'restore' && (action !== 'abort' || !preview.previousCheckpointId)) return;
    setBusy(true);
    const restore = choice === 'restore';
    const path = restore ? `checkpoints/${encodeURIComponent(preview.previousCheckpointId!)}/restore` : choice;
    try {
      const result = await apiFetch<{
        ok: boolean; branch?: BranchDetailView; session: ChatSession; verified?: boolean; checkpointId?: string;
      }>(`/api/v2/sessions/${session.id}/branches/${branch.id}/${path}`, {
        method: 'POST',
        body: JSON.stringify({ revision: preview.revision, summary }),
      });
      const verified = restore
        ? result.verified && result.checkpointId === preview.previousCheckpointId && result.session?.activeBranchId === branch.id
        : result.branch?.id === branch.id && result.branch.status === (choice === 'abort' ? 'aborted' : 'committed') &&
          result.session?.activeBranchId === null;
      if (!result.ok || result.session?.id !== session.id || !verified) throw new Error('分支操作结果未核实，请刷新');
      await onRefresh();
      onToast(restore ? '已回退工作区文件，分支和暂存资产已保留' : choice === 'abort' ? '已放弃分支，审计记录已保留' : '已合并到主线');
    } catch (err) {
      setAction(undefined);
      onToast(err instanceof Error ? err.message : String(err), true);
      await onRefresh();
    } finally {
      setAction(undefined);
      setBusy(false);
    }
  }

  const diff = preview?.workspaceDiff;
  const assets = preview && staged(preview);
  return (
    <div className="space-y-2.5">
      <div className="rounded-lg bg-zinc-50 dark:bg-zinc-900/70 border border-zinc-200 dark:border-zinc-800 p-2.5 space-y-2">
        <div className="flex gap-2 items-center justify-between">
          <strong className="break-all text-zinc-900 dark:text-zinc-100">{branch.title}</strong>
          <button type="button" disabled={loading || busy} onClick={() => void load()}
            className="inline-flex shrink-0 items-center gap-1 text-zinc-600 dark:text-zinc-300 hover:underline">
            <RefreshCw className={`size-3 ${loading ? 'motion-safe:animate-spin' : ''}`} />刷新
          </button>
        </div>
        {branch.recoveryIssue && <p className="break-all text-amber-700 dark:text-amber-300">撤销尚未完成。{branch.recoveryIssue}。请核对文件后重试放弃。</p>}
        <div aria-live="polite" className="space-y-1.5 tabular-nums">
          {error && <p role="alert" className={danger}>{error}</p>}
          {loading && <p className={muted}>加载预览…</p>}
          {diff && (diff.available ? (
            <div className="flex flex-wrap gap-x-3">
              <span className="text-emerald-700 dark:text-emerald-300">新增 {diff.added.length}</span>
              <span className="text-zinc-700 dark:text-zinc-300">修改 {diff.modified.length}</span>
              <span className={danger}>删除 {diff.deleted.length}</span>
            </div>
          ) : <p className={`break-all ${danger}`}>文件变更未知。{diff.reason}</p>)}
          {assets && <p className={muted}>暂存工具 {assets.tools.length}　笔记 {assets.notes.length}　定时任务 {assets.jobs.length}</p>}
        </div>
      </div>
      <div className="flex flex-wrap gap-2">
        <button type="button" disabled={streaming || busy || loading || !!branch.recoveryIssue} onClick={() => void load('commit')}
          className={`${button} flex-1 ${merge}`}><GitMerge className="size-3.5" />合并到主线</button>
        <button type="button" disabled={streaming || busy || loading} onClick={() => void load('abort')}
          className={`${button} border border-rose-200 dark:border-rose-800 hover:bg-rose-50 dark:hover:bg-rose-950/30 ${danger}`}>
          <GitPullRequestClosed className="size-3.5" />放弃分支
        </button>
      </div>
      {preview && action && <ImpactDialog action={action} title={branch.title} view={preview} busy={busy}
        streaming={streaming} onCancel={() => setAction(undefined)} onSubmit={(choice, summary) => void submit(choice, summary)} />}
    </div>
  );
}
