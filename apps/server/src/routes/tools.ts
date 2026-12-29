import type { Hono } from 'hono';
import type { PermissionManifest } from '@harness/protocol';
import type { ToolAssertion } from '../tool-manager.js';
import type { ServerRouteContext } from './context.js';

export function registerToolRoutes(app: Hono, ctx: ServerRouteContext): void {
  app.get('/api/v2/tools', (c) => {
    return c.json({
      epoch: ctx.kernel.currentEpoch,
      tools: ctx.toolManager.listAllTools(),
      hotSwaps: ctx.kernel.getHotSwapHistory(),
    });
  });

  app.post('/api/v2/tools/create', async (c) => {
    try {
      const body = (await c.req.json()) as {
        name: string;
        description: string;
        sourceCode: string;
        sampleInput?: Record<string, unknown>;
        tier?: 'L1_FRAGMENT' | 'L3_RELEASE';
        permissions?: Partial<PermissionManifest>;
        asBundle?: boolean;
        version?: string;
      };
      if (body.asBundle !== undefined && typeof body.asBundle !== 'boolean')
        return c.json({ error: 'asBundle 必须是布尔值' }, 400);
      if (body.asBundle) {
        const result = await ctx.pluginBundleManager.publishDraft('create', {
          name: body.name, description: body.description, sourceCode: body.sourceCode,
          tier: body.tier, permissions: body.permissions, sampleInput: body.sampleInput, version: body.version,
        }, c.req.raw.signal);
        if (result.status !== 'active')
          return c.json({ ok: false, ...result }, result.status === 'pending_approval' ? 202 : 409);
        return c.json({ ok: true, ...result });
      }
      const res = await ctx.toolManager.createTool({
        name: body.name,
        description: body.description,
        sourceCode: body.sourceCode,
        sampleInput: body.sampleInput ?? {},
        tier: body.tier,
        permissions: body.permissions,
      });
      return c.json({
        ok: true,
        tool: res.tool,
        sampleOutput: res.sampleOutput,
        durationMs: res.durationMs,
      });
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
    }
  });

  app.patch('/api/v2/tools/:id', async (c) => {
    try {
      const id = c.req.param('id');
      const body = (await c.req.json()) as {
        description?: string;
        sourceCode?: string;
        sampleInput?: Record<string, unknown>;
        permissions?: Partial<PermissionManifest>;
        note?: string;
      };
      const res = await ctx.toolManager.updateTool(id, body);
      return c.json({
        ok: true,
        tool: res.tool,
        sampleOutput: res.sampleOutput,
        durationMs: res.durationMs,
      });
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
    }
  });

  app.post('/api/v2/tools/:id/test', async (c) => {
    try {
      const id = c.req.param('id');
      const body = (await c.req.json().catch(() => ({}))) as {
        input?: Record<string, unknown>;
        sourceCode?: string;
        permissions?: Partial<PermissionManifest>;
        sessionId?: string;
      };
      const session = body.sessionId ? ctx.store.getSession(body.sessionId) : undefined;
      const res = await ctx.toolManager.testTool(id, {
        input: body.input,
        sourceCode: body.sourceCode,
        permissions: body.permissions,
        workspaceDir: session?.workspaceDir,
      });
      return c.json(res);
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
    }
  });

  app.post('/api/v2/tools/:id/promote', async (c) => {
    try {
      const id = c.req.param('id');
      const body = (await c.req.json().catch(() => ({}))) as {
        permissions?: Partial<PermissionManifest>;
        assertions?: ToolAssertion[];
      };
      const res = await ctx.toolManager.promoteTool(id, {
        permissions: body.permissions,
        assertions: body.assertions,
      });
      return c.json({ ok: true, tool: res.tool, replayPassed: res.replayPassed });
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
    }
  });

  app.post('/api/v2/tools/:id/assertions', async (c) => {
    try {
      const id = c.req.param('id');
      const body = (await c.req.json()) as { assertions: ToolAssertion[] };
      ctx.toolManager.setAssertions(id, body.assertions);
      return c.json({ ok: true });
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
    }
  });

  app.post('/api/v2/tools/:id/secrets', async (c) => {
    try {
      const id = c.req.param('id');
      const body = (await c.req.json()) as { name: string; value: string };
      ctx.toolManager.setSecret(id, body.name, body.value);
      return c.json({ ok: true });
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
    }
  });

  app.post('/api/v2/tools/:id/toggle', async (c) => {
    try {
      const id = c.req.param('id');
      const body = (await c.req.json()) as { enabled: boolean };
      const tool = await ctx.toolManager.setEnabled(id, Boolean(body.enabled));
      return c.json({ ok: true, tool });
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
    }
  });

  app.post('/api/v2/tools/:id/rollback', async (c) => {
    try {
      const id = c.req.param('id');
      const body = (await c.req.json()) as { version: string };
      if (!body.version) return c.json({ error: '请指定要回滚的目标版本号' }, 400);
      const tool = await ctx.toolManager.rollbackTool(id, body.version);
      return c.json({ ok: true, tool });
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
    }
  });

  app.delete('/api/v2/tools/:id', async (c) => {
    await ctx.toolManager.deleteTool(c.req.param('id'));
    return c.json({ ok: true });
  });
}
