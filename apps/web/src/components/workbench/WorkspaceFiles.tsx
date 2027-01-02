import { LoadStatus } from '../LoadStatus';
import { type DomainState } from '../../services/httpClient';
import { ExternalLink, FileText, FolderOpen } from 'lucide-react';
import { type ChatSession, type WorkspaceFile } from '../../api';

export function WorkspaceFiles({
  session, fileListState, loadWorkspaceFiles, files, selectedFile, openFile, fileState, fileContent,
}: {
  session: ChatSession;
  fileListState: DomainState | undefined;
  loadWorkspaceFiles: () => Promise<void>;
  files: WorkspaceFile[];
  selectedFile: string | null;
  openFile: (path: string) => Promise<void>;
  fileState: DomainState | undefined;
  fileContent: string;
}) {
  return (
    <div className="flex-1 flex flex-col min-h-0 overflow-hidden">
      <div className="px-3 py-2 border-b border-zinc-200/70 dark:border-zinc-800/80 flex items-center justify-between gap-2 text-[11px] text-zinc-500">
        <span className="inline-flex items-center gap-1.5 font-mono truncate" title={session.workspaceDir}>
          <FolderOpen className="w-3.5 h-3.5 shrink-0" />
          <span className="truncate">{session.workspaceDir}</span>
        </span>
        {window.oDesktop?.isDesktop && (
          <button
            type="button"
            onClick={() => void window.oDesktop?.openPath(session.workspaceDir)}
            className="p-1 rounded hover:bg-zinc-100 dark:hover:bg-zinc-800 shrink-0"
            aria-label="在系统文件管理器中打开" data-oa-tip=""
          >
            <ExternalLink className="w-3.5 h-3.5" />
          </button>
        )}
      </div>

      <div className="max-h-48 overflow-y-auto p-1.5 space-y-0.5 border-b border-zinc-200/70 dark:border-zinc-800/80 shrink-0">
        {fileListState?.source !== 'live' ? (
          <LoadStatus label="文件列表" state={fileListState} retry={loadWorkspaceFiles} />
        ) : files.length === 0 ? (
          <div className="py-6 text-center text-xs text-zinc-400">当前工作区暂无文件</div>
        ) : (
          files.map((f) => (
            <button
              key={f.path}
              type="button"
              onClick={() => void openFile(f.path)}
              className={`w-full flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-lg text-left text-xs transition ${
                selectedFile === f.path
                  ? 'bg-zinc-200/80 dark:bg-zinc-800 text-zinc-950 dark:text-white font-medium'
                  : 'text-zinc-600 dark:text-zinc-300 hover:bg-zinc-100 dark:hover:bg-zinc-800/50'
              }`}
            >
              <span className="inline-flex items-center gap-1.5 min-w-0 truncate font-mono text-[11px]">
                <FileText className="w-3 h-3 opacity-60 shrink-0" />
                <span className="truncate">{f.path}</span>
              </span>
              <span className="text-[10px] font-mono tabular-nums text-zinc-400 shrink-0">
                {f.size < 1024 ? `${f.size}B` : `${(f.size / 1024).toFixed(1)}K`}
              </span>
            </button>
          ))
        )}
      </div>

      <div className="flex-1 overflow-auto p-3 bg-zinc-50/40 dark:bg-[#0d0d10]">
        {selectedFile && fileState?.source !== 'live' ? (
          <LoadStatus label="文件内容" state={fileState} retry={() => openFile(selectedFile)} />
        ) : selectedFile ? (
          <div className="space-y-2">
            <div className="text-[11px] font-mono font-medium text-zinc-500">{selectedFile}</div>
            <pre className="text-[11px] font-mono leading-relaxed text-zinc-800 dark:text-zinc-200 whitespace-pre-wrap break-all">
              {fileContent}
            </pre>
          </div>
        ) : (
          <div className="py-8 text-center text-xs text-zinc-400">点击上方文件预览内容</div>
        )}
      </div>
    </div>
  );
}
