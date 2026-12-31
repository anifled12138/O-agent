import { html } from 'hono/html';
import { Hono, type Context } from 'hono';
import { workspaceCAS } from '@harness/dag';
import type { ServerRouteContext } from './context.js';
import { OpsError } from '../store-ops.js';
import { verifyActivePromises } from '../goal-promises.js';
import { HeartbeatEngine } from '../heartbeat.js';
import type { DeliveryQueue } from '../plugins/extensions/track10-ops.js';
import { required, saveChannel } from '../ops/notifier.js';
import { TriggerService } from '../ops/webhooks.js';
import { metrics, recycle } from '../ops/metrics.js';
import { collectV5Diagnostics } from '../ops/v5-diagnostics.js';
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

function prometheus(ctx: ServerRouteContext) {
  const counts = ctx.store.ops.operationalCounts();
  const memory = process.memoryUsage();
  const lines: string[] = [];
  function metric(name: string, help: string, value: number) {
    const key = 'oagent_' + name;
    const type = name.endsWith('_total') ? 'counter' : 'gauge';
    lines.push(`# HELP ${key} ${help}`, `# TYPE ${key} ${type}`, `${key} ${value}`);
  }
  metric('uptime_seconds', 'Server process uptime in seconds.', process.uptime());
  metric('memory_rss_bytes', 'Resident memory in bytes.', memory.rss);
  metric('memory_heap_used_bytes', 'Used JavaScript heap in bytes.', memory.heapUsed);
  metric('active_sessions', 'Sessions running, waiting or verifying.', counts.active);
  metric('active_runs', 'Runs owned by this runtime.', ctx.runManager.getActiveSessionIds().length);
  metric('recovery_interrupted_sessions', 'Sessions interrupted before completion.', counts.interrupted);
  metric('recovery_needs_reconciliation_sessions', 'Sessions requiring reconciliation.', counts.reconciliation);
  metric('recovery_active_leases', 'Persisted run leases.', counts.leases);
  metric('scheduled_job_misfires_total', 'Missed cron slots observed across all policies.', counts.misfires);
  metric('notification_success_total', 'Acknowledged deliveries including successful replays.', counts.sent);
  metric('notification_dlq_total', 'Deliveries entering dead letter state.', counts.dead);
  metric('notification_retrying', 'Unconfirmed deliveries in the retry queue.', counts.retrying);
  metric('notification_dead_letters', 'Deliveries awaiting manual replay.', counts.deadLetters);
  metric('capability_epoch', 'Current capability epoch.', ctx.kernel.currentEpoch);
  return lines.join('\n') + '\n';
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
  const notifier = () => service<DeliveryQueue>('ops.notifier');
  const heartbeat = new HeartbeatEngine({
    store: ctx.store, dataDir: ctx.config.dataDir,
    resolveModelClient: () => ctx.resolveModelClient(),
    notify: (summary, outcome) => notifier().notify({
      event: outcome === 'alert' ? 'cron_failed' : 'run_completed', summary: '心跳检查 | ' + summary,
    }),
  });
  ctx.kernel.provideService(ctx.kernel.rootScope, 'ops.selfManagement', { heartbeat, toolManager: ctx.toolManager });
  ctx.kernel.provideService(ctx.kernel.rootScope, 'ops.extensionActive', async (id: string) => {
    const response = await app.request('/api/v2/client-extensions', {
      headers: ctx.config.authToken ? { Authorization: 'Bearer ' + ctx.config.authToken } : {},
    });
    if (!response.ok) throw new Error('Extension registry unavailable');
    const { extensions } = await response.json() as {
      extensions: { id: string; enabled: boolean; trusted: boolean; error?: string }[];
    };
    return extensions.some(e => e.id === id && e.enabled && e.trusted && !e.error);
  });
  ctx.scheduler.setHeartbeatCallback(async now => {
    await Promise.all([heartbeat.tick(now), verifyActivePromises(ctx, { onlyOnVersionChange: true })]);
  });
  ctx.kernel.rootScope.beforeDispose(() => heartbeat.close());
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
  routes.get(base + '/cas-stats', async c => c.json({ stats: await workspaceCAS().stats() }));
  routes.post(base + '/cas/prune-temps', async c => {
    const { minAgeMs } = await body(c);
    if (minAgeMs !== undefined && (typeof minAgeMs !== 'number' || !Number.isFinite(minAgeMs) || minAgeMs < 0))
      throw new OpsError(400, 'minAgeMs must be a finite non-negative number');
    const cas = workspaceCAS();
    const pruned = await cas.pruneOrphanTemps(minAgeMs);
    const stats = await cas.stats();
    return c.json({ ok: true, ...pruned, stats });
  });
  routes.get(base + '/promises', c => c.json({ promises: ops.listPromises(c.req.query('sessionId')) }));
  routes.post(base + '/promises/:id/cancel', c => c.json({ promise: ops.cancelPromise(c.req.param('id')!) }));
  const pulse = base + '/heartbeat';
  routes.get(pulse, c => c.json(heartbeat.status()));
  async function heartbeatInput(c: Context) {
    const input = await c.req.json().catch(() => { throw new OpsError(400, '无效 JSON'); });
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw new OpsError(400, '需要 JSON 对象');
    return input as Record<string, unknown>;
  }
  routes.put(pulse, async c => c.json({ config: heartbeat.saveConfig(await heartbeatInput(c)) }));
  routes.get(pulse + '/checklist', c => c.json({ content: heartbeat.readChecklist(), checklistPath: heartbeat.checklistPath }));
  routes.put(pulse + '/checklist', async c => {
    const input = await heartbeatInput(c);
    return c.json({ content: heartbeat.saveChecklist(input.content), checklistPath: heartbeat.checklistPath });
  });
  routes.post(pulse + '/run', async c => c.json({ run: await heartbeat.runNow({ manual: true }) }));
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
    // Notifier currently pre-escapes text. Normalize its entities once before Hono escapes the template.
    const tool = notifier().callback(token, decision, ctx.config.authToken)
      ?.replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&quot;', '"').replaceAll('&amp;', '&');
    if (!decision) return c.html(html`<!doctype html><meta charset="utf-8"><title>O-Agent 审批</title>
      <h1>确认本次工具调用</h1><p>${tool}</p><form method="post">
      <button name="decision" value="deny">拒绝</button> <button name="decision" value="allow">仅允许一次</button></form>`);
    return c.json({ ok: true, decision });
  });

  // The automation creation and patch routes pass schedule options through to CronScheduler.
  // Read the persisted policy and missed-slot history without disclosing prompts or run output.
  routes.get(`${base}/schedules`, c => c.json({ jobs: ctx.scheduler.listJobs().map(job => ({
    id: job.id, timezone: job.timezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone,
    misfirePolicy: job.misfirePolicy, misfireCount: job.misfireCount, lastMisfiredAt: job.lastMisfiredAt,
  })) }));
  routes.get(`${base}/dlq`, c => c.json({ deliveries: ops.deliveries() }));
  routes.post(`${base}/dlq/:id/replay`, async c => c.json({ delivery: await notifier().replay(c.req.param('id')) }));
  routes.get(`${base}/metrics/prometheus`, c => {
    c.header('Content-Type', 'text/plain; version=0.0.4; charset=utf-8');
    return c.body(prometheus(ctx));
  });
  // Newest matching page in journal order. Hashes refer to original records, not redacted projections.
  // integrity=true verifies the whole original journal and is intentionally opt-in for large databases.
  routes.get(`${base}/audit/export`, c => {
    const { kind, since, limit = '100', format = 'json', integrity = 'false' } = c.req.query();
    if (!/^\d+$/.test(limit) || Number(limit) < 1 || Number(limit) > 1000 ||
        !['json', 'jsonl'].includes(format) || !['true', 'false'].includes(integrity))
      throw new OpsError(400, 'Expected limit 1-1000, format json or jsonl and integrity true or false');
    let start: string | undefined;
    if (since !== undefined) {
      const date = new Date(/^\d+$/.test(since) ? Number(since) : Date.parse(since));
      if (!Number.isFinite(date.getTime())) throw new OpsError(400, 'Invalid since timestamp');
      start = date.toISOString();
    }
    const beforeId = c.req.query('beforeId');
    // The store returns the newest matching rows in ascending journal order.
    const rows = ops.auditEvents(kind, start, beforeId ? -1 : Number(limit) + 1);
    const end = beforeId ? rows.findIndex(e => e.id === beforeId) : rows.length;
    if (end < 0) throw new OpsError(400, 'Unknown audit cursor');
    const events = rows.slice(Math.max(0, end - Number(limit)), end);
    const nextBeforeId = end > events.length ? events[0]?.id : undefined;
    if (nextBeforeId) c.header('X-Next-Before-Id', nextBeforeId);
    const chain = integrity === 'true' ? ctx.store.verifyEventChain() : undefined;
    const summary = chain && { valid: chain.valid, totalEvents: chain.totalEvents };
    if (format === 'json') return c.json({ events, nextBeforeId, integrity: summary });
    if (summary) c.header('X-Audit-Chain-Valid', String(summary.valid));
    c.header('Content-Type', 'application/x-ndjson; charset=utf-8');
    return c.body(events.map(event => JSON.stringify(event) + '\n').join(''));
  });

  routes.get(`${base}/v5-diagnostics`, c => c.json(collectV5Diagnostics(ops.db)));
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
    const force = input.force === true;
    return c.json(ops.transaction(() => {
      const result = rotate(ops, ctx.vault, force);
      // Keep queued notices readable after removal of the fallback key.
      for (const row of ops.db.prepare('SELECT id,payload_json FROM ops_delivery_dlq').all()) {
        const { encrypted } = JSON.parse(String(row.payload_json));
        const next = ctx.vault.reencrypt(encrypted, force);
        if (!next.changed) { result.skippedCount++; continue; }
        const payload = JSON.stringify({ encrypted: next.ciphertext });
        ops.db.prepare('UPDATE ops_delivery_dlq SET payload_json=? WHERE id=?').run(payload, row.id);
        if (ops.delivery(String(row.id))?.payloadJson !== payload ||
            ctx.vault.decrypt(next.ciphertext) !== ctx.vault.decrypt(encrypted)) throw new Error('Delivery rotation failed');
        result.rotatedCount++;
      }
      return result;
    }));
  });
  app.route('/', routes);
}
