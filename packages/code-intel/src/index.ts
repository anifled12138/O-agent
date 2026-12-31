import type {
  GitCommitRequest,
  GitFileDiff,
  GitStatusSummary,
  LspDiagnosticItem,
  WorktreeInfo,
} from '@harness/protocol';

export const CODE_INTEL_PACKAGE_VERSION = '2.0.0';

/**
 * Shared Worktree isolation pool contract exposed via kernel ServiceRegistry (`git.worktrees`).
 * Implemented in Track 2 and consumed by Track 3 writable subagents.
 */
export interface WorktreePoolService {
  list(workspaceDir: string): Promise<WorktreeInfo[]>;
  create(params: { workspaceDir: string; label: string; baseRef?: string; ownerTaskId?: string }): Promise<WorktreeInfo>;
  diff(worktreePath: string): Promise<GitFileDiff[]>;
  remove(worktreePath: string, force?: boolean): Promise<{ ok: boolean }>;
}

/**
 * Shared Git + LSP workspace intelligence facade owned by Track 2.
 */
export interface CodeIntelService {
  status(workspaceDir: string): Promise<GitStatusSummary>;
  diff(workspaceDir: string, relPath?: string): Promise<GitFileDiff[]>;
  commit(workspaceDir: string, req: GitCommitRequest): Promise<{ ok: boolean; commitSha?: string }>;
  diagnostics(workspaceDir: string, relPaths?: string[]): Promise<LspDiagnosticItem[]>;
}

export * from './git.js';
export * from './verify-discovery.js';
export * from './pool.js';
export * from './patch.js';
export * from './lsp.js';
export { language as sourceLanguage } from './sources.js';
export * from './plugins.js';
