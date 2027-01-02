import { LoadStatus } from '../LoadStatus';
import { domainFailure, getDomain, type DomainState } from '../../services/httpClient';
import { useCallback, useEffect, useRef, useState } from 'react';
import {
  AlertTriangle, Check, ChevronLeft, ChevronRight, Copy, FileText, GitBranch, GitCommitHorizontal,
  RefreshCw,
} from 'lucide-react';
import type { GitFileDiff, GitStatusSummary, LspDiagnosticItem } from '@harness/api-contracts';
import { type ChatSession, type WorkspaceFile } from '../../api';
import { gitApi } from '../../services/workbenchApi';
import { copyTextToClipboard } from '../../utils/clipboard';
import { ChangedFiles } from './ChangedFiles';
import { WorkspaceFiles } from './WorkspaceFiles';
import { DiffHunks } from './DiffHunks';

export function DiffReviewPane({
  session,
  fileToOpen,
  onToast,
}: {
  session: ChatSession;
  fileToOpen?: string | null;
  onToast: (msg: string, err?: boolean) => void;
}) {
  const [subMode, setSubMode] = useState<'diff' | 'files'>(fileToOpen ? 'files' : 'diff');
  const [loading, setLoading] = useState(false);

  // Git Diff Review state (Track 2 contract)
  const [diagnosticState, setDiagnosticState] = useState<DomainState>();
  const [diffState, setDiffState] = useState<DomainState>();
  const [fileListState, setFileListState] = useState<DomainState>();
  const [fileState, setFileState] = useState<DomainState>();
  const [gitSource, setGitSource] = useState<DomainState>();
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
  const fileListSeqRef = useRef(0);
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
      setGitSource(stRes);
      setDiagnosticState(diagRes);
      setStatus(stRes.data);
      setDiagnostics(diagRes.data);
      const changed = stRes.data?.files ?? [];
      const firstPath = changed[0]?.relPath ?? null;
      setSelectedDiffPath((prev) =>
        prev && changed.some((f) => f.relPath === prev) ? prev : firstPath,
      );
    } catch (err) {
      if (seq === diffLoadSeqRef.current) setGitSource(domainFailure(err));
    } finally {
      if (seq === diffLoadSeqRef.current) setLoading(false);
    }
  }, [session.id]);

  const loadWorkspaceFiles = useCallback(async () => {
    const seq = ++fileListSeqRef.current;
    const result = await getDomain<{ files: WorkspaceFile[] }>(`/api/v2/sessions/${session.id}/files`);
    if (seq !== fileListSeqRef.current) return;
    setFileListState(result);
    setFiles(result.data?.files ?? []);
  }, [session.id]);

  const openFile = useCallback(
    async (relPath: string) => {
      const seq = ++fileReqSeqRef.current;
      setSelectedFile(relPath);
      setFileState(undefined);
      const result = await getDomain<{ content: string }>(`/api/v2/sessions/${session.id}/file?path=${encodeURIComponent(relPath)}`);
      if (seq !== fileReqSeqRef.current) return;
      setFileState(result);
      setFileContent(result.data?.content ?? '');
    },
    [session.id],
  );

  // Initial load on session switch (immediate)
  useEffect(() => {
    ++fileReqSeqRef.current;
    setSelectedFile(null);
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

  // Keep the current page mounted across background refreshes of the same file.
  useEffect(() => {
    setDiffState(undefined);
    setActiveDiff(null);
  }, [session.id, selectedDiffPath]);

  useEffect(() => {
    if (!selectedDiffPath || gitSource?.source !== 'live') {
      setActiveDiff(null);
      return;
    }
    let cancelled = false;
    void gitApi.getDiff(session.id, selectedDiffPath).then((res) => {
      if (cancelled) return;
      setDiffState(res);
      setActiveDiff(res.data[0] ?? null);
    }).catch(error => {
      if (!cancelled) setDiffState(domainFailure(error));
    });
    return () => {
      cancelled = true;
    };
  }, [session.id, selectedDiffPath, gitSource]);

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
            工作区文件 {fileListState?.source === 'live' && `(${files.length})`}
          </button>
        </div>

        <div className="flex items-center gap-1">
          <button
            type="button"
            onClick={() => {
              void loadDiffData();
              void loadWorkspaceFiles();
            }}
            className="p-1 rounded-md text-zinc-400 hover:text-zinc-800 dark:hover:text-zinc-100"
            aria-label="刷新" data-oa-tip=""
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
          </button>
        </div>
      </div>

      {subMode === 'diff' ? (
        gitSource?.source !== 'live' ? (
          <LoadStatus label="Git 状态" state={gitSource} retry={loadDiffData} />
        ) : (
          <div className="flex-1 flex flex-col min-h-0 overflow-hidden">
            <LoadStatus label="LSP 诊断" state={diagnosticState} retry={loadDiffData} />
            <div className="px-3 py-2 bg-zinc-50/70 dark:bg-zinc-900/50 border-b border-zinc-200/70 dark:border-zinc-800/80 flex items-center justify-between gap-2 text-[11px]">
              <span className="inline-flex items-center gap-1.5 font-mono text-zinc-700 dark:text-zinc-300 truncate">
                <GitBranch className="w-3 h-3 text-zinc-500 shrink-0" />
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

            <ChangedFiles
              status={status}
              selectedDiffPath={selectedDiffPath}
              setSelectedDiffPath={setSelectedDiffPath}
              setSubMode={setSubMode}
              handleRevert={handleRevert}
              revertingPath={revertingPath}
              confirmRevertPath={confirmRevertPath}
              setConfirmRevertPath={setConfirmRevertPath}
            />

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
                        aria-label="上一个变更文件" data-oa-tip=""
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
                        aria-label="下一个变更文件" data-oa-tip=""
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
                    aria-label="复制文件路径" data-oa-tip=""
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
                    aria-label="在工作区文件中查看完整内容" data-oa-tip=""
                  >
                    <FileText className="w-3 h-3" />
                  </button>
                </div>
              </div>
            )}

            {/* Unified Hunk Diff View with Dual Line Gutters */}
            <div className="flex-1 overflow-auto p-2.5 space-y-2 bg-zinc-50/40 dark:bg-[#0d0d10]">
              {selectedDiffPath && diffState?.source !== 'live' ? (
                <LoadStatus label="文件差异" state={diffState} retry={loadDiffData} />
              ) : activeDiff ? (
                activeDiff.binary ? (
                  <div className="py-8 text-center text-xs text-zinc-400">
                    二进制文件变更，暂不展示文本 Diff
                  </div>
                ) : activeDiff.hunks.length === 0 ? (
                  <div className="py-8 text-center text-xs text-zinc-400">
                    {activeDiff.truncated ? '文件差异过大，已被安全截断' : '该文件暂无可显示的文本差异区块'}
                  </div>
                ) : (
                  <DiffHunks key={JSON.stringify([session.id, selectedDiffPath])} diff={activeDiff} />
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
                  placeholder="提交说明..."
                  className="flex-1 min-w-0 rounded-lg border border-zinc-200 dark:border-zinc-700 bg-zinc-50 dark:bg-zinc-900 px-2.5 py-1.5 text-xs focus:outline-none focus:border-zinc-400 dark:focus:border-zinc-500"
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
        <WorkspaceFiles
          session={session}
          fileListState={fileListState}
          loadWorkspaceFiles={loadWorkspaceFiles}
          files={files}
          selectedFile={selectedFile}
          openFile={openFile}
          fileState={fileState}
          fileContent={fileContent}
        />
      )}
    </div>
  );
}
