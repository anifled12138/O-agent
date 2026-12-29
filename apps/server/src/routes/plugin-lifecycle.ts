import type { Hono } from 'hono';
import type { ServerRouteContext } from './context.js';

/**
 * Plugin Bundle Full Lifecycle, Version Governance & Settings routes (Phase 2 — Track 9B exclusive territory).
 * Pre-mounted before static web routes so Track 9B never touches `app.ts` or `routes/index.ts`.
 *
 * Planned endpoints:
 * - GET  /api/v2/plugin-bundles/:id/lifecycle
 * - POST /api/v2/plugin-bundles/preview-upgrade (SemVer compat + PermissionDiff preview)
 * - POST /api/v2/plugin-bundles/:id/approve-upgrade
 * - POST /api/v2/plugin-bundles/:id/reject-upgrade
 * - POST /api/v2/plugin-bundles/:id/rollback
 * - GET/PUT /api/v2/plugin-bundles/:id/settings (JSON Schema validated + SecretVault encrypted)
 * - DELETE /api/v2/plugin-bundles/:id/data (clean KV + settings purge)
 */
export function registerPluginLifecycleRoutes(_app: Hono, _ctx: ServerRouteContext): void {
  // Implemented by Track 9B (feat/t9-plugin-lifecycle)
}
