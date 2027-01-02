import type { ClientExtensionListResponse, PluginLifecycle, PluginOrigin } from '@harness/protocol';
import { RegistryError, type PluginLifecycleCoordinator } from '../plugin-registry/index.js';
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
  routes.get('/retention-policy', c => c.json({ policy: manager.getRetentionPolicy() }));
  routes.put('/retention-policy', async c => c.json({ ok: true, policy: await manager.updateRetentionPolicy(await c.req.json()) }));
  routes.post('/:id/retention-dismiss', async c => c.json({ ok: true, policy: await manager.dismissRetentionAlert(c.req.param('id')) }));
  routes.post('/:id/versions/:version/deprecate', async c => c.json({ ok: true,
    summary: await manager.deprecateVersion(c.req.param('id'), c.req.param('version'), await c.req.json()) }));
  routes.post('/:id/versions/:version/restore', async c => c.json({ ok: true,
    summary: await manager.restoreVersion(c.req.param('id'), c.req.param('version')) }));
  routes.delete('/:id/versions/:version', async c => c.json({ ok: true,
    ...await manager.deleteVersion(c.req.param('id'), c.req.param('version')) }));
  routes.post('/prune', async c => {
    const body = await c.req.json();
    if (body && ('now' in body || 'respectAutoPurge' in body)) throw Error('Internal prune options are not HTTP fields');
    const result = await manager.pruneVersions(body);
    return c.json({ ok: true, ...result, items: manager.listLifecycle() });
  });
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

  const registry = ctx.kernel.services.require<PluginLifecycleCoordinator>('plugins.lifecycle');
  // The client service owns trust, renderer reports and serialized updates. Keep calls in process.
  const clients = async (path = '', enabled?: boolean) => {
    const headers = new Headers({ 'Content-Type': 'application/json' });
    if (ctx.config.authToken) headers.set('Authorization', 'Bearer ' + ctx.config.authToken);
    const response = await app.request('/api/v2/client-extensions' + path, { headers,
      method: enabled === undefined ? 'GET' : 'PUT',
      body: enabled === undefined ? undefined : JSON.stringify({ enabled }) });
    if (!response.ok) throw new RegistryError('Client extension request failed: ' + await response.text());
    return response;
  };
  registry.attachClients({
    list: async () => ((await (await clients()).json()) as ClientExtensionListResponse).extensions,
    update: async (id, enabled) => { await clients('/' + encodeURIComponent(id) + '/dev', enabled); },
  });
  // Route registration must finish before the first in-process request starts.
  queueMicrotask(() => registry.refresh().catch(error => console.error('Client catalog initialization failed', error)));
  const api = new Hono();
  api.onError((err, c) => err instanceof RegistryError
    ? c.json({ error: err.message, operationId: err.operationId }, err.status)
    : c.json({ error: err.message }, 400));
  api.use('/plugin-registry/*', async (c, next) => {
    c.header('Cache-Control', 'no-store');
    if (c.req.method === 'GET') await registry.refresh();
    await next();
  });
  api.get('/plugin-registry', c => c.json({ items: registry.list({
    origin: c.req.query('origin') as PluginOrigin, lifecycle: c.req.query('lifecycle') as PluginLifecycle,
    query: c.req.query('q'),
  }) }));
  api.get('/plugin-registry/:id', c => c.json({ plugin: registry.require(c.req.param('id')) }));
  api.get('/plugin-registry/:id/history', c => c.json({ revisions: registry.history(c.req.param('id')) }));
  api.get('/plugin-registry/:id/diff', async c => c.json(await registry.diff(c.req.param('id'),
    c.req.query('from') ?? '', c.req.query('to') ?? '')));
  api.post('/plugin-registry/:id/operations', async c =>
    c.json(await registry.executeOperation(c.req.param('id'), await c.req.json())));
  api.get('/plugin-operations/:operationId', c => {
    const operation = registry.operation(c.req.param('operationId'));
    return operation ? c.json({ operation }) : c.json({ error: 'Operation not found' }, 404);
  });
  app.route('/api/v2', api);
}
