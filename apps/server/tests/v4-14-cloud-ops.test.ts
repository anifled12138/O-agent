import { createHmac } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { HarnessServerApp } from '../src/app.js';
import type { DeliveryQueue } from '../src/plugins/extensions/track10-ops.js';
import { CronScheduler, matchesCron, type ScheduledJob } from '../src/scheduler.js';

const auth = 'admin-sensitive-value';
const secret = 'webhook-signing-key';
const base = '/api/v2/ops';
let dir: string;
let app: HarnessServerApp;
let receiver: Server | undefined;
let queue: DeliveryQueue;

async function start(masterSecret = 'first-master-secret', fallbackMasterSecrets: string[] = []) {
  app = new HarnessServerApp({ runtimeId: 'cloud-ops', runtimeKind: 'cloud', runtimeName: 'test',
    authToken: auth, dataDir: dir, masterSecret, fallbackMasterSecrets });
  await app.init();
  queue = app.kernel.getService<DeliveryQueue>('ops.notifier')!;
  // The production pinned transport blocks private IPs. Only this test instance may use loopback.
  queue.send = fetch;
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'cloud-ops-'));
  await start();
});

afterEach(async () => {
  await app.shutdown();
  if (receiver) {
    receiver.closeAllConnections();
    await new Promise<void>((resolve, reject) => receiver!.close(err => err ? reject(err) : resolve()));
    receiver = undefined;
  }
  await rm(dir, { recursive: true, force: true, maxRetries: 3 });
});

function request(path: string, body?: object, method = body ? 'POST' : 'GET') {
  return app.app.request(base + path, { method, headers: {
    authorization: 'Bearer ' + auth, 'content-type': 'application/json',
  }, body: JSON.stringify(body) });
}

async function webhook() {
  const hits: { body: string; time: number; signature?: string; path?: string }[] = [];
  let status = 500;
  receiver = createServer(async (req, res) => {
    let body = '';
    req.setEncoding('utf8');
    for await (const chunk of req) body += chunk;
    hits.push({ body, time: Date.now(), signature: String(req.headers['x-oagent-signature']), path: req.url });
    res.writeHead(status);
    res.end('never-export-response');
  });
  receiver.listen(0, '127.0.0.1');
  await once(receiver, 'listening');
  const addr = receiver.address();
  if (!addr || typeof addr === 'string') throw new Error('No loopback listener');
  const url = 'http://127.0.0.1:' + addr.port;
  const saved = await request('/channels', { kind: 'webhook', webhookUrl: url + '/secret-path', secret });
  expect(saved.status).toBe(200);
  const { channel } = await saved.json() as { channel: { id: string } };
  return { hits, url, channelId: channel.id, accept() { status = 200; } };
}

it('retries HTTP 500 with exponential delays, persists the DLQ and replays once using the live channel', async () => {
  const hook = await webhook();
  await app.runtimeHooks.emit('onRunEnd', { status: 'failed', runId: 'original-run', sessionId: 'original-session',
    workspaceDir: dir, stepIndex: 1 });
  await vi.waitFor(() => expect(app.store.ops.deliveries()[0]?.status).toBe('dead_letter'), { timeout: 5000 });
  expect(hook.hits).toHaveLength(3);
  const [first, second, third] = hook.hits;
  expect(second.time - first.time).toBeGreaterThanOrEqual(240);
  expect(third.time - second.time).toBeGreaterThanOrEqual(490);
  expect(JSON.parse(first.body)).toEqual({ event: 'run_failed', summary: 'failed | original-session | original-run' });
  expect(hook.hits.every(hit => hit.body === first.body)).toBe(true);
  await app.shutdown();
  await start('second-master-secret', ['first-master-secret']);
  const list = await (await request('/dlq')).text();
  expect(list).not.toMatch(/secret-path|original-session|webhook-signing-key|never-export-response|payload|encrypted/);
  const { deliveries: [dead] } = JSON.parse(list);
  expect(dead).toMatchObject({ status: 'dead_letter', channelId: hook.channelId, eventKind: 'run_failed',
    attempts: 3, maxAttempts: 3, nextRetryAt: null });
  expect((await request('/vault/rotate', {})).status).toBe(200);
  await app.shutdown();
  await start('second-master-secret');
  const replay = '/dlq/' + dead.id + '/replay';
  expect((await app.app.request(base + replay, { method: 'POST' })).status).toBe(401);
  expect(hook.hits).toHaveLength(3);
  hook.accept();
  const changed = await request('/channels/' + hook.channelId,
    { webhookUrl: hook.url + '/new-target', secret: 'new-signing-key' }, 'PATCH');
  expect(changed.status).toBe(200);
  const results = await Promise.all([request(replay, {}), request(replay, {})]);
  expect(results.map(r => r.status).sort()).toEqual([200, 409]);
  expect(hook.hits).toHaveLength(4);
  expect(hook.hits[3]).toMatchObject({ body: first.body, path: '/new-target',
    signature: 'sha256=' + createHmac('sha256', 'new-signing-key').update(first.body).digest('hex') });
  expect(app.store.ops.delivery(dead.id)?.status).toBe('replayed');
  expect(await (await request('/dlq')).json()).toEqual({ deliveries: [] });
  const metrics = await (await request('/metrics/prometheus')).text();
  expect(metrics).toContain('oagent_notification_success_total 1\n');
  expect(metrics).toContain('oagent_notification_dlq_total 1\n');
  expect(metrics).toContain('oagent_notification_dead_letters 0\n');
  await app.shutdown();
  await start('second-master-secret');
  expect(app.store.ops.delivery(dead.id)?.status).toBe('replayed');
});

it('resumes a retry after shutdown during backoff and leaves a failed manual replay dead', async () => {
  const hook = await webhook();
  queue.notify({ event: 'run_completed', summary: 'saved notification' });
  await vi.waitFor(() => expect(app.store.ops.deliveries()[0]?.lastError).toBeTruthy(), { interval: 10 });
  const { deliveries: [pending] } = await (await request('/dlq')).json() as {
    deliveries: { id: string; status: string; attempts: number }[];
  };
  expect(pending).toMatchObject({ status: 'retrying', attempts: 1 });
  await app.shutdown();
  await start();
  await vi.waitFor(() => expect(app.store.ops.delivery(pending.id)?.status).toBe('dead_letter'), { timeout: 5000 });
  expect(hook.hits).toHaveLength(3);
  expect(hook.hits[2].time - hook.hits[1].time).toBeGreaterThanOrEqual(490);
  expect((await request('/dlq/' + pending.id + '/replay', {})).status).toBe(502);
  expect(hook.hits).toHaveLength(4);
  expect(app.store.ops.delivery(pending.id)?.status).toBe('dead_letter');
  expect(app.store.ops.operationalCounts()).toMatchObject({ sent: 0, dead: 1, deadLetters: 1 });
});

it('removes a transient transport failure from the queue after a verified retry', async () => {
  const hook = await webhook();
  hook.accept();
  let attempts = 0;
  queue.send = async (url, init) => {
    if (++attempts === 1) throw new Error('sensitive-transport-detail');
    return fetch(url, init);
  };
  const result = await request('/channels/' + hook.channelId + '/test', {});
  expect(result.status).toBe(200);
  expect(attempts).toBe(2);
  expect(hook.hits).toHaveLength(1);
  expect(app.store.ops.db.prepare('SELECT count(*) AS n FROM ops_delivery_dlq').get()?.n).toBe(0);
  expect(app.store.ops.operationalCounts()).toMatchObject({ sent: 1, dead: 0 });
  expect(JSON.stringify(app.store.ops.logs())).not.toContain('sensitive-transport-detail');
});

it('uses local calendar dates across offsets and DST, and persists bounded catch-up across a ten minute outage', async () => {
  const midnight = new Date('2026-12-31T16:00:00Z');
  expect(matchesCron('0 0 1 1 5', midnight, 'Asia/Shanghai')).toBe(true);
  expect(matchesCron('0 0 1 1 5', midnight, 'UTC')).toBe(false);
  for (const time of ['05:30', '06:30']) {
    expect(matchesCron('30 1 * * *', new Date('2026-11-01T' + time + ':00Z'), 'America/New_York')).toBe(true);
  }
  expect(matchesCron('30 2 * * *', new Date('2026-03-08T07:30:00Z'), 'America/New_York')).toBe(false);

  const calls: ScheduledJob[] = [];
  const execute = async (job: ScheduledJob) => {
    calls.push(job);
    await delay(1);
    return { sessionId: 'test-session', summary: 'verified', runStatus: 'completed' as const };
  };
  const scheduler = new CronScheduler(app.store, execute);
  const spec = { name: 'daily', cronExpression: '1-9 8 * * *', timezone: 'Asia/Shanghai', prompt: 'run' };
  const skip = scheduler.createJob(spec);
  const once = scheduler.createJob({ ...spec, misfirePolicy: 'run_once' });
  const catchUp = scheduler.createJob({ ...spec, misfirePolicy: 'catch_up' });
  expect(() => scheduler.updateJob(once.id, { timezone: 'Invalid/Zone' })).toThrow();
  expect(await scheduler.tick(new Date('2026-12-30T00:00:00Z'))).toEqual([]);
  await app.shutdown();
  await start();
  const restored = new CronScheduler(app.store, execute);
  const now = new Date('2026-12-30T00:10:00Z');
  expect(await restored.tick(now)).toHaveLength(6);
  expect(await restored.tick(now)).toEqual([]);
  expect(restored.getJob(skip.id)).toMatchObject({ misfirePolicy: 'skip', runCount: 0 });
  expect(restored.getJob(once.id)).toMatchObject({ timezone: 'Asia/Shanghai', misfireCount: 9,
    lastMisfiredAt: '2026-12-30T00:09:00.000Z', runCount: 1 });
  expect(restored.getJob(catchUp.id).runCount).toBe(5);
  expect(calls.filter(job => job.id === catchUp.id).map(job => job.scheduledFor))
    .toEqual([5, 6, 7, 8, 9].map(m => '2026-12-30T00:0' + m + ':00.000Z'));
  expect(await (await request('/metrics/prometheus')).text()).toContain('oagent_scheduled_job_misfires_total 27\n');
  expect(await (await request('/schedules')).json()).toMatchObject({ jobs: expect.arrayContaining([
    expect.objectContaining({ id: once.id, misfirePolicy: 'run_once', misfireCount: 9 }),
  ]) });
});

it('does not manufacture downtime while a previous execution is still running', async () => {
  let release!: () => void;
  const busy = new Promise<void>(resolve => { release = resolve; });
  const scheduler = new CronScheduler(app.store, async () => {
    await busy;
    return { sessionId: 's', summary: 'done' };
  });
  const job = scheduler.createJob({ name: 'slow', cronExpression: '* * * * *', prompt: 'run', misfirePolicy: 'catch_up' });
  const first = scheduler.tick(new Date('2026-01-01T00:00Z'));
  for (const m of [1, 2, 3]) {
    expect(await scheduler.tick(new Date('2026-01-01T00:0' + m + 'Z'))).toEqual([]);
  }
  release();
  expect(await first).toEqual([job.id]);
  expect(await scheduler.tick(new Date('2026-01-01T00:04Z'))).toEqual([job.id]);
  expect(scheduler.getJob(job.id)).toMatchObject({ runCount: 2, misfireCount: 0 });
});

it('rolls back a schedule patch if policy persistence fails and counts a matching current minute once', async () => {
  const scheduler = new CronScheduler(app.store, async () => ({ sessionId: 's', summary: 'done' }));
  const job = scheduler.createJob({ name: 'old', cronExpression: '* * * * *', prompt: 'hi' });
  app.store.ops.db.exec(`CREATE TEMP TRIGGER reject_patch BEFORE UPDATE OF policy ON ops_schedules
    BEGIN SELECT RAISE(ABORT, 'policy failed'); END`);
  expect(() => scheduler.updateJob(job.id, { name: 'new', misfirePolicy: 'catch_up' })).toThrow('policy failed');
  expect(scheduler.getJob(job.id)).toMatchObject({ name: 'old', misfirePolicy: 'skip' });
  app.store.ops.db.exec('DROP TRIGGER reject_patch');
  await scheduler.tick(new Date('2026-01-01T00:00Z'));
  await scheduler.tick(new Date('2026-01-01T00:10Z'));
  expect(scheduler.getJob(job.id)).toMatchObject({ runCount: 2, misfireCount: 9 });
});

it('authenticates numeric Prometheus series and exports filtered redacted chain metadata as JSONL and JSON', async () => {
  for (const path of ['/dlq', '/metrics/prometheus', '/audit/export']) {
    expect((await app.app.request(base + path)).status).toBe(401);
  }
  const append = () => app.kernel.events.append({ kind: 'turn.tool.called', taskId: auth, nodeId: secret,
    payload: { nested: [{ api_key: 'opaque-key', authorization: 'Bearer hidden', token: auth }],
      arbitrary: 'unmarked-credential', url: 'https://example.com/private-hook' } });
  append();
  await delay(10);
  const second = append();
  const third = append();
  app.kernel.events.append({ kind: 'task.created', taskId: auth, payload: { password: secret } });
  const metrics = await request('/metrics/prometheus');
  expect(metrics.headers.get('content-type')).toBe('text/plain; version=0.0.4; charset=utf-8');
  const text = await metrics.text();
  expect(text.endsWith('\n')).toBe(true);
  const lines = text.trim().split('\n');
  expect(lines.length % 3).toBe(0);
  for (let i = 0; i < lines.length; i += 3) {
    const [key, value] = lines[i + 2].split(' ');
    expect(key).toMatch(/^oagent_[a-z_]+$/);
    expect(lines[i]).toMatch(new RegExp('^# HELP ' + key + ' .+'));
    expect(lines[i + 1]).toBe('# TYPE ' + key + (key.endsWith('_total') ? ' counter' : ' gauge'));
    expect(Number.isFinite(Number(value))).toBe(true);
  }
  expect(text).toContain('oagent_capability_epoch ' + app.kernel.currentEpoch + '\n');
  expect(text).toContain('oagent_memory_rss_bytes ');
  expect(text).toContain('oagent_recovery_interrupted_sessions ');
  const path = '/audit/export?kind=turn.tool.called&since=' + encodeURIComponent(second.timestamp);
  const jsonl = await request(path + '&format=jsonl&integrity=true');
  expect(jsonl.headers.get('x-audit-chain-valid')).toBe('true');
  const data = await jsonl.text();
  const events = data.trim().split('\n').map(line => JSON.parse(line));
  expect(events.map(event => event.id)).toEqual([second.id, third.id]);
  expect(events[1]).toMatchObject({ parentEventId: second.id, prefixHash: third.prefixHash,
    digest: third.digest, payload: '[redacted]' });
  const json = await (await request(path + '&limit=1&integrity=true')).json();
  expect(json).toMatchObject({ events: [events[1]], integrity: { valid: true } });
  for (const value of [secret, auth, 'opaque-key', 'hidden', 'private-hook', 'unmarked-credential'])
    expect(text + data + JSON.stringify(json)).not.toContain(value);
  app.store.ops.db.prepare('UPDATE events SET digest=? WHERE id=?').run(secret, third.id);
  const damaged = await (await request(path + '&integrity=true')).json();
  expect(damaged).toMatchObject({ integrity: { valid: false } });
  expect(JSON.stringify(damaged)).not.toContain(secret);
  for (const query of ['limit=1001', 'limit=0', 'since=bad', 'format=xml'])
    expect((await request('/audit/export?' + query)).status).toBe(400);
});
