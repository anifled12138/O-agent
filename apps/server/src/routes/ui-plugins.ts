import type { Hono } from 'hono';
import type { ServerRouteContext } from './context.js';

/**
 * Dynamic UI Plugin Host routes (Phase 2 — Track 8B exclusive territory).
 * Pre-mounted before static web routes so Track 8B never touches `app.ts` or `routes/index.ts`.
 *
 * Planned endpoints:
 * - GET  /api/v2/ui-panels
 * - GET  /api/v2/ui-panels/events (SSE live `plugin_ui_changed` hot-mount notifications)
 * - POST /api/v2/ui-panels/:pluginId/:panelId/ticket (mint ephemeral read-only ticket)
 * - POST /api/v2/ui-panels/:pluginId/invoke/:toolName (scoped own-tool invocation via Microkernel)
 * - GET/PUT/DELETE /api/v2/ui-panels/:pluginId/kv/:key (scoped plugin KV via `ctx.store.plugins`)
 * - GET  /plugin-ui/:ticket/* (zero-trust static sandbox asset server with strict CSP; no master authToken)
 * - GET  /plugin-ui-sdk/bridge.js & /plugin-ui-sdk/theme.css
 */
export function registerUiPluginRoutes(_app: Hono, _ctx: ServerRouteContext): void {
  // Implemented by Track 8B (feat/t8-ui-plugins-backend)
}
