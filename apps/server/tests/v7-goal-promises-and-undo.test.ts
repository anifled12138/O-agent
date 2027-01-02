import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { HarnessServerApp } from '../src/app.js';
import { verifyActivePromises } from '../src/goal-promises.js';
import type { GoalPromise } from '../src/store-ops.js';
import { DeliveryQueue } from '../src/plugins/extensions/track10-ops.js';

let root: string;
let workspace: string;
let server: HarnessServerApp;
let sessionId: string;
const base = '/api/v2/ops/promises';
async function start() {
  server = new HarnessServerApp({ dataDir: root, runtimeId: 'local', runtimeName: 'test',
    runtimeKind: 'local', masterSecret: 'test-promises' });
  await server.init();
}
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'goals-'));
  workspace = join(root, 'workspace');
  await mkdir(workspace);
  await start();
  const res = await server.app.request('/api/v2/sessions', { method: 'POST',
    headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ workspaceDir: workspace }) });
  sessionId = ((await res.json()) as { session: { id: string } }).session.id;
});
afterEach(async () => {
  vi.restoreAllMocks();
  await server.shutdown();
  await rm(root, { recursive: true, force: true });
});

async function invoke(action: string, args = {}) {
  const lease = server.kernel.acquireLease();
  try {
    return (await lease.invoke('manage_promises', { action, ...args }, { sessionId, taskId: sessionId,
      workspaceDir: workspace, nodeId: 'local', runtimeId: 'local', toolCallId: action })).output as {
        promise: GoalPromise; promises: GoalPromise[]; checked: GoalPromise[]; changes: string[];
      };
  } finally { await lease.release(); }
}
async function list() {
  const res = await server.app.request(base);
  expect(res.status).toBe(200);
  return (await res.json() as { promises: GoalPromise[] }).promises;
}
const register = (checkKind: string, checkTarget: string, args = {}) =>
  invoke('register', { goalSummary: 'Keep after upgrade', checkKind, checkTarget, ...args });

it('persists explicit promises, detects same-build drift and repairs, and honors HTTP cancellation', async () => {
  expect(server.kernel.listActiveCapabilities().find(c => c.name === 'manage_promises')?.exposure).toBe('deferred');
  expect(await list()).toEqual([]);
  const file = join(workspace, 'theme.css');
  await writeFile(file, 'color: blue');
  const { promise } = await register('file_contains', 'theme.css', { expectedValue: 'blue', undoHint: 'restore theme' });
  expect(promise).toMatchObject({ status: 'active', sessionId, lastResult: null });
  const { checked: [healthy] } = await invoke('verify');
  expect(healthy.status).toBe('healthy');
  const notify = vi.spyOn(DeliveryQueue.prototype, 'notify');
  expect(await invoke('verify')).toEqual({ checked: [healthy], changes: [] });
  expect(await invoke('verify', { onlyOnVersionChange: true })).toEqual({ checked: [], changes: [] });
  expect(await list()).toEqual([healthy]);
  expect(notify).not.toHaveBeenCalled();
  await writeFile(file, 'color: red');
  expect(await invoke('verify')).toMatchObject({ changes: [promise.id],
    checked: [{ status: 'degraded', lastResult: expect.stringContaining('theme.css: substring missing') }] });
  await writeFile(file, 'blue');
  const repaired = await invoke('verify', { onlyOnVersionChange: true });
  expect(repaired.checked[0].status).toBe('healthy');
  await server.shutdown();
  await start();
  expect(await list()).toEqual(repaired.checked);
  const res = await server.app.request(base + '/' + promise.id + '/cancel', { method: 'POST' });
  expect(await res.json()).toMatchObject({ promise: { status: 'cancelled' } });
  await rm(file);
  expect((await invoke('verify')).checked).toEqual([]);
  await server.shutdown();
  await start();
  expect(await verifyActivePromises(server, { runtimeVersion: 'upgrade' })).toEqual({ checked: [], changes: [] });
  expect((await list())[0].status).toBe('cancelled');
});

it('uses live registries and rechecks healthy rows on version changes', async () => {
  await register('capability_active', 'read_file');
  await register('extension_active', 'oa.wallpaper');
  await register('extension_active', 'unknown');
  await register('file_exists', 'absent');
  const result = await verifyActivePromises(server, { runtimeVersion: 'before' });
  expect(result.checked.map(p => p.status)).toEqual(['healthy','active','degraded','degraded']);
  expect(result.checked[1].lastResult).toContain('awaiting renderer');
  const next = await verifyActivePromises(server, { runtimeVersion: 'after', onlyOnVersionChange: true });
  expect(next.checked.every(p => p.runtimeVersion === 'after')).toBe(true);
  expect(next.changes).toEqual([]);
  expect((await invoke('list')).promises).toEqual(next.checked);
});

it('ignores stale checks after tool cancellation and rolls back failed cancellation readback', async () => {
  const { promise } = await register('file_exists', 'layout.tsx');
  const ops = server.store.ops;
  ops.db.exec(`CREATE TEMP TRIGGER broken AFTER UPDATE ON goal_promises
    BEGIN UPDATE goal_promises SET status='active' WHERE id=new.id; END`);
  expect(() => ops.cancelPromise(promise.id)).toThrow('readback');
  expect(await list()).toEqual([promise]);
  ops.db.exec('DROP TRIGGER broken');
  const pending = verifyActivePromises(server);
  const cancelled = await invoke('cancel', { id: promise.id });
  await pending;
  expect(cancelled.promise.status).toBe('cancelled');
  expect(ops.recordPromiseCheck(promise, 'healthy', 'stale', 'old')).toBeUndefined();
  expect((await invoke('verify')).checked).toEqual([]);
  expect(await list()).toEqual([cancelled.promise]);
  expect((await server.app.request(base + '/missing/cancel', { method: 'POST' })).status).toBe(404);
});

it('rejects unsafe targets and cross-session cancellation before changing the ledger', async () => {
  await expect(register('file_exists', '../other')).rejects.toThrow();
  await expect(register('file_contains', 'theme.css')).rejects.toThrow();
  expect(await list()).toEqual([]);
  const { promise } = await register('file_exists', 'theme.css');
  sessionId = 'other-session';
  expect((await invoke('list')).promises).toEqual([]);
  await expect(invoke('cancel', { id: promise.id })).rejects.toThrow('Promise missing');
  expect(await list()).toEqual([promise]);
});
