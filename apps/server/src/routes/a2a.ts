import type { Hono } from 'hono';
import type { ServerRouteContext } from './context.js';

/**
 * Reserved Track 6 route slot: Standard A2A Server (`/.well-known/agent-card.json`) & A2A Client peers.
 * Mounts under `/.well-known/agent-card.json` and `/api/v2/a2a/*`.
 */
export function registerA2ARoutes(_app: Hono, _ctx: ServerRouteContext): void {
  // Owned exclusively by Track 6 (`feat/t6-a2a-mcp`).
}
