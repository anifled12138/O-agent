import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { ModelClient } from '@harness/provider';
import { HarnessServerApp } from '../src/app.js';
import { HeartbeatEngine } from '../src/heartbeat.js';
import { verifyActivePromises } from '../src/goal-promises.js';
import { collectV5Diagnostics } from '../src/ops/v5-diagnostics.js';
import type { DeliveryQueue } from '../src/plugins/extensions/track10-ops.js';
import type { GoalPromise } from '../src/store-ops.js';

let server: HarnessServerApp;
let dir: string;
let sessionId: string;
const target = 'private-name.txt';
const literal = 'private-literal';
const manual = { manual: true };

async function start() {
  server = new HarnessServerApp({ dataDir: dir, runtimeId: 'local', runtimeName: 'test',
    runtimeKind: 'local', masterSecret: 'heartbeat-promises' });
  await server.init();
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'heartbeat-promises-'));
  await start();
  const response = await server.app.request('/api/v2/sessions', { method: 'POST',
    headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ workspaceDir: dir }) });
  sessionId = (await response.json() as { session: { id: string } }).session.id;
});

afterEach(async () => {
  vi.restoreAllMocks();
  await server.shutdown();
  await rm(dir, { recursive: true, force: true });
});

function register(checkKind: GoalPromise['checkKind'] = 'file_contains', checkTarget = target) {
  return server.store.ops.registerPromise({ sessionId, goalSummary: 'private-goal', checkKind,
    checkTarget, expectedValue: checkKind === 'file_contains' ? literal : null, undoHint: null });
}

function setup(withModel = true) {
  const complete = vi.fn<ModelClient['complete']>().mockResolvedValue({
    content: 'HEARTBEAT_OK', toolCalls: [], finishReason: 'stop', latencyMs: 0, model: 'mock',
    usage: { totalTokens: 2, promptTokens: 1, completionTokens: 1, cachedPromptTokens: 0 },
  });
  const client: ModelClient = { complete,
    config: { id: 'test', name: 'test', kind: 'mock', baseUrl: '', model: 'test', contextWindow: Infinity } };
  const notify = vi.fn();
  const engine = new HeartbeatEngine({ store: server.store, kernel: server.kernel, dataDir: dir, notify,
    resolveModelClient: withModel ? () => client : undefined });
  return { engine, complete, notify };
}

it('checks healthy files silently, alerts once per degradation across restarts and detects repairs', async () => {
  const { id } = register();
  const sessions = server.store.listSessions();
  const { engine, complete, notify } = setup();
  const file = join(dir, target);
  await writeFile(file, literal);
  expect(await engine.runNow(manual)).toMatchObject({ outcome: 'ok_skipped', tokensUsed: 0, suppressed: true });
  expect(server.store.ops.getPromise(id)?.status).toBe('healthy');
  expect(notify).not.toHaveBeenCalled();
  await writeFile(file, 'changed');
  const alert = await engine.runNow(manual);
  expect(alert).toMatchObject({ outcome: 'alert', suppressed: false, tokensUsed: 0 });
  expect(alert.summary).toContain('承诺已降级');
  expect(alert.summary).toContain(id);
  expect(alert.summary).not.toMatch(/private-|sha256|changed/);
  expect(server.store.ops.getPromise(id)?.status).toBe('degraded');
  expect(notify).toHaveBeenCalledExactlyOnceWith(alert.summary, 'alert');
  expect(complete).not.toHaveBeenCalled();
  expect(server.store.listSessions()).toEqual(sessions);
  await server.shutdown();
  await start();
  const next = setup(false);
  expect(next.engine.status().runs[0]).toEqual(alert);
  expect(await next.engine.runNow(manual)).toMatchObject({
    outcome: 'ok_skipped', summary: expect.stringContaining('仍处于降级状态'),
  });
  await writeFile(file, literal);
  expect((await next.engine.runNow(manual)).outcome).toBe('ok_skipped');
  expect(server.store.ops.getPromise(id)?.status).toBe('healthy');
  expect(next.notify).not.toHaveBeenCalled();
  await rm(file);
  expect((await next.engine.runNow(manual)).outcome).toBe('alert');
  expect(next.notify).toHaveBeenCalledOnce();
});

it('overrides checklist acknowledgement without disclosing promise inputs to the model', async () => {
  const { id } = register();
  const { engine, complete, notify } = setup();
  engine.saveChecklist('检查任务');
  const run = await engine.runNow(manual);
  expect(complete).toHaveBeenCalledOnce();
  expect(JSON.stringify(complete.mock.calls[0][0].messages)).not.toContain('private-');
  expect(run).toMatchObject({ outcome: 'alert', suppressed: false, summary: expect.stringContaining(id) });
  expect((await engine.runNow(manual)).outcome).toBe('ok');
  expect(notify).toHaveBeenCalledOnce();
});

it('skips cancelled rows even with other checks pending', async () => {
  const cancelled = server.store.ops.cancelPromise(register().id);
  register('file_exists');
  await writeFile(join(dir, target), literal);
  const record = vi.spyOn(server.store.ops, 'recordPromiseCheck');
  const { engine, notify } = setup();
  expect((await engine.runNow(manual)).outcome).toBe('ok_skipped');
  expect(record).toHaveBeenCalledOnce();
  expect(record.mock.calls[0][0].checkKind).toBe('file_exists');
  expect(server.store.ops.getPromise(cancelled.id)).toEqual(cancelled);
  expect(notify).not.toHaveBeenCalled();
});

it('observes scheduler and session checks, groups new failures and uses live registries', async () => {
  const capability = register('capability_active', 'read_file');
  const extension = register('extension_active', 'oa.wallpaper');
  const missing = register('extension_active', 'not-installed');
  const base = '/api/v2/client-extensions';
  const { extensions } = await (await server.app.request(base)).json() as {
    extensions: { id: string; revision: string }[];
  };
  const revision = extensions.find(e => e.id === 'oa.wallpaper')!.revision;
  const report = async (phase: string, generation: number) => {
    const res = await server.app.request(base + '/oa.wallpaper/report', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ clientId: 'real-view', bootId: 'first', source: 'builtin', generation,
        phase, attemptedRevision: revision, appliedRevision: revision }),
    });
    expect(res.status).toBe(200);
  };
  await report('active', 1);
  await verifyActivePromises(server);
  const file = register();
  const notify = vi.spyOn(server.kernel.getService<DeliveryQueue>('ops.notifier')!, 'notify');
  const { engine } = setup();
  engine.saveConfig({ enabled: true, activeHoursEnabled: false });
  await server.scheduler.tick(new Date('2030-01-01T00:00Z'));
  const run = engine.status().runs[0];
  expect(run).toMatchObject({ outcome: 'alert', tokensUsed: 0 });
  expect(run.summary).toContain(missing.id);
  expect(run.summary).toContain(file.id);
  for (const row of [capability, extension]) expect(server.store.ops.getPromise(row.id)?.status).toBe('healthy');
  await server.scheduler.tick(new Date('2030-01-01T01:00Z'));
  expect(engine.status().runs[0].outcome).toBe('ok_skipped');
  expect(notify).toHaveBeenCalledExactlyOnceWith({ event: 'cron_failed', summary: expect.stringContaining(run.summary) });
  await report('degraded', 2);
  await server.scheduler.tick(new Date('2030-01-01T02:00Z'));
  expect(server.store.ops.getPromise(extension.id)?.status).toBe('degraded');
  expect(engine.status().runs[0].summary).toContain(extension.id);
  await report('active', 3);
  await server.scheduler.tick(new Date('2030-01-01T03:00Z'));
  expect(server.store.ops.getPromise(extension.id)?.status).toBe('healthy');
  await server.shutdown();
  await start();
  const first = await setup(false).engine.runNow(manual);
  expect(first.error).toBeFalsy();
  expect(server.store.ops.getPromise(extension.id)).toMatchObject({
    status: 'active', lastResult: expect.stringContaining('awaiting renderer'),
  });
});

it('reports an unchanged failure once more when rechecked under a new build', async () => {
  const { id } = register();
  const { engine, notify } = setup(false);
  expect((await engine.runNow(manual)).outcome).toBe('alert');
  const version = server.store.ops.getPromise(id)!.runtimeVersion;
  vi.useFakeTimers({ toFake: ['Date'] });
  try {
    vi.setSystemTime(new Date('2031-01-01T00:00Z'));
    await verifyActivePromises(server, { runtimeVersion: version + '-other' });
    vi.setSystemTime(new Date('2031-01-02T00:00Z'));
    expect((await engine.runNow(manual)).outcome).toBe('alert');
  } finally { vi.useRealTimers(); }
  expect(server.store.ops.getPromise(id)?.runtimeVersion).toBe(version);
  expect((await engine.runNow(manual)).outcome).toBe('ok_skipped');
  expect(notify).toHaveBeenCalledTimes(2);
});

it('rolls back acknowledgement when heartbeat persistence fails', async () => {
  register();
  const { engine, notify } = setup(false);
  const db = server.store.getRawDb();
  db.exec("CREATE TEMP TRIGGER broken BEFORE INSERT ON heartbeat_runs BEGIN SELECT RAISE(ABORT,'ledger unavailable'); END");
  await expect(engine.runNow(manual)).rejects.toThrow('ledger unavailable');
  expect(notify).not.toHaveBeenCalled();
  db.exec('DROP TRIGGER broken');
  expect((await engine.runNow(manual)).outcome).toBe('alert');
  expect(notify).toHaveBeenCalledOnce();
});

it('counts disjoint persisted states without checking promises or migrating legacy databases', async () => {
  register('file_exists');
  register('file_exists', 'missing');
  await writeFile(join(dir, target), literal);
  await verifyActivePromises(server);
  const pending = register();
  server.store.ops.cancelPromise(register().id);
  expect(collectV5Diagnostics(server.store.getRawDb()).goalPromises).toEqual({ active: 1, healthy: 1, degraded: 1 });
  expect(server.store.ops.getPromise(pending.id)).toEqual(pending);
  const legacy = new DatabaseSync(':memory:');
  try {
    legacy.exec('PRAGMA query_only = ON');
    expect(collectV5Diagnostics(legacy).goalPromises).toEqual({ active: 0, healthy: 0, degraded: 0 });
    expect(legacy.prepare('SELECT name FROM sqlite_master').all()).toEqual([]);
  } finally { legacy.close(); }
});
