import type { Hono } from 'hono';
import type {
  TerminalSandboxMode,
  WebFetchMode,
  WebSearchProviderKind,
} from '@harness/kernel';
import type { RuntimeStrategyRegistryPort } from '@harness/runtime';
import type { PortablePluginBundlePackage } from '../plugin-bundle.js';
import type { ServerRouteContext } from './context.js';

export function registerPluginRoutes(app: Hono, ctx: ServerRouteContext): void {
  const runtimeStrategies = () => ctx.kernel.services.require<RuntimeStrategyRegistryPort>('runtime.registry');
  const snapshot = (registry: RuntimeStrategyRegistryPort) => ({
    defaultStrategyId: registry.getDefaultId(),
    strategies: registry.list(),
  });

  app.get('/api/v2/runtime-strategies', (c) => c.json(snapshot(runtimeStrategies())));

  app.put('/api/v2/runtime-strategies/default', async (c) => {
    const body = await c.req.json<{ strategyId?: unknown }>().catch(() => null);
    const id = body?.strategyId;
    if (typeof id !== 'string' || !id.trim()) return c.json({ error: '请提供运行时策略 ID' }, 400);
    const registry = runtimeStrategies();
    if (!registry.get(id)) return c.json({ error: `运行时策略未注册: ${id}` }, 404);
    try {
      registry.setDefaultId(id);
      const state = snapshot(registry);
      if (state.defaultStrategyId !== id || registry.resolve().descriptor.id !== id) {
        throw new Error('默认运行时策略未生效');
      }
      return c.json({ ok: true, ...state });
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : String(error) }, 500);
    }
  });

  // Standard Portable Plugin Bundles (Copy-and-Paste Directory / JSON Import & Export)
  app.get('/api/v2/plugin-bundles', (c) => {
    return c.json({
      pluginsDir: ctx.pluginBundleManager.pluginsRootDir,
      bundles: ctx.pluginBundleManager.listBundles(),
    });
  });

  app.post('/api/v2/plugin-bundles/import', async (c) => {
    try {
      const body = (await c.req.json()) as { bundle?: PortablePluginBundlePackage } | PortablePluginBundlePackage;
      const pkg = 'bundle' in body && body.bundle ? body.bundle : (body as PortablePluginBundlePackage);
      const loaded = await ctx.pluginBundleManager.importBundle(pkg);
      return c.json({ ok: true, bundle: loaded, epoch: ctx.kernel.currentEpoch });
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
    }
  });

  app.get('/api/v2/plugin-bundles/:id/export', async (c) => {
    try {
      const id = decodeURIComponent(c.req.param('id'));
      const pkg = await ctx.pluginBundleManager.exportBundle(id);
      return c.json({ ok: true, bundle: pkg });
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 404);
    }
  });

  app.post('/api/v2/plugin-bundles/:id/toggle', async (c) => {
    try {
      const id = decodeURIComponent(c.req.param('id'));
      const body = (await c.req.json()) as { enabled: boolean };
      const bundle = await ctx.pluginBundleManager.toggleBundle(id, Boolean(body.enabled));
      return c.json({ ok: true, bundle, epoch: ctx.kernel.currentEpoch });
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
    }
  });

  app.delete('/api/v2/plugin-bundles/:id', async (c) => {
    const id = decodeURIComponent(c.req.param('id'));
    await ctx.pluginBundleManager.deleteBundle(id);
    return c.json({ ok: true, epoch: ctx.kernel.currentEpoch });
  });

  // Scheduled Automations (Cron)
  app.get('/api/v2/automations', (c) => {
    return c.json({ jobs: ctx.store.listScheduledJobs() });
  });

  app.post('/api/v2/automations', async (c) => {
    try {
      const body = (await c.req.json()) as {
        name: string;
        cronExpression: string;
        prompt: string;
        workspaceDir?: string;
        providerId?: string;
        model?: string;
        enabled?: boolean;
      };
      const job = ctx.scheduler.createJob(body);
      return c.json({ ok: true, job });
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
    }
  });

  app.patch('/api/v2/automations/:id', async (c) => {
    try {
      const body = (await c.req.json()) as {
        name?: string;
        cronExpression?: string;
        prompt?: string;
        enabled?: boolean;
        workspaceDir?: string;
      };
      const job = ctx.scheduler.updateJob(c.req.param('id'), body);
      return c.json({ ok: true, job });
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
    }
  });

  app.post('/api/v2/automations/:id/run-now', async (c) => {
    try {
      const job = await ctx.scheduler.runJob(c.req.param('id'));
      return c.json({ ok: true, job });
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
    }
  });

  app.delete('/api/v2/automations/:id', (c) => {
    ctx.store.deleteScheduledJob(c.req.param('id'));
    return c.json({ ok: true });
  });

  // Substrate Plugin Center
  app.get('/api/v2/plugins', (c) => {
    return c.json({
      epoch: ctx.kernel.currentEpoch,
      plugins: ctx.pluginCenter.listPlugins(),
    });
  });

  app.post('/api/v2/plugins/:id/toggle', async (c) => {
    try {
      const id = decodeURIComponent(c.req.param('id'));
      const body = (await c.req.json()) as { enabled: boolean };
      const plugin = await ctx.pluginCenter.togglePlugin(id, Boolean(body.enabled));
      return c.json({ ok: true, plugin, epoch: ctx.kernel.currentEpoch });
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
    }
  });

  app.get('/api/v2/plugins/web-search/settings', (c) => {
    return c.json({ settings: ctx.pluginCenter.getWebSearchPublicSettings() });
  });

  app.put('/api/v2/plugins/web-search/settings', async (c) => {
    try {
      const body = (await c.req.json()) as {
        provider?: WebSearchProviderKind;
        apiKey?: string;
        baseUrl?: string;
      };
      const settings = ctx.pluginCenter.updateWebSearchSettings(body);
      return c.json({ ok: true, settings });
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
    }
  });

  app.delete('/api/v2/plugins/web-search/settings', async (c) => {
    try {
      const settings = await ctx.pluginCenter.deleteWebSearchKey();
      return c.json({ ok: true, settings });
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
    }
  });

  app.post('/api/v2/plugins/web-search/test', async (c) => {
    try {
      const body = (await c.req.json().catch(() => ({}))) as {
        provider?: WebSearchProviderKind;
        apiKey?: string;
        baseUrl?: string;
      };
      const res = await ctx.pluginCenter.testWebSearch(body);
      return c.json(res);
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
    }
  });

  app.put('/api/v2/plugins/web-fetch/settings', async (c) => {
    try {
      const body = (await c.req.json()) as {
        mode?: WebFetchMode;
        deepseekBaseUrl?: string;
      };
      const settings = ctx.pluginCenter.updateWebFetchSettings(body);
      return c.json({ ok: true, settings });
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
    }
  });

  app.put('/api/v2/plugins/terminal/settings', async (c) => {
    try {
      const body = (await c.req.json()) as {
        sandboxMode?: TerminalSandboxMode;
        networkIsolated?: boolean;
        failClosed?: boolean;
      };
      const settings = ctx.pluginCenter.updateTerminalSettings(body);
      return c.json({ ok: true, settings });
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
    }
  });
}
