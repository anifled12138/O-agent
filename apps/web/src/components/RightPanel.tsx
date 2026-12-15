import { useEffect, useState } from 'react';
import {
  CheckCircle2,
  Circle,
  Loader2,
  XCircle,
  FolderOpen,
  FileText,
  RefreshCw,
  X,
  ListChecks,
  ExternalLink,
} from 'lucide-react';
import { apiFetch, type ChatSession, type WorkspaceFile } from '../api';

export function RightPanel({
  session,
  onClose,
}: {
  session: ChatSession;
  onClose: () => void;
}) {
  const [tab, setTab] = useState<'steps' | 'files'>(session.planSteps.length > 0 ? 'steps' : 'files');
  const [files, setFiles] = useState<WorkspaceFile[]>([]);
  const [selectedFile, setSelectedFile] = useState<string | null>(null);
  const [fileContent, setFileContent] = useState<string>('');
  const [loadingFiles, setLoadingFiles] = useState(false);

  async function loadFiles() {
    setLoadingFiles(true);
    try {
      const res = await apiFetch<{ files: WorkspaceFile[] }>(`/api/v2/sessions/${session.id}/files`);
      setFiles(res.files);
    } catch {
      // ignore
    } finally {
      setLoadingFiles(false);
    }
  }

  useEffect(() => {
    void loadFiles();
    setSelectedFile(null);
    setFileContent('');
  }, [session.id, session.updatedAt]);

  async function openFile(relPath: string) {
    setSelectedFile(relPath);
    setFileContent('读取中...');
    try {
      const res = await apiFetch<{ content: string }>(
        `/api/v2/sessions/${session.id}/file?path=${encodeURIComponent(relPath)}`,
      );
      setFileContent(res.content);
    } catch {
      setFileContent('无法预览该文件');
    }
  }

  return (
    <aside className="w-80 shrink-0 border-l border-zinc-200 dark:border-zinc-800 bg-zinc-50/70 dark:bg-zinc-950/60 flex flex-col h-full">
      <div className="h-13 px-3 border-b border-zinc-200 dark:border-zinc-800 flex items-center justify-between">
        <div className="flex items-center gap-1 bg-zinc-200/60 dark:bg-zinc-900 p-0.5 rounded-lg">
          <button
            type="button"
            onClick={() => setTab('files')}
            className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md text-xs font-medium transition ${
              tab === 'files'
                ? 'bg-white dark:bg-zinc-800 text-zinc-900 dark:text-zinc-100 shadow-xs'
                : 'text-zinc-500 hover:text-zinc-800 dark:hover:text-zinc-200'
            }`}
          >
            <FolderOpen className="w-3.5 h-3.5" />
            工作区文件
          </button>
          <button
            type="button"
            onClick={() => setTab('steps')}
            className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md text-xs font-medium transition ${
              tab === 'steps'
                ? 'bg-white dark:bg-zinc-800 text-zinc-900 dark:text-zinc-100 shadow-xs'
                : 'text-zinc-500 hover:text-zinc-800 dark:hover:text-zinc-200'
            }`}
          >
            <ListChecks className="w-3.5 h-3.5" />
            任务步骤
            {session.planSteps.length > 0 && (
              <span className="text-[10px] px-1.5 rounded-full bg-indigo-500/15 text-indigo-600 dark:text-indigo-300">
                {session.planSteps.length}
              </span>
            )}
          </button>
        </div>
        <button
          type="button"
          onClick={onClose}
          className="p-1.5 rounded-lg text-zinc-400 hover:text-zinc-700 dark:hover:text-zinc-200 hover:bg-zinc-200/60 dark:hover:bg-zinc-800"
        >
          <X className="w-4 h-4" />
        </button>
      </div>

      {tab === 'steps' ? (
        <div className="flex-1 overflow-y-auto p-4 space-y-2.5">
          {session.planSteps.length === 0 ? (
            <div className="text-xs text-zinc-400 text-center py-10 leading-relaxed">
              当执行复杂多步任务时，助手会自动在这里列出清晰进度清单。
            </div>
          ) : (
            session.planSteps.map((step, i) => (
              <div
                key={step.id}
                className="flex items-start gap-2.5 rounded-xl bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 p-3 text-xs"
              >
                {step.status === 'done' ? (
                  <CheckCircle2 className="w-4 h-4 text-emerald-500 shrink-0 mt-0.5" />
                ) : step.status === 'in_progress' ? (
                  <Loader2 className="w-4 h-4 text-indigo-500 animate-spin shrink-0 mt-0.5" />
                ) : step.status === 'failed' ? (
                  <XCircle className="w-4 h-4 text-rose-500 shrink-0 mt-0.5" />
                ) : (
                  <Circle className="w-4 h-4 text-zinc-300 dark:text-zinc-700 shrink-0 mt-0.5" />
                )}
                <div className="min-w-0">
                  <div className="font-medium text-zinc-800 dark:text-zinc-100">
                    {i + 1}. {step.title}
                  </div>
                </div>
              </div>
            ))
          )}
        </div>
      ) : (
        <div className="flex-1 flex flex-col min-h-0">
          <div className="px-3 py-2 flex items-center justify-between border-b border-zinc-200/70 dark:border-zinc-800/70">
            <span className="text-[11px] font-mono text-zinc-500 truncate" title={session.workspaceDir}>
              {session.workspaceDir}
            </span>
            <div className="flex items-center gap-1 shrink-0">
              {window.oDesktop?.isDesktop && (
                <button
                  type="button"
                  onClick={() => void window.oDesktop?.openPath(session.workspaceDir)}
                  className="p-1 rounded text-zinc-400 hover:text-zinc-700 dark:hover:text-zinc-200"
                  title="在资源管理器中打开"
                >
                  <ExternalLink className="w-3.5 h-3.5" />
                </button>
              )}
              <button
                type="button"
                onClick={loadFiles}
                className="p-1 rounded text-zinc-400 hover:text-zinc-700 dark:hover:text-zinc-200"
                title="刷新文件列表"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${loadingFiles ? 'animate-spin' : ''}`} />
              </button>
            </div>
          </div>

          <div className="flex-1 overflow-y-auto p-2 space-y-1">
            {files.length === 0 ? (
              <div className="text-xs text-zinc-400 text-center py-10">当前工作区暂无文件</div>
            ) : (
              files.map((f) => (
                <button
                  key={f.path}
                  type="button"
                  onClick={() => openFile(f.path)}
                  className={`w-full text-left px-2.5 py-1.5 rounded-lg text-xs flex items-center justify-between gap-2 transition ${
                    selectedFile === f.path
                      ? 'bg-zinc-200/80 dark:bg-zinc-800 text-zinc-900 dark:text-zinc-100 font-medium'
                      : 'text-zinc-600 dark:text-zinc-300 hover:bg-zinc-200/40 dark:hover:bg-zinc-900'
                  }`}
                >
                  <span className="inline-flex items-center gap-1.5 truncate">
                    <FileText className="w-3.5 h-3.5 text-zinc-400 shrink-0" />
                    <span className="truncate">{f.path}</span>
                  </span>
                  <span className="font-mono text-[10px] text-zinc-400 shrink-0">
                    {f.size < 1024 ? `${f.size}B` : `${(f.size / 1024).toFixed(1)}K`}
                  </span>
                </button>
              ))
            )}
          </div>

          {selectedFile && (
            <div className="h-64 border-t border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-950 flex flex-col">
              <div className="px-3 py-1.5 border-b border-zinc-200 dark:border-zinc-800 flex items-center justify-between text-[11px] font-mono text-zinc-500">
                <span className="truncate">{selectedFile}</span>
                <button type="button" onClick={() => setSelectedFile(null)} className="hover:text-zinc-900 dark:hover:text-zinc-100">
                  <X className="w-3.5 h-3.5" />
                </button>
              </div>
              <pre className="flex-1 overflow-auto p-3 text-[11px] font-mono text-zinc-700 dark:text-zinc-300 whitespace-pre-wrap">
                {fileContent}
              </pre>
            </div>
          )}
        </div>
      )}
    </aside>
  );
}
