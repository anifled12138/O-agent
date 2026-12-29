import type { Hono } from 'hono';
import type { McpServerConfigInput } from '../mcp-manager.js';
import type { ServerRouteContext } from './context.js';

/**
 * MCP server management routes (Track 6 territory).
 */
export function registerMcpRoutes(app: Hono, ctx: ServerRouteContext): void {
  app.get('/api/v2/mcp/servers', (c) => {
    return c.json({ servers: ctx.mcpManager.listServers() });
  });

  app.post('/api/v2/mcp/servers', async (c) => {
    try {
      const body = (await c.req.json()) as McpServerConfigInput;
      const server = await ctx.mcpManager.upsertServer(body);
      return c.json({ ok: true, server });
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
    }
  });

  app.post('/api/v2/mcp/servers/:id/toggle', async (c) => {
    try {
      const body = (await c.req.json()) as { enabled: boolean };
      const server = await ctx.mcpManager.toggleServer(c.req.param('id'), Boolean(body.enabled));
      return c.json({ ok: true, server });
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
    }
  });

  app.post('/api/v2/mcp/servers/:id/refresh', async (c) => {
    try {
      const server = await ctx.mcpManager.refreshServer(c.req.param('id'));
      return c.json({ ok: true, server });
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
    }
  });

  app.delete('/api/v2/mcp/servers/:id', async (c) => {
    await ctx.mcpManager.deleteServer(c.req.param('id'));
    return c.json({ ok: true });
  });
}
