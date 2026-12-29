import { Hono } from 'hono';
import type { ServerRouteContext } from './context.js';

/** Mounted under the host's authenticated v2 API. Preview never materializes bundle files. */
export function registerPluginLifecycleRoutes(app: Hono, ctx: ServerRouteContext): void {
  const routes = new Hono();
  const manager = ctx.pluginBundleManager;
  routes.onError((err, c) => c.json({
    error: err instanceof SyntaxError ? '无效的 JSON 请求或插件清单' : err.message,
  }, err.message.includes('不存在') ? 404 : 400));

  routes.get('/lifecycle', c => c.json({ items: manager.listLifecycle() }));
  routes.post('/migrate-legacy-tools', async c => {
    const counts = await manager.migrateLegacyCustomTools(ctx.store);
    return c.json({ ok: true, ...counts, bundles: manager.listBundles() });
  });
  routes.get('/:id/source', async c => {
    // Only expose the selected, digest-verified portable archive, never settings or arbitrary disk paths.
    const { manifest, files } = await manager.exportBundle(c.req.param('id'));
    c.header('Cache-Control', 'no-store');
    return c.json({ manifest, files });
  });
  routes.get('/:id/lifecycle', c => c.json({ summary: manager.lifecycle(c.req.param('id')) }));
  routes.post('/preview-upgrade', async c => {
    const { bundle } = await c.req.json();
    return c.json({ preview: manager.previewUpgrade(bundle) });
  });
  routes.post('/install-version', async c => {
    const { bundle, approveEscalation } = await c.req.json();
    if (approveEscalation !== undefined && typeof approveEscalation !== 'boolean')
      return c.json({ error: 'approveEscalation 必须是布尔值' }, 400);
    const result = await manager.installVersion(bundle, approveEscalation);
    if (result.status === 'incompatible')
      return c.json({ ...result, error: result.preview.incompatibleReason }, 409);
    return c.json(result, result.status === 'pending_approval' ? 202 : 200);
  });
  routes.post('/:id/approve-upgrade', async c => {
    const { version } = await c.req.json();
    const result = await manager.approveUpgrade(c.req.param('id'), version);
    return c.json({ ok: true, ...result });
  });
  routes.post('/:id/reject-upgrade', async c => {
    const { version } = await c.req.json();
    const summary = await manager.rejectUpgrade(c.req.param('id'), version);
    return c.json({ ok: true, summary });
  });
  routes.post('/:id/rollback', async c => {
    const { version } = await c.req.json();
    const result = await manager.rollback(c.req.param('id'), version);
    return c.json({ ok: true, ...result });
  });
  routes.get('/:id/settings', c => c.json({ settings: manager.getSettings(c.req.param('id')) }));
  routes.put('/:id/settings', async c => {
    const { values, secrets } = await c.req.json();
    const settings = await manager.putSettings(c.req.param('id'), values, secrets);
    return c.json({ ok: true, settings });
  });
  routes.delete('/:id/data', async c => {
    await manager.purgeData(c.req.param('id'));
    return c.json({ ok: true });
  });
  app.route('/api/v2/plugin-bundles', routes);
}
