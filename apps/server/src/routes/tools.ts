import type { Context, Hono } from 'hono';
import type { PermissionManifest } from '@harness/protocol';
import type { ToolAssertion } from '../tool-manager.js';
import type { ServerRouteContext } from './context.js';

async function readJsonObject(c: Context, { optional = false } = {}): Promise<Record<string, unknown>> {
  const text = await c.req.text();
  if (optional && text === '') return {};
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    throw new Error('需要 JSON 对象');
  }
  if (body === null || typeof body !== 'object' || Array.isArray(body))
    throw new Error('需要 JSON 对象');
  return body as Record<string, unknown>;
}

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
      const body = (await readJsonObject(c)) as {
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
        bundle: ctx.pluginBundleManager.listBundles().find(b => b.tools.includes(res.tool.name)),
        sampleOutput: res.sampleOutput,
        durationMs: res.durationMs,
      });
    } catch (err) {
      if (err && typeof err === 'object' && 'result' in err && err.result && typeof err.result === 'object')
        return c.json({ ok: false, ...err.result }, 202);
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
    }
  });

  app.patch('/api/v2/tools/:id', async (c) => {
    try {
      const id = c.req.param('id');
      const body = (await readJsonObject(c)) as {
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
        bundle: ctx.pluginBundleManager.listBundles().find(b => b.tools.includes(res.tool.name)),
        sampleOutput: res.sampleOutput,
        durationMs: res.durationMs,
      });
    } catch (err) {
      if (err && typeof err === 'object' && 'result' in err && err.result && typeof err.result === 'object')
        return c.json({ ok: false, ...err.result }, 202);
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
    }
  });

  app.post('/api/v2/tools/:id/test', async (c) => {
    try {
      const id = c.req.param('id');
      const body = (await readJsonObject(c, { optional: true })) as {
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
      if (err && typeof err === 'object' && 'result' in err && err.result && typeof err.result === 'object')
        return c.json({ ok: false, ...err.result }, 202);
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
    }
  });

  app.post('/api/v2/tools/:id/promote', async (c) => {
    try {
      const id = c.req.param('id');
      const body = (await readJsonObject(c, { optional: true })) as {
        permissions?: Partial<PermissionManifest>;
        assertions?: ToolAssertion[];
      };
      const res = await ctx.toolManager.promoteTool(id, {
        permissions: body.permissions,
        assertions: body.assertions,
      });
      return c.json({ ok: true, tool: res.tool, replayPassed: res.replayPassed });
    } catch (err) {
      if (err && typeof err === 'object' && 'result' in err && err.result && typeof err.result === 'object')
        return c.json({ ok: false, ...err.result }, 202);
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
    }
  });

  app.post('/api/v2/tools/:id/assertions', async (c) => {
    try {
      const id = c.req.param('id');
      const body = await readJsonObject(c);
      if (!Array.isArray(body.assertions)) return c.json({ error: 'assertions 必须是数组' }, 400);
      ctx.toolManager.setAssertions(id, body.assertions);
      return c.json({ ok: true });
    } catch (err) {
      if (err && typeof err === 'object' && 'result' in err && err.result && typeof err.result === 'object')
        return c.json({ ok: false, ...err.result }, 202);
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
    }
  });

  app.post('/api/v2/tools/:id/secrets', async (c) => {
    try {
      const id = c.req.param('id');
      const body = await readJsonObject(c);
      if (typeof body.name !== 'string' || !body.name.trim())
        return c.json({ error: 'name 必须是非空字符串' }, 400);
      if (typeof body.value !== 'string') return c.json({ error: 'value 必须是字符串' }, 400);
      await ctx.toolManager.setSecret(id, body.name, body.value);
      return c.json({ ok: true });
    } catch (err) {
      if (err && typeof err === 'object' && 'result' in err && err.result && typeof err.result === 'object')
        return c.json({ ok: false, ...err.result }, 202);
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
    }
  });

  app.post('/api/v2/tools/:id/toggle', async (c) => {
    try {
      const id = c.req.param('id');
      const body = await readJsonObject(c);
      if (typeof body.enabled !== 'boolean') return c.json({ error: 'enabled 必须是布尔值' }, 400);
      const tool = await ctx.toolManager.setEnabled(id, body.enabled);
      return c.json({ ok: true, tool });
    } catch (err) {
      if (err && typeof err === 'object' && 'result' in err && err.result && typeof err.result === 'object')
        return c.json({ ok: false, ...err.result }, 202);
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
    }
  });

  app.post('/api/v2/tools/:id/rollback', async (c) => {
    try {
      const id = c.req.param('id');
      const body = await readJsonObject(c);
      if (typeof body.version !== 'string' || !body.version.trim())
        return c.json({ error: '请指定要回滚的目标版本号' }, 400);
      const tool = await ctx.toolManager.rollbackTool(id, body.version.trim());
      return c.json({ ok: true, tool });
    } catch (err) {
      if (err && typeof err === 'object' && 'result' in err && err.result && typeof err.result === 'object')
        return c.json({ ok: false, ...err.result }, 202);
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
    }
  });

  app.delete('/api/v2/tools/:id', async (c) => {
    const id = c.req.param('id');
    try {
      await ctx.toolManager.deleteTool(id);
    } catch (err) {
      if (err && typeof err === 'object' && 'result' in err && err.result && typeof err.result === 'object')
        return c.json({ ok: false, ...err.result }, 202);
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
    }
    if (ctx.toolManager.listAllTools().some((tool) => tool.id === id))
      return c.json({ error: '删除后工具仍然存在' }, 500);
    return c.json({ ok: true });
  });
}
