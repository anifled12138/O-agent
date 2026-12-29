import type { Hono } from 'hono';
import type { ServerRouteContext } from './context.js';

/**
 * Reserved Track 7 route slot: Benchmark suites, live-model eval runs & deployment health diagnostics.
 * Mounts under `/api/v2/eval/*`.
 */
export function registerEvalRoutes(_app: Hono, _ctx: ServerRouteContext): void {
  // Owned exclusively by Track 7 (`feat/t7-eval-release`).
}
