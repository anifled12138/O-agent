import { useEffect, useState } from 'react';
import { Check, FileText, Plus, RefreshCw } from 'lucide-react';
import { memoryApi, type MemoryDreamReport, type MemoryFile, type MemoryFiles, type MemorySlot } from '../../services/workbenchApi';
import { appendBullet } from './markdown';

export type MemoryTab = MemorySlot | 'advanced';
const tabs = [
  ['user', '关于我'], ['soul', '协作方式'], ['project', '当前项目'], ['daily', '每日日志'], ['advanced', '高级索引与卡片'],
] as const;
const preferences = ['中文简明回复', '优先展示代码 Diff', '复杂任务先列简短计划', '使用 pnpm 管理依赖'];
const placeholders = {
  soul: '例如，先给结论，遇到不确定的事实先核实。留空时沿用默认协作方式。',
  user: '写下你希望我记住的偏好，例如你喜欢的回复方式。',
  project: '写下项目约定、常用命令和需要注意的事项。',
  daily: '记录今天的进展、决定和待办。',
};
const filename = (path: string) => path.split(/[\\/]/).pop()!;
const errorText = (err: unknown) => err instanceof Error ? err.message : String(err);

function describeDream(report: MemoryDreamReport) {
  if (report.skipped) {
    if (report.reason === 'privacy_paused') return '隐私设置已暂停自动学习，本次未整理';
    if (report.reason === 'workspace_unavailable') return '工作区不可用，本次未整理';
    return report.reason || '本次未整理';
  }
  const { prunedStaleMemories, promotedBullets, crystallizedSkills, reconciledArchived } = report;
  if (!prunedStaleMemories && !promotedBullets && !crystallizedSkills.length && !reconciledArchived)
    return '记忆已是最新状态';
  return `归档失效记忆 ${prunedStaleMemories} 条 / 写入项目记忆 ${promotedBullets} 条 / 生成技能 ${crystallizedSkills.length} 个`
    + (reconciledArchived ? ` / 归档建议 ${reconciledArchived} 条` : '');
}

export function MarkdownMemory({ workspaceDir, tab, setTab, onToast }: {
  workspaceDir?: string;
  tab: MemoryTab;
  setTab: (tab: MemoryTab) => void;
  onToast: (message: string, error?: boolean) => void;
}) {
  const [date, setDate] = useState<string>();
  const [files, setFiles] = useState<MemoryFiles>();
  const [drafts, setDrafts] = useState<Record<string, { base: MemoryFile; text: string }>>({});
  const [error, setError] = useState('');
  const [writing, setWriting] = useState(false);
  const [operation, setOperation] = useState<'run' | 'undo'>();
  const saving = writing || !!operation;
  const [dream, setDream] = useState<{ workspaceDir: string; message: string; ids: string[]; failure?: string }>();
  const result = dream?.workspaceDir === workspaceDir ? dream : undefined;
  const [revision, setRevision] = useState(0);
  const refresh = () => setRevision(value => value + 1);

  useEffect(() => {
    if (tab === 'advanced') return;
    let current = true;
    setFiles(undefined);
    setError('');
    memoryApi.getMemoryFiles(workspaceDir, date).then(result => {
      if (current) setFiles(result);
    }, err => {
      if (current) setError(errorText(err));
    });
    return () => { current = false; };
  }, [workspaceDir, date, tab, revision]);

  async function organize(action: 'run' | 'undo') {
    if (!workspaceDir || saving || !files) return;
    setOperation(action);
    let ids = new Set(result?.ids);
    let message = '';
    let failure: string | undefined;
    try {
      if (action === 'run') {
        // Dream reports counts only. Never guess which decisions belong to a concurrent run.
        const before = new Set((await memoryApi.dreamDecisions()).map(d => d.id));
        const report = await memoryApi.runMemoryDream(workspaceDir);
        message = describeDream(report);
        ids.clear();
        if (report.prunedStaleMemories || report.crystallizedSkills.length) {
          const added = (await memoryApi.dreamDecisions()).filter(d => !before.has(d.id));
          if (added.some(d => !d.reversible || d.revertedAt) ||
              added.filter(d => d.action === 'pruned_stale').length !== report.prunedStaleMemories ||
              added.filter(d => d.action === 'crystallized_skill').length !== report.crystallizedSkills.length)
            throw new Error('无法确认本次整理的撤销范围');
          ids = new Set(added.map(d => d.id));
        }
      } else {
        for (const id of ids) {
          const receipt = await memoryApi.undoMemoryDream(id, workspaceDir);
          if (receipt.id !== id || !receipt.revertedAt) throw new Error('无法核实撤销结果');
          ids.delete(id);
        }
        const decisions = new Map((await memoryApi.dreamDecisions()).map(d => [d.id, d]));
        if (result?.ids.some(id => !decisions.get(id)?.revertedAt || decisions.get(id)?.reversible))
          throw new Error('无法核实撤销记录');
        message = '已撤销可恢复的更改，项目记忆保持不变';
      }
    } catch (err) {
      failure = errorText(err);
    } finally {
      setDream({ workspaceDir, message, ids: [...ids], failure });
      // Reuse the editor's workspace/date-aware readback and draft conflict handling.
      setFiles(undefined);
      refresh();
      setOperation(undefined);
    }
  }

  const navigation = <>
    <nav aria-label="记忆分类" className="flex flex-wrap items-center gap-x-5 gap-y-1 border-b border-zinc-200 dark:border-zinc-800">
      {tabs.map(([id, label]) => (
        <button key={id} type="button" disabled={saving} aria-pressed={tab === id} onClick={() => setTab(id)}
          className={`border-b-2 py-3 ${id === 'advanced' ? 'sm:ml-auto text-xs' : 'text-sm font-medium'} ${tab === id
            ? 'border-current text-zinc-900 dark:text-zinc-100'
            : 'border-transparent text-zinc-500 hover:text-zinc-800 dark:hover:text-zinc-200'}`}>
          {label}
        </button>
      ))}
      {tab !== 'advanced' && (
        <button type="button" disabled={!workspaceDir || saving || !files}
          title={workspaceDir ? '整理已保存的记忆' : '请先选择工作区'}
          onClick={() => void organize('run')}
          className="my-1 rounded-lg border border-zinc-200 px-3 py-1.5 text-xs font-medium text-zinc-700 enabled:hover:bg-zinc-100 disabled:opacity-50 dark:border-zinc-700 dark:text-zinc-200 dark:enabled:hover:bg-zinc-800">
          {operation === 'run' ? '正在整理…' : operation === 'undo' ? '正在撤销…' : '整理记忆'}
        </button>
      )}
    </nav>
    {tab !== 'advanced' && result && !operation && (
      <div className="flex flex-wrap items-center gap-2 text-xs text-zinc-600 [overflow-wrap:anywhere] dark:text-zinc-300">
        {files && <span role="status">{result.message}</span>}
        {result.failure && <span role="alert">{result.failure}</span>}
        {result.ids.length > 0 && (
          <button type="button" disabled={saving || !files} onClick={() => void organize('undo')}
            title="仅恢复归档的记忆卡片和移除生成的技能，保留项目记忆"
            className="ml-auto font-medium underline underline-offset-4 disabled:opacity-50">撤销整理</button>
        )}
      </div>
    )}
  </>;
  if (tab === 'advanced') return navigation;
  if (!files) return <>{navigation}
    {error ? <p role="alert" className="text-sm">{error} <button type="button" className="underline" onClick={refresh}>重新读取</button></p>
      : <p role="status" className="text-sm text-zinc-500">正在读取记忆…</p>}
  </>;

  const file = files[tab];
  const name = filename(file.filePath);
  const draft = drafts[file.filePath];
  const content = draft?.text ?? file.content;
  const changed = draft && (draft.base.content !== file.content || draft.base.exists !== file.exists);
  // The server names daily files by UTC date. Pin the displayed file even across midnight.
  const today = new Date().toISOString().split('T')[0];
  const selectedDate = filename(files.daily.filePath).replace(/\.md$/, '');
  const dates = tab === 'daily' ? [...new Set([today, selectedDate, ...files.dates])].sort().reverse() : [];
  const lines = tab === 'user' ? new Set(content.split('\n').map(line => line.trim().replace(/^[-*+]\s+/, ''))) : null;

  function discardDraft() {
    setDrafts(previous => {
      const next = { ...previous };
      delete next[file.filePath];
      return next;
    });
  }

  function edit(text: string, base = draft?.base ?? file) {
    if (text === file.content) return discardDraft();
    setDrafts(previous => ({ ...previous, [file.filePath]: { base, text } }));
  }

  async function save() {
    if (!draft || saving || changed) return;
    setWriting(true);
    try {
      const location = {
        workspaceDir: file.slot === 'project' ? workspaceDir : undefined,
        date: file.slot === 'daily' ? selectedDate : undefined,
      };
      const current = await memoryApi.getMemoryFile(file.slot, location);
      if (current.filePath !== file.filePath || current.content !== file.content || current.exists !== file.exists) {
        refresh();
        throw new Error('磁盘文件有更新，已保留草稿，请核对后再保存');
      }
      const saved = await memoryApi.saveMemoryFile(file.slot, { ...location, content });
      if (saved.filePath !== file.filePath) throw new Error('记忆路径发生变化，请重新读取');
      setFiles(previous => previous && { ...previous, [file.slot]: saved });
      discardDraft();
      onToast(`${name} 已保存并验读`);
    } catch (err) {
      onToast(errorText(err), true);
    } finally {
      setWriting(false);
    }
  }

  return <>
    {navigation}
    <section className="space-y-4 text-sm text-zinc-800 dark:text-zinc-200">
      {tab === 'daily' && (
        <div className="flex gap-2 overflow-x-auto pb-1 text-xs tabular-nums">
          {dates.map(day => (
            <button key={day} type="button" disabled={saving} aria-pressed={day === selectedDate} onClick={() => setDate(day)}
              className={`shrink-0 rounded-full px-3 py-1.5 ${day === selectedDate
                ? 'bg-zinc-900 text-white dark:bg-zinc-100 dark:text-zinc-900' : 'bg-zinc-100 dark:bg-zinc-800'}`}>
              {day === today && '今天 '}{day}
            </button>
          ))}
        </div>
      )}
      <div className="flex items-center gap-2">
        <FileText className="size-4 shrink-0 text-zinc-500" />
        <code className="break-all rounded-md bg-zinc-100 px-2 py-1 text-xs dark:bg-zinc-800">{file.filePath}</code>
        <button type="button" disabled={saving} onClick={refresh} data-oa-tip="" aria-label="重新读取"
          className="ml-auto rounded-md p-2 text-zinc-500 hover:bg-zinc-100 dark:hover:bg-zinc-800">
          <RefreshCw className="size-4" />
        </button>
      </div>
      <p className="text-zinc-500 dark:text-zinc-400">
        {tab === 'daily' ? '这里保留了压缩上下文前的摘要和你写下的日志，日期按 UTC 划分。'
          : tab === 'soul' ? '你的协作约定从下一轮生效，不改变权限和审批规则。'
          : tab === 'user' ? '手写偏好从下一轮生效。对话中自动记住的偏好可在高级索引与卡片中查看。'
          : '纯 Markdown 文件，可直接用任意编辑器修改，会话开始自动生效。'}
      </p>
      {tab === 'project' && files.instructions.length > 0 && (
        <div className="flex flex-wrap items-center gap-2 text-xs">
          项目指令
          {files.instructions.map(({ filePath }) => (
            <code key={filePath} title={filePath} className="rounded-md border border-zinc-200 px-2 py-1 dark:border-zinc-700">{filename(filePath)}</code>
          ))}
        </div>
      )}
      {tab === 'user' && (
        <div className="flex flex-wrap gap-2">
          {preferences.map(label => {
            const added = lines?.has(label);
            const Icon = added ? Check : Plus;
            return <button key={label} type="button" disabled={saving || added} onClick={() => edit(appendBullet(content, label))}
              className="inline-flex items-center gap-1 rounded-full border border-zinc-200 px-3 py-1.5 text-xs enabled:hover:bg-zinc-100 disabled:text-zinc-500 dark:border-zinc-700 dark:enabled:hover:bg-zinc-800">
              <Icon className="size-3.5" />{label}
            </button>;
          })}
        </div>
      )}
      {changed && (
        <div role="alert" className="space-y-2">
          <p>磁盘文件已更新。下方仍是你的草稿，请先合并修改。</p>
          <details><summary>查看磁盘内容</summary><pre className="whitespace-pre-wrap break-all">{file.content}</pre></details>
          <button type="button" className="underline" onClick={() => edit(content, file)}>已核对，继续编辑草稿</button>
          <button type="button" className="ml-4 underline" onClick={discardDraft}>放弃草稿</button>
        </div>
      )}
      <div className="rounded-2xl border border-zinc-200 bg-white focus-within:border-zinc-400 dark:border-zinc-700 dark:bg-zinc-900 dark:focus-within:border-zinc-500">
        <textarea key={file.filePath} aria-label={name} value={content} readOnly={saving} spellCheck={false}
          placeholder={placeholders[tab]} onChange={event => {
            const text = event.target.value;
            edit(file.content.includes('\r\n') ? text.replace(/\n/g, '\r\n') : text);
          }}
          onKeyDown={event => {
            if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's') {
              event.preventDefault();
              void save();
            }
          }}
          className="block min-h-64 h-[38vh] w-full resize-y bg-transparent p-5 font-mono text-sm leading-7 outline-none placeholder:text-zinc-400" />
        <div className="flex items-center gap-3 border-t border-zinc-100 px-4 py-3 text-xs dark:border-zinc-800">
          <span role="status">{draft ? '有未保存的修改' : file.exists ? '与磁盘一致' : '保存时创建文件'}</span>
          <kbd className="ml-auto hidden text-zinc-500 sm:inline">Ctrl + S</kbd>
          <button type="button" disabled={!draft || saving || changed} onClick={() => void save()}
            className="ml-auto rounded-lg bg-zinc-900 px-4 py-2 font-medium text-white disabled:opacity-40 sm:ml-0 dark:bg-zinc-100 dark:text-zinc-900">
            {writing ? '正在验读…' : '保存并验读'}
          </button>
        </div>
      </div>
    </section>
  </>;
}
