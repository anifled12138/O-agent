import { useCallback, useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  Check,
  ChevronLeft,
  ChevronRight,
  Copy,
  ExternalLink,
  FileCode2,
  FileText,
  FolderOpen,
  GitBranch,
  GitCommitHorizontal,
  RefreshCw,
  RotateCcw,
  Sparkles,
} from 'lucide-react';
import type { GitFileDiff, GitStatusSummary, LspDiagnosticItem } from '@harness/api-contracts';
import { apiFetch, type ChatSession, type WorkspaceFile } from '../../api';
import { gitApi, type DataSourceKind } from '../../services/workbenchApi';
import { copyTextToClipboard } from '../../utils/clipboard';

const STATUS_BADGE: Record<string, { label: string; cls: string }> = {
  added: { label: 'A', cls: 'text-emerald-600 dark:text-emerald-400 bg-emerald-500/10' },
  modified: { label: 'M', cls: 'text-amber-600 dark:text-amber-400 bg-amber-500/10' },
  deleted: { label: 'D', cls: 'text-rose-600 dark:text-rose-400 bg-rose-500/10' },
  renamed: { label: 'R', cls: 'text-sky-600 dark:text-sky-400 bg-sky-500/10' },
  untracked: { label: 'U', cls: 'text-zinc-500 bg-zinc-500/10' },
  conflicted: { label: '!', cls: 'text-rose-700 bg-rose-500/20' },
};

export function DiffReviewPane({
  session,
  fileToOpen,
  contractMock,
  onToggleContractMock,
  onToast,
}: {
  session: ChatSession;
  fileToOpen?: string | null;
  contractMock: boolean;
  onToggleContractMock: () => void;
  onToast: (msg: string, err?: boolean) => void;
}) {
  const [subMode, setSubMode] = useState<'diff' | 'files'>(fileToOpen ? 'files' : 'diff');
  const [loading, setLoading] = useState(false);

  // Git Diff Review state (Track 2 contract)
  const [gitSource, setGitSource] = useState<DataSourceKind>('unavailable');
  const [status, setStatus] = useState<GitStatusSummary | null>(null);
  const [selectedDiffPath, setSelectedDiffPath] = useState<string | null>(null);
  const [activeDiff, setActiveDiff] = useState<GitFileDiff | null>(null);
  const [diagnostics, setDiagnostics] = useState<LspDiagnosticItem[]>([]);
  const [commitMsg, setCommitMsg] = useState('');
  const [committing, setCommitting] = useState(false);
  const [confirmRevertPath, setConfirmRevertPath] = useState<string | null>(null);
  const [revertingPath, setRevertingPath] = useState<string | null>(null);
  const [copiedPath, setCopiedPath] = useState(false);

  // Workspace Files state (live existing API)
  const [files, setFiles] = useState<WorkspaceFile[]>([]);
  const [selectedFile, setSelectedFile] = useState<string | null>(null);
  const [fileContent, setFileContent] = useState('');
  const fileReqSeqRef = useRef(0);
  const diffLoadSeqRef = useRef(0);

  const loadDiffData = useCallback(async (opts?: { silent?: boolean }) => {
    const seq = ++diffLoadSeqRef.current;
    if (!opts?.silent) setLoading(true);
    try {
      const [stRes, diagRes] = await Promise.all([
        gitApi.getStatus(session.id),
        gitApi.getDiagnostics(session.id),
      ]);
      if (seq !== diffLoadSeqRef.current) return;
      setGitSource(stRes.source);
      setStatus(stRes.data);
      setDiagnostics(diagRes.data);
      const firstPath = stRes.data.files[0]?.relPath ?? null;
      setSelectedDiffPath((prev) =>
        prev && stRes.data.files.some((f) => f.relPath === prev) ? prev : firstPath,
      );
    } catch {
      if (seq === diffLoadSeqRef.current) setGitSource('unavailable');
    } finally {
      if (seq === diffLoadSeqRef.current && !opts?.silent) setLoading(false);
    }
  }, [session.id, contractMock]);

  const loadWorkspaceFiles = useCallback(async () => {
    try {
      const res = await apiFetch<{ files: WorkspaceFile[] }>(`/api/v2/sessions/${session.id}/files`);
      setFiles(res.files ?? []);
    } catch {
      setFiles([]);
    }
  }, [session.id]);

  const openFile = useCallback(
    async (relPath: string) => {
      const seq = ++fileReqSeqRef.current;
      setSelectedFile(relPath);
      setFileContent('读取中...');
      try {
        const res = await apiFetch<{ content: string }>(
          `/api/v2/sessions/${session.id}/file?path=${encodeURIComponent(relPath)}`,
        );
        if (seq === fileReqSeqRef.current) setFileContent(res.content);
      } catch {
        if (seq === fileReqSeqRef.current) setFileContent('无法预览该文件');
      }
    },
    [session.id],
  );

  // Initial load on session switch (immediate)
  useEffect(() => {
    setConfirmRevertPath(null);
    void loadDiffData();
    void loadWorkspaceFiles();
  }, [loadDiffData, loadWorkspaceFiles]);

  // Debounced silent refresh on session.updatedAt ticks to prevent UI jitter during streaming
  useEffect(() => {
    const timer = setTimeout(() => {
      void loadDiffData({ silent: true });
      void loadWorkspaceFiles();
    }, 400);
    return () => clearTimeout(timer);
  }, [session.updatedAt, loadDiffData, loadWorkspaceFiles]);

  useEffect(() => {
    if (fileToOpen) {
      setSubMode('files');
      void openFile(fileToOpen);
    }
  }, [fileToOpen, openFile]);

  useEffect(() => {
    if (!selectedDiffPath || gitSource === 'unavailable') {
      setActiveDiff(null);
      return;
    }
    let cancelled = false;
    void gitApi.getDiff(session.id, selectedDiffPath).then((res) => {
      if (!cancelled) setActiveDiff(res.data[0] ?? null);
    });
    return () => {
      cancelled = true;
    };
  }, [session.id, selectedDiffPath, gitSource, contractMock]);

  async function handleRevert(relPath: string) {
    if (revertingPath) return;
    setRevertingPath(relPath);
    try {
      await gitApi.revertFile(session.id, relPath);
      setConfirmRevertPath(null);
      onToast(`已撤销文件修改: ${relPath}`);
      await Promise.all([loadDiffData(), loadWorkspaceFiles()]);
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), true);
    } finally {
      setRevertingPath(null);
    }
  }

  async function handleCommit() {
    if (!commitMsg.trim() || committing) return;
    setCommitting(true);
    try {
      const res = await gitApi.commit(session.id, { message: commitMsg.trim() });
      setCommitMsg('');
      onToast(`已提交变更${res.data.commitSha ? ` (${res.data.commitSha})` : ''}`);
      await Promise.all([loadDiffData(), loadWorkspaceFiles()]);
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), true);
    } finally {
      setCommitting(false);
    }
  }

  const changedFiles = status?.files ?? [];
  const changedCount = changedFiles.length;
  const activeDiffIndex = selectedDiffPath
    ? changedFiles.findIndex((f) => f.relPath === selectedDiffPath)
    : -1;
  const errorCount = diagnostics.filter((d) => d.severity === 'error').length;
  const warnCount = diagnostics.filter((d) => d.severity === 'warning').length;

  function stepDiffFile(delta: -1 | 1) {
    if (changedFiles.length === 0) return;
    const base = activeDiffIndex >= 0 ? activeDiffIndex : 0;
    const nextIdx = (base + delta + changedFiles.length) % changedFiles.length;
    setSelectedDiffPath(changedFiles[nextIdx].relPath);
  }

  return (
    <div className="flex-1 flex flex-col min-h-0">
      {/* Sub-mode switcher: Git Diff Review vs Workspace Files */}
      <div className="px-3 py-2 border-b border-zinc-200/80 dark:border-zinc-800/80 flex items-center justify-between gap-2 shrink-0">
        <div className="inline-flex items-center p-0.5 rounded-lg bg-zinc-100 dark:bg-zinc-900 text-[11px]">
          <button
            type="button"
            onClick={() => setSubMode('diff')}
            className={`px-2.5 py-1 rounded-md font-medium transition ${
              subMode === 'diff'
                ? 'bg-white dark:bg-zinc-800 text-zinc-900 dark:text-zinc-100 shadow-2xs'
                : 'text-zinc-500 hover:text-zinc-800 dark:hover:text-zinc-200'
            }`}
          >
            Git 变更 {changedCount > 0 ? `(${changedCount})` : ''}
          </button>
          <button
            type="button"
            onClick={() => setSubMode('files')}
            className={`px-2.5 py-1 rounded-md font-medium transition ${
              subMode === 'files'
                ? 'bg-white dark:bg-zinc-800 text-zinc-900 dark:text-zinc-100 shadow-2xs'
                : 'text-zinc-500 hover:text-zinc-800 dark:hover:text-zinc-200'
            }`}
          >
            工作区文件 ({files.length})
          </button>
        </div>

        <div className="flex items-center gap-1">
          {gitSource === 'contract_preview' && subMode === 'diff' && (
            <span className="text-[10px] px-1.5 py-0.5 rounded bg-amber-500/15 text-amber-700 dark:text-amber-300 font-medium">
              契约预览
            </span>
          )}
          <button
            type="button"
            onClick={() => {
              void loadDiffData();
              void loadWorkspaceFiles();
            }}
            className="p-1 rounded-md text-zinc-400 hover:text-zinc-800 dark:hover:text-zinc-100"
            title="刷新"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
          </button>
        </div>
      </div>

      {subMode === 'diff' ? (
        gitSource === 'unavailable' ? (
          <div className="flex-1 flex flex-col items-center justify-center px-6 py-10 text-center space-y-3">
            <FileCode2 className="w-8 h-8 text-zinc-300 dark:text-zinc-700" strokeWidth={1.5} />
            <div className="text-xs font-medium text-zinc-700 dark:text-zinc-200">
              等待 Track 2（Git 与 LSP 代码智能）后端接入
            </div>
            <p className="text-[11px] text-zinc-500 leading-relaxed max-w-[260px]">
              当前后端尚未挂载 `/api/v2/sessions/:id/git/*` 接口。你可以切换到「工作区文件」查看实时文件，或开启契约预览查看完整 Diff 审阅交互。
            </p>
            <div className="flex items-center gap-2 pt-1">
              <button
                type="button"
                onClick={onToggleContractMock}
                className="inline-flex items-center gap-1 px-3 py-1.5 rounded-lg bg-zinc-900 dark:bg-zinc-100 text-white dark:text-zinc-900 text-xs font-medium"
              >
                <Sparkles className="w-3.5 h-3.5" />
                开启契约预览
              </button>
              <button
                type="button"
                onClick={() => setSubMode('files')}
                className="px-3 py-1.5 rounded-lg border border-zinc-200 dark:border-zinc-700 text-xs text-zinc-600 dark:text-zinc-300"
              >
                查看文件树
              </button>
            </div>
          </div>
        ) : (
          <div className="flex-1 flex flex-col min-h-0 overflow-hidden">
            {/* Branch + LSP Diagnostics Strip */}
            <div className="px-3 py-2 bg-zinc-50/70 dark:bg-zinc-900/50 border-b border-zinc-200/70 dark:border-zinc-800/80 flex items-center justify-between gap-2 text-[11px]">
              <span className="inline-flex items-center gap-1.5 font-mono text-zinc-700 dark:text-zinc-300 truncate">
                <GitBranch className="w-3 h-3 text-indigo-500 shrink-0" />
                <span className="truncate">
                  {status && !status.isGitRepo ? '非 Git 仓库' : status?.branch || 'HEAD'}
                </span>
              </span>
              {(errorCount > 0 || warnCount > 0) && (
                <span className="inline-flex items-center gap-1 text-amber-600 dark:text-amber-400 tabular-nums shrink-0">
                  <AlertTriangle className="w-3 h-3" />
                  {errorCount > 0 ? `${errorCount} 错误` : ''} {warnCount > 0 ? `${warnCount} 警告` : ''}
                </span>
              )}
            </div>

            {/* Changed Files List */}
            <div className="max-h-40 overflow-y-auto border-b border-zinc-200/70 dark:border-zinc-800/80 p-1.5 space-y-0.5 shrink-0">
              {status && !status.isGitRepo ? (
                <div className="py-5 px-3 text-center text-xs text-zinc-400 space-y-1.5">
                  <div>当前工作区不是 Git 仓库根目录</div>
                  <button
                    type="button"
                    onClick={() => setSubMode('files')}
                    className="text-[11px] text-indigo-600 dark:text-indigo-400 hover:underline"
                  >
                    切换到「工作区文件」查看文件
                  </button>
                </div>
              ) : status?.files.length === 0 ? (
                <div className="py-5 text-center text-xs text-zinc-400">工作区干净，暂无未提交变更</div>
              ) : (
                status?.files.map((f) => {
                  const badge = STATUS_BADGE[f.status] ?? STATUS_BADGE.modified;
                  const active = selectedDiffPath === f.relPath;
                  return (
                    <div
                      key={f.relPath}
                      onClick={() => setSelectedDiffPath(f.relPath)}
                      className={`group flex items-center justify-between gap-2 px-2 py-1.5 rounded-lg text-xs cursor-pointer transition ${
                        active
                          ? 'bg-zinc-200/75 dark:bg-zinc-800 text-zinc-950 dark:text-white'
                          : 'text-zinc-600 dark:text-zinc-300 hover:bg-zinc-100 dark:hover:bg-zinc-800/50'
                      }`}
                    >
                      <span className="inline-flex items-center gap-1.5 min-w-0 truncate">
                        <span className={`text-[10px] font-mono font-semibold px-1 rounded ${badge.cls}`}>
                          {badge.label}
                        </span>
                        <span className="font-mono text-[11px] truncate">{f.relPath}</span>
                      </span>
                      <span className="inline-flex items-center gap-1.5 shrink-0">
                        <span className="text-[10px] font-mono tabular-nums text-emerald-600 dark:text-emerald-400">
                          +{f.additions}
                        </span>
                        <span className="text-[10px] font-mono tabular-nums text-rose-600 dark:text-rose-400">
                          -{f.deletions}
                        </span>
                        {confirmRevertPath === f.relPath ? (
                          <span
                            className="inline-flex items-center gap-1"
                            onClick={(e) => e.stopPropagation()}
                          >
                            <button
                              type="button"
                              disabled={revertingPath === f.relPath}
                              onClick={() => void handleRevert(f.relPath)}
                              className="px-1.5 py-0.5 rounded bg-rose-600 hover:bg-rose-500 text-white text-[10px] font-medium disabled:opacity-40"
                            >
                              确认撤销
                            </button>
                            <button
                              type="button"
                              onClick={() => setConfirmRevertPath(null)}
                              className="px-1 py-0.5 rounded text-zinc-500 hover:bg-zinc-200 dark:hover:bg-zinc-700 text-[10px]"
                            >
                              取消
                            </button>
                          </span>
                        ) : (
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              setConfirmRevertPath(f.relPath);
                            }}
                            className="opacity-0 group-hover:opacity-100 focus:opacity-100 p-0.5 rounded text-zinc-400 hover:text-rose-500 transition"
                            title="撤销该文件修改"
                          >
                            <RotateCcw className="w-3 h-3" />
                          </button>
                        )}
                      </span>
                    </div>
                  );
                })
              )}
            </div>

            {/* Active Diff File Toolbar */}
            {selectedDiffPath && changedCount > 0 && (
              <div className="px-3 py-1.5 border-b border-zinc-200/70 dark:border-zinc-800/80 bg-white dark:bg-[#141418] flex items-center justify-between gap-2 text-[11px] shrink-0">
                <span className="font-mono text-zinc-700 dark:text-zinc-200 truncate" title={selectedDiffPath}>
                  {selectedDiffPath}
                </span>
                <div className="flex items-center gap-1 shrink-0">
                  {changedCount > 1 && (
                    <span className="inline-flex items-center gap-0.5 mr-1 text-[10px] font-mono text-zinc-400">
                      <button
                        type="button"
                        onClick={() => stepDiffFile(-1)}
                        className="p-0.5 rounded hover:bg-zinc-100 dark:hover:bg-zinc-800 text-zinc-500"
                        title="上一个变更文件"
                      >
                        <ChevronLeft className="w-3.5 h-3.5" />
                      </button>
                      <span>
                        {activeDiffIndex >= 0 ? activeDiffIndex + 1 : 1}/{changedCount}
                      </span>
                      <button
                        type="button"
                        onClick={() => stepDiffFile(1)}
                        className="p-0.5 rounded hover:bg-zinc-100 dark:hover:bg-zinc-800 text-zinc-500"
                        title="下一个变更文件"
                      >
                        <ChevronRight className="w-3.5 h-3.5" />
                      </button>
                    </span>
                  )}
                  <button
                    type="button"
                    onClick={() => {
                      void copyTextToClipboard(selectedDiffPath).then((ok) => {
                        if (!ok) return;
                        setCopiedPath(true);
                        setTimeout(() => setCopiedPath(false), 1400);
                      });
                    }}
                    className="p-1 rounded hover:bg-zinc-100 dark:hover:bg-zinc-800 text-zinc-400 hover:text-zinc-700 dark:hover:text-zinc-200"
                    title="复制文件路径"
                  >
                    {copiedPath ? <Check className="w-3 h-3 text-emerald-500" /> : <Copy className="w-3 h-3" />}
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setSubMode('files');
                      void openFile(selectedDiffPath);
                    }}
                    className="p-1 rounded hover:bg-zinc-100 dark:hover:bg-zinc-800 text-zinc-400 hover:text-zinc-700 dark:hover:text-zinc-200"
                    title="在工作区文件中查看完整内容"
                  >
                    <FileText className="w-3 h-3" />
                  </button>
                </div>
              </div>
            )}

            {/* Unified Hunk Diff View with Dual Line Gutters */}
            <div className="flex-1 overflow-auto p-2.5 space-y-2 bg-zinc-50/40 dark:bg-[#0d0d10]">
              {activeDiff ? (
                activeDiff.binary ? (
                  <div className="py-8 text-center text-xs text-zinc-400">
                    二进制文件变更，暂不展示文本 Diff
                  </div>
                ) : activeDiff.hunks.length === 0 ? (
                  <div className="py-8 text-center text-xs text-zinc-400">
                    {activeDiff.truncated ? '文件差异过大，已被安全截断' : '该文件暂无可显示的文本差异区块'}
                  </div>
                ) : (
                  <>
                    {activeDiff.hunks.map((hunk) => (
                      <div
                        key={hunk.id}
                        className="rounded-xl border border-zinc-200/80 dark:border-zinc-800 overflow-hidden bg-white dark:bg-[#141418]"
                      >
                        <div className="px-2.5 py-1 bg-zinc-100/80 dark:bg-zinc-900 font-mono text-[10px] text-zinc-500 border-b border-zinc-200/70 dark:border-zinc-800">
                          {hunk.header}
                        </div>
                        <div className="font-mono text-[11px] leading-5 overflow-x-auto">
                          {hunk.lines.map((line, i) => (
                            <div
                              key={i}
                              className={`flex px-1.5 whitespace-pre ${
                                line.kind === 'add'
                                  ? 'bg-emerald-500/12 text-emerald-800 dark:text-emerald-300'
                                  : line.kind === 'delete'
                                    ? 'bg-rose-500/12 text-rose-800 dark:text-rose-300'
                                    : 'text-zinc-600 dark:text-zinc-400'
                              }`}
                            >
                              <span className="w-8 shrink-0 text-right pr-1.5 select-none text-[10px] text-zinc-400/75 tabular-nums">
                                {line.oldLine ?? ''}
                              </span>
                              <span className="w-8 shrink-0 text-right pr-2 select-none text-[10px] text-zinc-400/75 tabular-nums border-r border-zinc-200/50 dark:border-zinc-800/70 mr-1.5">
                                {line.newLine ?? ''}
                              </span>
                              <span className="w-3.5 shrink-0 select-none opacity-70 font-semibold">
                                {line.kind === 'add' ? '+' : line.kind === 'delete' ? '-' : ' '}
                              </span>
                              <span className="flex-1">{line.content}</span>
                            </div>
                          ))}
                        </div>
                      </div>
                    ))}
                    {activeDiff.truncated && (
                      <div className="text-center text-[11px] text-zinc-400 py-1">
                        差异内容较长，仅展示前面部分区块
                      </div>
                    )}
                  </>
                )
              ) : (
                <div className="py-8 text-center text-xs text-zinc-400">
                  选择上方变更文件查看逐行 Diff
                </div>
              )}

              {diagnostics.length > 0 && (
                <div className="rounded-xl border border-amber-200/80 dark:border-amber-800/60 bg-amber-50/50 dark:bg-amber-950/20 p-2.5 space-y-1">
                  <div className="text-[11px] font-medium text-amber-800 dark:text-amber-300">
                    LSP 实时诊断 ({diagnostics.length})
                  </div>
                  {diagnostics.map((d, idx) => (
                    <div key={idx} className="text-[11px] text-amber-900/85 dark:text-amber-200/85 font-mono">
                      {d.relPath}:{d.line} {d.message}
                    </div>
                  ))}
                </div>
              )}
            </div>

            {/* Commit Bar */}
            {changedCount > 0 && (
              <div className="p-2.5 border-t border-zinc-200/80 dark:border-zinc-800 flex items-center gap-1.5 shrink-0 bg-white dark:bg-[#141418]">
                <input
                  value={commitMsg}
                  onChange={(e) => setCommitMsg(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && !e.nativeEvent.isComposing) void handleCommit();
                  }}
                  placeholder="输入提交信息，一键 Commit..."
                  className="flex-1 min-w-0 rounded-lg border border-zinc-200 dark:border-zinc-700 bg-zinc-50 dark:bg-zinc-900 px-2.5 py-1.5 text-xs focus:outline-none focus:border-indigo-500"
                />
                <button
                  type="button"
                  disabled={!commitMsg.trim() || committing}
                  onClick={() => void handleCommit()}
                  className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-zinc-900 dark:bg-zinc-100 text-white dark:text-zinc-900 text-xs font-medium disabled:opacity-40 shrink-0"
                >
                  {committing ? <Check className="w-3.5 h-3.5" /> : <GitCommitHorizontal className="w-3.5 h-3.5" />}
                  提交
                </button>
              </div>
            )}
          </div>
        )
      ) : (
        /* Live Workspace File Browser */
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
                title="在系统文件管理器中打开"
              >
                <ExternalLink className="w-3.5 h-3.5" />
              </button>
            )}
          </div>

          <div className="max-h-48 overflow-y-auto p-1.5 space-y-0.5 border-b border-zinc-200/70 dark:border-zinc-800/80 shrink-0">
            {files.length === 0 ? (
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
            {selectedFile ? (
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
      )}
    </div>
  );
}
