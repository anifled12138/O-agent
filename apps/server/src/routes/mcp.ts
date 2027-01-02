import { redact } from '../store-ops.js';
import { newId } from '@harness/protocol';
import { cancel, hasBearer, inbound, submit } from './a2a.js';
import { Hono } from 'hono';
import type { McpServerConfigInput } from '../mcp-manager.js';
import type { ServerRouteContext } from './context.js';

/**
 * MCP server management routes (Track 6 territory).
 */
export function registerMcpRoutes(root: Hono, ctx: ServerRouteContext): void {
  const app = new Hono();
  const manager = ctx.mcpManager;
  manager.setLocalMode(ctx.config.runtimeKind === 'local');
  app.onError((_err, c) => c.json({ error: 'MCP request failed' }, 400));
  app.use('/api/v2/mcp/*', async (c, next) => {
    if ((ctx.config.runtimeKind === 'cloud' || ctx.config.authToken) && !hasBearer(c, ctx))
      return c.json({ error: 'Bearer required' }, 401);
    await next();
  });
  app.get('/api/v2/mcp/servers', (c) => {
    return c.json({ servers: manager.listServers('protocol') });
  });

  app.post('/api/v2/mcp/servers', async (c) => {
    try {
      const body = (await c.req.json()) as McpServerConfigInput;
      const server = await ctx.mcpManager.upsertServer(body);
      return c.json({ ok: true, server });
    } catch (err) {
      return c.json({ error: 'MCP configuration failed' }, 400);
    }
  });

  app.post('/api/v2/mcp/servers/:id/toggle', async (c) => {
    try {
      const body = (await c.req.json()) as { enabled: boolean };
      if (typeof body.enabled !== 'boolean') return c.json({ error: 'Invalid enabled' }, 400);
      const server = await ctx.mcpManager.toggleServer(c.req.param('id'), body.enabled);
      return c.json({ ok: true, server });
    } catch (err) {
      return c.json({ error: 'MCP configuration failed' }, 400);
    }
  });

  app.post('/api/v2/mcp/servers/:id/refresh', async (c) => {
    try {
      const server = await ctx.mcpManager.refreshServer(c.req.param('id'));
      return c.json({ ok: true, server });
    } catch (err) {
      return c.json({ error: 'MCP configuration failed' }, 400);
    }
  });

  app.delete('/api/v2/mcp/servers/:id', async (c) => {
    await ctx.mcpManager.deleteServer(c.req.param('id'));
    return c.json({ ok: true });
  });

  const discovery = new Hono();
  discovery.get('/:id/resources', c =>
    c.json({ resources: manager.listResources(c.req.param('id')) }));
  discovery.post('/:id/resources/read', async c =>
    c.json(await manager.readResource(c.req.param('id'), (await c.req.json()).uri)));
  discovery.get('/:id/prompts', c =>
    c.json({ prompts: manager.listPrompts(c.req.param('id')) }));
  discovery.post('/:id/prompts/get', async c => {
    const body = await c.req.json();
    return c.json(await manager.getPrompt(c.req.param('id'), body.name, body.arguments));
  });

  app.route('/api/v2/mcp/servers', discovery);
  app.route('/api/v2/mcp', discovery);

  app.post('/api/v2/mcp/servers/:id/oauth/start', async c => {
    if (!hasBearer(c, ctx)) return c.json({ error: 'Bearer required' }, 401);
    const body = await c.req.json();
    const redirectUri = new URL('/oauth/mcp/callback', process.env.O_AGENT_PUBLIC_URL || c.req.url).href;
    return c.json(await manager.startOAuth(c.req.param('id'), { ...body, redirectUri }));
  });
  app.get('/oauth/mcp/callback', async c => {
    c.header('Cache-Control', 'no-store');
    c.header('Referrer-Policy', 'no-referrer');
    await manager.completeOAuth(c.req.query('state') ?? '', c.req.query('code') ?? '');
    return c.text('MCP connected. You may close this window.');
  });

  const exposed = () => !!ctx.config.authToken && ctx.store.getSetting<boolean>('mcp_server_enabled', false) === true;
  app.get('/api/v2/mcp/exposure', c => c.json({ enabled: exposed() }));
  app.post('/api/v2/mcp/exposure', async c => {
    if (!hasBearer(c, ctx)) return c.json({ error: 'Bearer required' }, 401);
    const { enabled } = await c.req.json();
    if (typeof enabled !== 'boolean') return c.json({ error: 'Invalid enabled' }, 400);
    ctx.store.setSetting('mcp_server_enabled', enabled);
    return c.json({ enabled: exposed() });
  });

  app.get('/mcp', c => c.body(null, exposed() ? 405 : 404));
  app.post('/mcp', async c => {
    if (!exposed()) return c.notFound();
    const origin = c.req.header('origin');
    if (origin && origin !== new URL(process.env.O_AGENT_PUBLIC_URL || c.req.url).origin &&
        !ctx.extraOrigins.includes(origin)) return c.body(null, 403);
    if (!hasBearer(c, ctx)) return c.json({ error: 'Bearer required' }, 401, { 'WWW-Authenticate': 'Bearer' });
    const req = await c.req.json().catch(() => undefined);
    const id = req?.id ?? null;
    const ok = (result: unknown) => c.json({ jsonrpc: '2.0', id, result });
    const error = (code: number, message: string) => c.json({ jsonrpc: '2.0', id, error: { code, message } });
    if (req === undefined) return error(-32700, 'Parse error');
    if (req?.jsonrpc !== '2.0' || typeof req.method !== 'string') return error(-32600, 'Invalid request');
    if (id === null && req.method.startsWith('notifications/')) return c.body(null, 202);
    if (typeof id !== 'number' && typeof id !== 'string') return error(-32600, 'Invalid request');
    const versions = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
    const version = c.req.header('MCP-Protocol-Version');
    if (version && !versions.includes(version)) return c.body(null, 400);
    if (req.method === 'initialize') return ok({
      protocolVersion: versions.includes(req.params?.protocolVersion) ? req.params.protocolVersion : versions[0],
      capabilities: { tools: {} }, serverInfo: { name: 'O-Agent', version: '2.0.0' },
    });
    if (req.method === 'ping') return ok({});
    if (!['tools/list', 'tools/call'].includes(req.method)) return error(-32601, 'Method not found');
    const lease = ctx.kernel.acquireLease();
    try {
      // Exclude substrate, external bridges and privileged tools even when names collide.
      const workshop = lease.listContracts().filter(t => t.tags.includes('plugin-bundle') &&
        t.tier === 'L1_FRAGMENT' && t.effectClass === 'read_only' && t.status === 'active' &&
        ctx.toolManager.listPublishedTools().some(tool => tool.id === t.id && tool.enabled));
      const actions = [
        ['task_submit', 'Submit an isolated, budgeted O-Agent task. Poll task_get for its final state.', 'prompt'],
        ['task_get', 'Read status and the final text of an O-Agent task.', 'id'],
        ['task_cancel', 'Request cancellation of an active O-Agent task.', 'id'],
      ];
      if (req.method === 'tools/list') return ok({ tools: [
        ...actions.map(([name, description, key]) => ({ name, description, inputSchema: {
          type: 'object', properties: { [key]: { type: 'string' } }, required: [key], additionalProperties: false,
        } })),
        ...workshop.map(t => ({ name: 'workshop_' + t.name, description: t.description, inputSchema: t.inputSchema })),
      ] });
      const name = req.params?.name;
      const args = req.params?.arguments ?? {};
      if (!args || typeof args !== 'object' || Array.isArray(args)) return error(-32602, 'Invalid arguments');
      let output: unknown;
      if (name === 'task_submit') output = submit(ctx, args.prompt);
      else if (name === 'task_get') output = inbound(ctx, args.id);
      else if (name === 'task_cancel') output = await cancel(ctx, args.id);
      else {
        const tool = workshop.find(t => 'workshop_' + t.name === name);
        if (!tool) return error(-32602, 'Unknown tool');
        output = (await lease.invoke(tool.id, args, {
          taskId: newId('mcp'), nodeId: 'mcp', toolCallId: newId('call'), signal: c.req.raw.signal,
          workspaceDir: ctx.getDefaultWorkspacesRoot(), runtimeId: ctx.config.runtimeId,
          authorize: async contract => contract.id === tool.id && contract.digest === tool.digest,
        })).output;
      }
      return ok({ content: [{ type: 'text', text: JSON.stringify(output) }] });
    } catch (error) {
      return ok({ isError: true, content: [{ type: 'text', text: 'O-Agent tool invocation failed ' + redact(String(error)) }] });
    } finally {
      await lease.release();
    }
  });
  root.route('/', app);
}
