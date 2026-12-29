import type { Hono } from 'hono';
import type { ServerRouteContext } from './context.js';

/**
 * Reserved Track 2 route slot: Git status/diff/commit/worktrees & LSP diagnostics.
 * Mounts under `/api/v2/sessions/:id/git/*`, `/api/v2/sessions/:id/worktrees/*`, `/api/v2/sessions/:id/lsp/*`.
 */
export function registerGitRoutes(_app: Hono, _ctx: ServerRouteContext): void {
  // Owned exclusively by Track 2 (`feat/t2-code-intel-git`).
}
