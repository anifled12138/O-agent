import type { Hono } from 'hono';
import type { ServerRouteContext } from './context.js';

/**
 * Reserved Track 3 route slot: Custom Subagent role profiles & writable multi-agent tasks.
 * Mounts under `/api/v2/agents/*` and `/api/v2/sessions/:id/subagents/*`.
 */
export function registerAgentRoutes(_app: Hono, _ctx: ServerRouteContext): void {
  // Owned exclusively by Track 3 (`feat/t3-subagent-tier`).
}
