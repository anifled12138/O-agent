import path from 'node:path';
import type { Hono } from 'hono';
import { serveStatic } from '@hono/node-server/serve-static';
import { keyOptional } from '@harness/provider';
import {
  exportDeclarativeProfile,
  importDeclarativeProfile,
  type DeclarativeOAgentProfile,
} from '../profile.js';
import { registerAppearanceRoutes } from '../appearance.js';
import type { ServerRouteContext } from './context.js';

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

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
    // Keep the audit API's default page size and EventsStore.listEvents ceiling.
    const rawLimit = c.req.query('limit') ?? '100';
    const limit = Number(rawLimit);
    if (!/^[1-9]\d*$/.test(rawLimit) || limit > 1000) {
      return c.json({ error: 'limit must be an integer between 1 and 1000' }, 400);
    }
    const afterId = c.req.query('afterId');
    if (afterId !== undefined) {
      if (afterId === '') return c.json({ error: 'Unknown event cursor' }, 400);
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

  // Desktop & Browser notification preferences (single source of truth)
  const notificationSettingKey = 'desktop_notifications';
  const defaultNotificationSettings = {
    notifyOnTaskComplete: true,
    notifyOnAskUser: true,
    notifySound: true,
  };
  const readNotificationSettings = () => {
    const raw = ctx.store.getSetting<Partial<typeof defaultNotificationSettings> | null>(notificationSettingKey, null);
    return {
      notifyOnTaskComplete: typeof raw?.notifyOnTaskComplete === 'boolean' ? raw.notifyOnTaskComplete : true,
      notifyOnAskUser: typeof raw?.notifyOnAskUser === 'boolean' ? raw.notifyOnAskUser : true,
      notifySound: typeof raw?.notifySound === 'boolean' ? raw.notifySound : true,
    };
  };

  app.get('/api/v2/settings/notifications', (c) => c.json(readNotificationSettings()));

  app.put('/api/v2/settings/notifications', async (c) => {
    const body = await c.req.json().catch(() => null);
    if (!isObject(body)) {
      return c.json({ error: '无效的通知设置参数' }, 400);
    }
    const current = readNotificationSettings();
    const next = { ...current };
    for (const key of ['notifyOnTaskComplete', 'notifyOnAskUser', 'notifySound'] as const) {
      if (body[key] !== undefined) {
        if (typeof body[key] !== 'boolean') {
          return c.json({ error: `${key} 必须是布尔值` }, 400);
        }
        next[key] = body[key];
      }
    }
    const saved = ctx.store.withSessionWrite(() => {
      ctx.store.setSetting(notificationSettingKey, next);
      const verified = readNotificationSettings();
      if (
        verified.notifyOnTaskComplete !== next.notifyOnTaskComplete ||
        verified.notifyOnAskUser !== next.notifyOnAskUser ||
        verified.notifySound !== next.notifySound
      ) {
        throw new Error('通知设置回读不一致');
      }
      return verified;
    });
    return c.json(saved);
  });

  // Composer default model & concrete reasoning effort preferences (persisted across new sessions & restarts)
  const composerDefaultsKey = 'composer_defaults';
  interface ComposerDefaultsSetting {
    providerId: string;
    model: string;
    effort: string;
    effortByModel: Record<string, string>;
  }
  const normalizeEffortValue = (val: unknown): string => {
    if (typeof val !== 'string') return '';
    const clean = val.trim();
    return clean === 'auto' ? '' : clean;
  };
  const readComposerDefaults = (): ComposerDefaultsSetting => {
    const raw = ctx.store.getSetting<Partial<ComposerDefaultsSetting> | null>(composerDefaultsKey, null);
    const effortByModel: Record<string, string> = {};
    if (raw?.effortByModel && typeof raw.effortByModel === 'object' && !Array.isArray(raw.effortByModel)) {
      for (const [k, v] of Object.entries(raw.effortByModel)) {
        const clean = normalizeEffortValue(v);
        if (k.trim() && clean) effortByModel[k] = clean;
      }
    }
    return {
      providerId: typeof raw?.providerId === 'string' ? raw.providerId.trim() : '',
      model: typeof raw?.model === 'string' ? raw.model.trim() : '',
      effort: normalizeEffortValue(raw?.effort),
      effortByModel,
    };
  };

  app.get('/api/v2/settings/composer-defaults', (c) => c.json(readComposerDefaults()));

  app.put('/api/v2/settings/composer-defaults', async (c) => {
    const body = await c.req.json().catch(() => null);
    if (!isObject(body)) {
      return c.json({ error: '无效的默认模型偏好参数' }, 400);
    }
    const input = body;
    const current = readComposerDefaults();
    const next: ComposerDefaultsSetting = {
      providerId: current.providerId,
      model: current.model,
      effort: current.effort,
      effortByModel: { ...current.effortByModel },
    };
    if (input.providerId !== undefined) {
      if (typeof input.providerId !== 'string') return c.json({ error: 'providerId 必须是字符串' }, 400);
      next.providerId = input.providerId.trim();
    }
    if (input.model !== undefined) {
      if (typeof input.model !== 'string') return c.json({ error: 'model 必须是字符串' }, 400);
      next.model = input.model.trim();
    }
    if (input.effort !== undefined) {
      if (typeof input.effort !== 'string') return c.json({ error: 'effort 必须是字符串' }, 400);
      next.effort = normalizeEffortValue(input.effort);
    }
    if (input.effortByModel !== undefined) {
      if (!input.effortByModel || typeof input.effortByModel !== 'object' || Array.isArray(input.effortByModel)) {
        return c.json({ error: 'effortByModel 必须是对象' }, 400);
      }
      const nextMap: Record<string, string> = {};
      for (const [k, v] of Object.entries(input.effortByModel as Record<string, unknown>)) {
        if (typeof v !== 'string') return c.json({ error: 'effortByModel 的值必须是字符串' }, 400);
        const clean = normalizeEffortValue(v);
        if (k.trim() && clean) nextMap[k] = clean;
      }
      next.effortByModel = nextMap;
    }

    const saved = ctx.store.withSessionWrite(() => {
      ctx.store.setSetting(composerDefaultsKey, next);
      const verified = readComposerDefaults();
      if (JSON.stringify(verified) !== JSON.stringify(next)) {
        throw new Error('默认模型偏好回读不一致');
      }
      return verified;
    });
    return c.json(saved);
  });

  // Native upgrade-proof appearance, wallpaper streaming & user themes/*.css routes
  registerAppearanceRoutes(app, ctx);

  // Declarative Profile Export / Import (zero secrets)
  app.get('/api/v2/profile/export', (c) => {
    const profile = exportDeclarativeProfile({
      runtimeName: ctx.config.runtimeName,
      store: ctx.store,
      pluginCenter: ctx.pluginCenter,
      mcpManager: ctx.mcpManager,
      toolManager: ctx.toolManager,
    });
    return c.json({ ok: true, profile });
  });

  app.post('/api/v2/profile/import', async (c) => {
    const body = await c.req.json<unknown>().catch(() => null);
    // HTTP exports wrap the profile, while CLI exports contain the profile itself.
    const profile = isObject(body) && 'profile' in body ? body.profile : body;
    if (!isObject(profile) || !('profileVersion' in profile)) {
      return c.json({ error: '无效的 Profile JSON 格式' }, 400);
    }
    // Reject malformed collections before the importer can apply any earlier sections.
    for (const key of ['mcpServers', 'customTools', 'notes', 'automations'] as const) {
      const entries = profile[key];
      if (entries !== undefined && (!Array.isArray(entries) || !entries.every(isObject))) {
        return c.json({ error: '无效的 Profile JSON 格式' }, 400);
      }
    }
    try {
      const res = await importDeclarativeProfile({
        profile: profile as unknown as DeclarativeOAgentProfile,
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
    app.get('/ext-client/*', c => c.text('Not found', 404));
    app.get('/appearance-media/*', c => c.text('Not found', 404));
    app.use('/*', serveStatic({ root: ctx.config.webDistDir }));
    app.get('*', async (c, next) => {
      const pathname = c.req.path;
      if (pathname.startsWith('/assets/') || path.posix.extname(pathname)) return c.text('Not found', 404);
      return (await index(c, next)) ?? c.notFound();
    });
  }
}
