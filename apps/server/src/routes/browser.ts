import type { Hono } from 'hono';
import type { BrowserSessions } from '../plugins/browser.js';
import type { ServerRouteContext } from './context.js';

/**
 * Browser control, vision model / OCR bridge settings, and acceptance contract routes (Track 4 territory).
 */
export function registerBrowserRoutes(app: Hono, ctx: ServerRouteContext): void {
  app.post('/api/v2/sessions/:id/browser', async (c) => {
    c.header('Cache-Control', 'no-store');
    const id = c.req.param('id');
    if (!ctx.store.getSession(id)) return c.json({ error: '会话不存在' }, 404);
    const origin = c.req.header('origin');
    if (
      origin &&
      origin !== new URL(c.req.url).origin &&
      !ctx.extraOrigins.includes(origin) &&
      (!ctx.config.authToken ||
        !ctx.isValidAuthToken(c.req.header('authorization')?.replace(/^Bearer\s+/i, '')))
    ) {
      return c.json({ error: '请通过 O-Agent 同源页面访问浏览器' }, 403);
    }
    if (!c.req.header('content-type')?.includes('application/json')) {
      return c.json({ error: '需要 JSON 请求' }, 415);
    }
    const browser = ctx.kernel.getService<BrowserSessions>('browser.sessions');
    if (!browser) return c.json({ enabled: false, cloud: ctx.config.runtimeKind === 'cloud' });
    if (browser.cloud && !ctx.config.authToken) {
      return c.json({ error: '服务器需先配置 HARNESS_AUTH_TOKEN 才能使用浏览器' }, 403);
    }
    try {
      const command = await c.req.json<Record<string, unknown>>();
      if (command.action === 'live') return await browser.live(id, Number(command.tabId), c.req.raw.signal);
      const vision = ctx.pluginCenter.isEnabled('core:vision-model')
        ? ctx.pluginCenter.visionModels?.settings().selected
        : null;
      if (command.action === 'grant' && command.visionId && command.visionId !== vision?.endpoint) {
        return c.json({ error: '视觉模型已变更，请重新授权' }, 409);
      }
      return c.json({
        ...(await browser.run(id, command)),
        vision: vision ? { label: vision.label, id: vision.endpoint } : undefined,
      });
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message.slice(0, 350) : '浏览器操作失败' }, 400);
    }
  });

  app.get('/api/v2/plugins/vision-model/settings', (c) => c.json(ctx.pluginCenter.visionModels!.settings()));

  app.put('/api/v2/plugins/vision-model/settings', async (c) => {
    try {
      const body = await c.req.json<{ providerId: string; model: string } | null>();
      if (ctx.pluginCenter.isEnabled('core:vision-model')) {
        return c.json({ error: '请先停用独立视觉模型，再更改配置' }, 409);
      }
      return c.json(ctx.pluginCenter.visionModels!.save(body));
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : '保存视觉模型失败' }, 400);
    }
  });

  // P0 Task Acceptance Contract Management
  app.get('/api/v2/sessions/:id/contract', (c) => {
    const id = c.req.param('id');
    const session = ctx.store.getSession(id);
    if (!session) return c.json({ error: '会话不存在' }, 404);
    return c.json({ contract: ctx.acceptanceContract.getContract(id) ?? null });
  });

  app.put('/api/v2/sessions/:id/contract', async (c) => {
    const id = c.req.param('id');
    const session = ctx.store.getSession(id);
    if (!session) return c.json({ error: '会话不存在' }, 404);
    const body = (await c.req.json().catch(() => ({}))) as {
      goal?: string;
      allowedPaths?: string[];
      forbiddenPaths?: string[];
      criteria?: string[];
      requiredFiles?: string[];
      verificationCommands?: string[];
      browserCheck?: { url: string; expected: string[] } | null;
    };
    try {
      const contract = ctx.acceptanceContract.upsertContract(id, body);
      return c.json({ ok: true, contract });
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : '验收条件无效' }, 400);
    }
  });

  app.delete('/api/v2/sessions/:id/contract', (c) => {
    const id = c.req.param('id');
    ctx.acceptanceContract.clearContract(id);
    return c.json({ ok: true });
  });
}
