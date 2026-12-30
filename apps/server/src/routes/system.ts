import path from 'node:path';
import type { Hono } from 'hono';
import { serveStatic } from '@hono/node-server/serve-static';
import { keyOptional } from '@harness/provider';
import {
  exportDeclarativeProfile,
  importDeclarativeProfile,
  type DeclarativeOAgentProfile,
} from '../profile.js';
import type { ServerRouteContext } from './context.js';

export function registerSystemRoutes(app: Hono, ctx: ServerRouteContext): void {
  // 1. Health
  app.get('/api/v2/health', (c) => {
    const mem = process.memoryUsage();
    const authHeader = c.req.header('authorization')?.replace(/^Bearer\s+/i, '').trim();
    const alreadyAuthed = Boolean(ctx.config.authToken) && ctx.isValidAuthToken(authHeader);
    return c.json({
      ok: true,
      runtime: ctx.getSelfNodeInfo(),
      epochSnapshot: ctx.kernel.getEpochSnapshot(),
      memoryMb: { rss: Math.round(mem.rss / 1024 / 1024), heapUsed: Math.round(mem.heapUsed / 1024 / 1024) },
      hasConfiguredProvider: ctx.store.listProviders().some((p) => keyOptional(p.kind, p.baseUrl) || p.hasApiKey),
      authRequired: Boolean(ctx.config.authToken) && !alreadyAuthed,
    });
  });

  // Append-only Event Audit Log & Real Token/Cache Stats
  app.get('/api/v2/events', (c) => {
    const taskId = c.req.query('taskId') || undefined;
    const kind = c.req.query('kind') || undefined;
    const limit = Number(c.req.query('limit') ?? 100);
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1000) {
      return c.json({ error: 'limit must be an integer between 1 and 1000' }, 400);
    }
    const afterId = c.req.query('afterId');
    if (afterId !== undefined) {
      const page = ctx.store.replayEvents(afterId, taskId, kind, limit);
      if (!page) return c.json({ error: 'Unknown event cursor' }, 400);
      return c.json(page);
    }
    return c.json({
      events: ctx.store.listEvents({ taskId, kind, limit }),
      chain: ctx.store.verifyEventChain(),
      stats: ctx.store.getUsageStats(),
    });
  });

  // Declarative Profile Export / Import (zero secrets)
  app.get('/api/v2/profile/export', (c) => {
    const profile = exportDeclarativeProfile({
      runtimeName: ctx.config.runtimeName,
      store: ctx.store,
      pluginCenter: ctx.pluginCenter,
      mcpManager: ctx.mcpManager,
    });
    return c.json({ ok: true, profile });
  });

  app.post('/api/v2/profile/import', async (c) => {
    try {
      const body = (await c.req.json()) as { profile: DeclarativeOAgentProfile };
      const res = await importDeclarativeProfile({
        profile: body.profile,
        store: ctx.store,
        pluginCenter: ctx.pluginCenter,
        toolManager: ctx.toolManager,
        scheduler: ctx.scheduler,
      });
      return c.json({ ok: true, ...res });
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
    }
  });
}

export function registerStaticWebRoutes(app: Hono, ctx: ServerRouteContext): void {
  // Serve built Web UI (registered LAST so it never intercepts API or .well-known routes)
  app.get('/api/*', c => c.json({ error: 'Not found' }, 404));
  if (ctx.config.webDistDir) {
    const index = serveStatic({ path: path.join(ctx.config.webDistDir, 'index.html') });
    app.get('/plugin-ui/*', c => c.text('Not found', 404));
    app.use('/*', serveStatic({ root: ctx.config.webDistDir }));
    app.get('*', async (c, next) => {
      const pathname = c.req.path;
      if (pathname.startsWith('/assets/') || path.posix.extname(pathname)) return c.text('Not found', 404);
      return (await index(c, next)) ?? c.notFound();
    });
  }
}
