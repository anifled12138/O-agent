import type { Hono } from 'hono';
import type { ServerRouteContext } from './context.js';

/**
 * Reserved Track 5 route slot: 3-tier persistent Memory & automatic Evolution Inbox review queue.
 * Mounts under `/api/v2/memory/*` and `/api/v2/evolution/inbox/*`.
 */
export function registerMemoryRoutes(_app: Hono, _ctx: ServerRouteContext): void {
  // Owned exclusively by Track 5 (`feat/t5-memory-auto`).
}
