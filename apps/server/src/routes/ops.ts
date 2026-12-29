import { Hono, type Context } from 'hono';
import type { ServerRouteContext } from './context.js';
import { OpsError } from '../store-ops.js';
import { Notifier, required, saveChannel } from '../ops/notifier.js';
import { TriggerService } from '../ops/webhooks.js';
import { metrics, recycle } from '../ops/metrics.js';
import { Backups, rotate } from '../ops/migration.js';

async function read(c: Context, max = 256 * 1024) {
  const reader = c.req.raw.body?.getReader();
  if (!reader) return Buffer.alloc(0);
  const chunks: Uint8Array[] = [];
  let length = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    length += value.length;
    if (length > max) {
      await reader.cancel();
      throw new OpsError(413, '请求体过大');
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks);
}

async function body(c: Context): Promise<Record<string, unknown>> {
  const raw = await read(c, 65536);
  if (!raw.length) return {};
  try {
    const value = JSON.parse(raw.toString());
    if (value && typeof value === 'object' && !Array.isArray(value)) return value;
  } catch { throw new OpsError(400, '无效 JSON'); }
  throw new OpsError(400, '需要 JSON 对象');
}

export function registerOpsRoutes(app: Hono, ctx: ServerRouteContext): void {
  const ops = ctx.store.ops;
  const backups = new Backups(ops, ctx.config.dataDir);
  const routes = new Hono();
  ctx.kernel.provideService(ctx.kernel.rootScope, 'ops.createTriggers', () => new TriggerService(ctx));
  function service<T>(name: string) {
    const instance = ctx.kernel.getService<T>(name);
    if (!instance) throw new OpsError(503, '运维插件未启用');
    return instance;
  }
  const notifier = () => service<Notifier>('ops.notifier');
  const triggers = () => service<TriggerService>('ops.triggers');
  routes.onError((error, c) => {
    if (error instanceof OpsError) return c.json({ error: error.message }, error.status);
    ops.log('error', 'ops', '运维操作未完成');
    return c.json({ error: '运维操作未完成' }, 500);
  });
  const base = '/api/v2/ops';
  routes.use(`${base}/*`, async (c,next) => {
    c.header('Cache-Control','no-store');
    const origin = c.req.header('origin');
    if (origin && origin !== new URL(c.req.url).origin && !ctx.extraOrigins.includes(origin) &&
        !(ctx.config.authToken && ctx.isValidAuthToken(c.req.header('authorization')?.replace(/^Bearer\s+/i,''))))
      throw new OpsError(403,'请使用同源管理页面');
    await next();
  });
  routes.get(`${base}/channels`, c => c.json({ channels: ops.list('channels') }));
  routes.post(`${base}/channels`, async c => c.json({ channel: saveChannel(ops, ctx.vault, await body(c)) }));
  routes.patch(`${base}/channels/:id`, async c => {
    const input = await body(c);
    const row = ops.get('channels', c.req.param('id'));
    if (!row) throw new OpsError(404, '渠道不存在');
    return c.json({ channel: saveChannel(ops, ctx.vault, input, row) });
  });
  routes.delete(`${base}/channels/:id`, c => {
    ops.remove('channels', c.req.param('id'));
    return c.json({ ok: true });
  });
  routes.post(`${base}/channels/:id/test`, async c => {
    const log = await notifier().test(c.req.param('id'));
    return c.json({ ok: log.status === 'sent', error: log.error, log }, log.status === 'sent' ? 200 : 502);
  });
  routes.get(`${base}/notifications/logs`, c => c.json({ logs: ops.notifications() }));

  routes.get(`${base}/triggers`, c => c.json({ triggers: ops.list('triggers') }));
  routes.post(`${base}/triggers`, async c => {
    const input = await body(c);
    const { trigger, generatedSecret } = triggers().saveWithSecret(input);
    return c.json(generatedSecret ? { trigger, generatedSecret } : { trigger });
  });
  routes.patch(`${base}/triggers/:id`, async c => {
    const input = await body(c);
    return c.json({ trigger: triggers().save(input, c.req.param('id')) });
  });
  routes.delete(`${base}/triggers/:id`, c => {
    triggers().remove(c.req.param('id'));
    return c.json({ ok: true });
  });
  routes.post('/hooks/:triggerId', async c => {
    const raw = await read(c);
    const result = triggers().receive(c.req.param('triggerId'), raw, c.req.raw.headers);
    if (result.status === 'challenge') return c.json({ challenge: result.challenge }, 200);
    return c.json({ status: result.status }, 202);
  });

  routes.on(['GET','POST'], '/ops/callback/:token', async c => {
    c.header('Cache-Control','no-store');
    c.header('Referrer-Policy','no-referrer');
    c.header('Content-Security-Policy',"default-src 'none'; form-action 'self'; frame-ancestors 'none'");
    const token = c.req.param('token');
    // Link previews and crawlers must never decide an approval.
    let decision: string | undefined;
    if (c.req.method === 'POST') {
      if (c.req.header('content-type')?.includes('application/x-www-form-urlencoded')) {
        decision = new URLSearchParams((await read(c,1024)).toString()).get('decision') ?? undefined;
      } else {
        const input = await body(c);
        decision = required(input.decision ?? c.req.query('decision'), 16);
      }
      if (!decision) throw new OpsError(400,'缺少审批决定');
    }
    const tool = notifier().callback(token, decision, ctx.config.authToken);
    if (!decision) return c.html(`<!doctype html><meta charset="utf-8"><title>O-Agent 审批</title>
      <h1>确认本次工具调用</h1><p>${tool}</p><form method="post">
      <button name="decision" value="deny">拒绝</button> <button name="decision" value="allow">仅允许一次</button></form>`);
    return c.json({ ok: true, decision });
  });

  routes.get(`${base}/metrics`, async c => c.json(await metrics(ctx)));
  routes.get(`${base}/logs`, c => {
    const level = c.req.query('level');
    const mod = c.req.query('module')?.trim().toLowerCase();
    const filtered = ops.logs().filter(entry =>
      (!level || level === 'all' || entry.level === level) &&
      (!mod || entry.module.toLowerCase().includes(mod)));
    return c.json({ logs: filtered });
  });
  routes.post(`${base}/subprocesses/:kind/:id/recycle`, async c => {
    await recycle(ctx, c.req.param('kind'), c.req.param('id'));
    return c.json({ ok: true, message: '已安全回收托管进程' });
  });
  routes.get(`${base}/backups`, c => c.json({ backups: ops.backups() }));
  routes.post(`${base}/backup/export`, async c => c.json({ backup: await backups.export() }));
  routes.post(`${base}/backup/verify`, async c => {
    const backup = await backups.verify(required((await body(c)).backupId, 64));
    return c.json({ ok: backup.verified, verified: backup.verified, verifiedFiles: backup.filesCount, backup });
  });
  routes.post(`${base}/vault/rotate`, async c => {
    const input = await body(c);
    if (Object.keys(input).some(k => k !== 'force') || (input.force !== undefined && typeof input.force !== 'boolean'))
      throw new OpsError(400,'请在服务启动时配置主密钥和回退密钥');
    return c.json(rotate(ops, ctx.vault, input.force === true));
  });
  app.route('/', routes);
}
