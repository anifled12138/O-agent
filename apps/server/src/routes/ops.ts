import type { Hono } from 'hono';
import type { ServerRouteContext } from './context.js';

/**
 * Unattended Cloud Triggers, IM Notifications (Feishu / Telegram / WeCom / Webhook),
 * Live Observability, Backup & Master Secret Rotation routes (Phase 2 — Track 10B exclusive territory).
 * Pre-mounted before static web routes so Track 10B never touches `app.ts` or `routes/index.ts`.
 *
 * Planned endpoints:
 * - CRUD + test: /api/v2/ops/channels (Feishu / Telegram / WeCom / Webhook)
 * - GET  /api/v2/ops/notifications/logs
 * - CRUD: /api/v2/ops/triggers (webhook / github_webhook / file_watch)
 * - POST /hooks/:triggerId (public HMAC-SHA256 verified inbound webhook outside `/api/v2/*`)
 * - POST /ops/callback/:token (public signed one-time remote approval callback outside `/api/v2/*`)
 * - GET  /api/v2/ops/metrics & GET /api/v2/ops/logs
 * - POST /api/v2/ops/subprocesses/:kind/:id/recycle
 * - POST /api/v2/ops/backup/export & POST /api/v2/ops/backup/verify
 * - POST /api/v2/ops/vault/rotate
 */
export function registerOpsRoutes(_app: Hono, _ctx: ServerRouteContext): void {
  // Implemented by Track 10B (feat/t10-cloud-ops)
}
