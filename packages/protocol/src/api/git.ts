/**
 * Track 2 (Code Intelligence + Git Worktree) <-> Track 1 (Frontend Diff Review) API contract.
 */

export type GitFileStatusKind =
  | 'added'
  | 'modified'
  | 'deleted'
  | 'renamed'
  | 'untracked'
  | 'conflicted';

export interface GitChangedFile {
  relPath: string;
  oldPath?: string;
  status: GitFileStatusKind;
  staged: boolean;
  additions: number;
  deletions: number;
}

export interface GitStatusSummary {
  isGitRepo: boolean;
  branch: string;
  headSha?: string;
  ahead: number;
  behind: number;
  clean: boolean;
  files: GitChangedFile[];
}

export interface GitDiffHunkLine {
  kind: 'context' | 'add' | 'delete';
  oldLine?: number;
  newLine?: number;
  content: string;
}

export interface GitDiffHunk {
  id: string;
  header: string;
  oldStart: number;
  oldLines: number;
  newStart: number;
  newLines: number;
  lines: GitDiffHunkLine[];
}

export interface GitFileDiff {
  relPath: string;
  status: GitFileStatusKind;
  binary: boolean;
  additions: number;
  deletions: number;
  hunks: GitDiffHunk[];
  truncated?: boolean;
}

export interface GitCommitRequest {
  message: string;
  paths?: string[];
}

export interface WorktreeInfo {
  id: string;
  label: string;
  path: string;
  branch: string;
  headSha: string;
  ownerTaskId?: string;
  status: 'active' | 'clean' | 'dirty' | 'removed';
  createdAt: string;
}

export type LspDiagnosticSeverity = 'error' | 'warning' | 'info' | 'hint';

export interface LspDiagnosticItem {
  relPath: string;
  line: number;
  column: number;
  endLine?: number;
  endColumn?: number;
  severity: LspDiagnosticSeverity;
  code?: string;
  source?: string;
  message: string;
}
