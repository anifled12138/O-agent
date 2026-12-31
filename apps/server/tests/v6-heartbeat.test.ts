import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import type { ModelClient } from '@harness/provider';
import { HarnessServerApp } from '../src/app.js';
import { HeartbeatEngine, hasActionableChecklistItems } from '../src/heartbeat.js';
import type { DeliveryQueue } from '../src/plugins/extensions/track10-ops.js';

const url = '/api/v2/ops/heartbeat';
let dir: string;
let server: HarnessServerApp;

async function open() {
  dir = await mkdtemp(join(tmpdir(), 'heartbeat-'));
  await start();
  return new HeartbeatEngine({ store: server.store, dataDir: dir });
}

async function start() {
  server = new HarnessServerApp({ dataDir: dir, runtimeId: 'test', runtimeName: 'test',
    runtimeKind: 'local', masterSecret: 'heartbeat-test' });
  await server.init();
}

afterEach(async () => {
  vi.restoreAllMocks();
  await server?.shutdown();
  if (dir) await rm(dir, { recursive: true, force: true });
});

function put(value: unknown, suffix = '') {
  return server.app.request(url + suffix, { method: 'PUT', body: JSON.stringify(value),
    headers: { 'Content-Type': 'application/json' } });
}

async function status() {
  const response = await server.app.request(url);
  expect(response.status).toBe(200);
  return await response.json() as ReturnType<HeartbeatEngine['status']>;
}

function answer(content: string) {
  return { content, toolCalls: [], usage: { totalTokens: 11, promptTokens: 8, completionTokens: 3, cachedPromptTokens: 0 },
    finishReason: 'stop' as const, model: 'test', latencyMs: 0 };
}

function model(content: string) {
  const complete = vi.fn<ModelClient['complete']>().mockResolvedValue(answer(content));
  const client: ModelClient = {
    config: { id: 'test', name: 'test', kind: 'mock', baseUrl: '', model: 'test', contextWindow: Infinity },
    complete,
  };
  const notifier = server.kernel.getService<DeliveryQueue>('ops.notifier')!;
  const notify = vi.spyOn(notifier, 'notify');
  const engine = new HeartbeatEngine({ store: server.store, dataDir: dir, resolveModelClient: () => client,
    notify: (summary, outcome) => notifier.notify({ event: outcome === 'ok' ? 'run_completed' : 'cron_failed', summary }) });
  return { complete, notify, engine };
}

it('validates config, rolls back failed readback and resumes the scheduler from the ledger', async () => {
  await open();
  const initial = await status();
  expect(initial.config).toEqual({ enabled: false, intervalMinutes: 30, activeHoursEnabled: true,
    activeStart: '09:00', activeEnd: '23:00', suppressOk: true, autoConsolidateMemory: true });
  expect(initial.nextRunAt).toBeNull();
  const now = new Date('2030-01-01T00:00Z');
  await server.scheduler.tick(now);
  expect((await status()).runs).toEqual([]);
  for (const input of [{ enabled: 1 }, { intervalMinutes: 0 }, { intervalMinutes: 1.5 }, { activeStart: '9:00' },
    { activeEnd: '24:00' }, { activeEnd: '12:60' }, { timezone: 'bad/zone' }, { timezone: '+08:00' },
    { workspaceDir: 1 }, { suppressOk: null }, { autoConsolidateMemory: 'yes' }, { activeHoursEnabled: 0 }, { extra: true }])
    expect((await put(input)).status).toBe(400);
  const config = { ...initial.config, enabled: true, activeHoursEnabled: false, timezone: 'Asia/Hong_Kong' };
  expect(await (await put(config)).json()).toEqual({ config });
  const db = server.store.getRawDb();
  db.exec("CREATE TRIGGER corrupt AFTER UPDATE ON app_settings WHEN NEW.key='heartbeat_config' BEGIN UPDATE app_settings SET value_json='{}' WHERE key=NEW.key; END");
  expect((await put({ enabled: false })).status).toBe(500);
  expect((await status()).config).toEqual(config);
  db.exec('DROP TRIGGER corrupt');
  await server.scheduler.tick(new Date('2030-01-01T00:01Z'));
  const snapshot = await status();
  expect(snapshot.runs).toMatchObject([{ triggeredBy: 'scheduled', outcome: 'ok_skipped', tokensUsed: 0 }]);
  expect(snapshot.nextRunAt).toBe('2030-01-01T00:31:00.000Z');
  await server.shutdown();
  await start();
  await server.scheduler.tick(new Date('2030-01-01T00:30Z'));
  expect(await status()).toEqual(snapshot);
  await server.scheduler.tick(new Date(snapshot.nextRunAt!));
  expect((await status()).runs).toHaveLength(2);
});

it('round trips UTF-8, sees external edits and runs an isolated manual check outside hours', async () => {
  await open();
  const path = join(dir, 'HEARTBEAT.md');
  expect(hasActionableChecklistItems((await status()).checklist)).toBe(false);
  const content = '# 清单\r\n- [ ] 检查任务\n'.repeat(5000);
  expect(await (await put({ content }, '/checklist')).json()).toEqual({ content, checklistPath: path });
  expect(await readFile(path, 'utf8')).toBe(content);
  expect((await put({ content: false }, '/checklist')).status).toBe(400);
  await writeFile(path, '<!--\n检查\n-->\n# 标题\n- [x] 已处理\n* [X] done\n- [ ] ');
  expect((await status()).checklist).toBe(await readFile(path, 'utf8'));
  const notify = vi.spyOn(server.kernel.getService<DeliveryQueue>('ops.notifier')!, 'notify');
  const response = await server.app.request(url + '/run', { method: 'POST' });
  expect(await response.json()).toMatchObject({ run: { triggeredBy: 'manual', outcome: 'ok_skipped', tokensUsed: 0 } });
  expect(notify).not.toHaveBeenCalled();
});

it('honors inclusive local minutes, overnight hours and manual override', async () => {
  const engine = await open();
  const check = (time: string, manual = false) => engine.runNow({ now: new Date('2030-01-01T' + time + 'Z'), manual });
  engine.saveConfig({ timezone: 'Asia/Hong_Kong' });
  expect((await check('00:59')).outcome).toBe('outside_active_hours');
  expect((await check('01:00')).outcome).toBe('ok_skipped');
  engine.saveConfig({ timezone: 'UTC', activeStart: '22:00', activeEnd: '06:00' });
  for (const time of ['22:00', '00:00', '06:00']) expect((await check(time)).outcome).toBe('ok_skipped');
  expect(await check('06:01')).toMatchObject({ outcome: 'outside_active_hours', tokensUsed: 0 });
  expect((await check('12:00', true)).outcome).toBe('ok_skipped');
});

it('uses the workspace checklist without rewriting global markdown, suppresses OK and preserves follow-up alerts', async () => {
  await open();
  const { engine, complete, notify } = model('  HEARTBEAT_OK  ');
  engine.saveConfig({ workspaceDir: dir });
  engine.saveChecklist('# 全局');
  await engine.runNow({ manual: true });
  expect(complete).not.toHaveBeenCalled();
  await mkdir(join(dir, '.oagent'));
  await writeFile(engine.status().workspaceChecklistPath!, '检查项目状态');
  expect(await engine.runNow({ manual: true })).toMatchObject({ outcome: 'ok', suppressed: true, tokensUsed: 11 });
  const request = complete.mock.calls[0][0];
  expect(request.messages.map(m => m.role)).toEqual(['system', 'user']);
  expect(request.messages[1].content).toMatch(/全局[\s\S]*检查项目状态[\s\S]*系统诊断/);
  expect(engine.readChecklist()).toBe('# 全局');
  complete.mockResolvedValueOnce(answer('HEARTBEAT_OK。'));
  await engine.runNow({ manual: true });
  expect(notify).not.toHaveBeenCalled();
  complete.mockResolvedValueOnce(answer('HEARTBEAT_OK。服务中断，请检查日志'));
  expect(await engine.runNow({ manual: true })).toMatchObject({
    outcome: 'alert', suppressed: false, summary: expect.stringContaining('服务中断'),
  });
  expect(notify).toHaveBeenCalledOnce();
  notify.mockClear();
  complete.mockResolvedValueOnce(answer('HEARTBEAT_OK\n服务中断，请检查日志'));
  const alert = await engine.runNow({ manual: true });
  expect(alert).toMatchObject({ outcome: 'alert', suppressed: false, summary: expect.stringContaining('服务中断') });
  expect(notify).toHaveBeenCalledOnce();
  await server.shutdown();
  await start();
  expect((await status()).runs[0]).toEqual(alert);
});

it('surfaces new failures once through the real notifier and does not lose them during quiet hours', async () => {
  const engine = await open();
  vi.spyOn(server.store, 'listProviders').mockReturnValue([]);
  const notify = vi.spyOn(server.kernel.getService<DeliveryQueue>('ops.notifier')!, 'notify');
  const stamp = '2025-01-01T00:00:00.000Z';
  server.store.async.saveTask({ id: 'failed', sessionId: 's', title: 'test', kind: 'command', isDaemon: false,
    status: 'failed', ownerPid: process.pid, ownerRuntimeId: 'test', createdAt: stamp, updatedAt: stamp });
  engine.saveConfig({ timezone: 'UTC' });
  await engine.runNow({ now: new Date('2025-01-01T01:00Z') });
  const run = () => server.app.request(url + '/run', { method: 'POST' });
  expect(await (await run()).json()).toMatchObject({ run: { outcome: 'alert', suppressed: false, tokensUsed: 0 } });
  expect(notify).toHaveBeenCalledWith({ event: 'cron_failed', summary: expect.stringContaining('后台任务失败') });
  expect(await (await run()).json()).toMatchObject({ run: { outcome: 'ok_skipped' } });
  expect(notify).toHaveBeenCalledOnce();
});

it.each(['acknowledged', 'unavailable', 'unrelated'])('preserves confirmed failure when model is %s', async mode => {
  await open();
  const { engine, complete, notify } = model('HEARTBEAT_OK');
  if (mode === 'unavailable') complete.mockRejectedValueOnce(new Error('offline'));
  if (mode === 'unrelated') complete.mockResolvedValueOnce(answer('另一条提醒'));
  engine.saveChecklist('检查后台任务');
  const stamp = '2025-01-01T00:00:00.000Z';
  server.store.async.saveTask({ id: 'failed', sessionId: 's', title: 'test', kind: 'command', isDaemon: false,
    status: 'failed', ownerPid: process.pid, ownerRuntimeId: 'test', createdAt: stamp, updatedAt: stamp });
  const alert = await engine.runNow({ manual: true });
  expect(alert).toMatchObject({
    outcome: 'alert', suppressed: false, summary: expect.stringContaining('后台任务失败'),
  });
  if (mode === 'unavailable') expect(alert.error).toContain('offline');
  if (mode === 'unrelated') expect(alert.summary).toContain('另一条提醒');
  expect(await engine.runNow({ manual: true })).toMatchObject({ outcome: 'ok', suppressed: true });
  expect(notify).toHaveBeenCalledOnce();
});

it('keeps stale-owner alerts readable when notification dispatch fails', async () => {
  await open();
  const engine = new HeartbeatEngine({ store: server.store, dataDir: dir,
    notify: () => { throw new Error('queue unavailable'); } });
  server.store.getRawDb().exec(`INSERT INTO runs
    (id,session_id,status,budget_json,usage_json,owner_runtime_id,owner_pid,workspace_dir,user_prompt,created_at,updated_at)
    VALUES ('orphan','s','running','{}','{}','test',999999,'','','','')`);
  const probe = vi.spyOn(process, 'kill').mockImplementation(() => {
    throw Object.assign(new Error('dead owner'), { code: 'ESRCH' });
  });
  const alert = await engine.runNow({ manual: true });
  probe.mockRestore();
  expect(alert).toMatchObject({ outcome: 'alert', tokensUsed: 0, summary: expect.stringContaining('失去所属进程') });
  expect((await status()).runs[0]).toEqual(alert);
  expect(server.store.ops.logs()).toContainEqual(expect.objectContaining({ module: 'heartbeat',
    message: expect.stringContaining('queue unavailable') }));
});

it('drains an aborted model call without sending a late notification', async () => {
  await open();
  const { engine, complete, notify } = model('late alert');
  engine.saveChecklist('检查任务');
  const pending = engine.runNow({ manual: true });
  await engine.close();
  expect(complete.mock.calls[0][0].signal?.aborted).toBe(true);
  expect(await pending).toMatchObject({ outcome: 'error', suppressed: true });
  expect(notify).not.toHaveBeenCalled();
});

it('guards overlapping calls, records model failures and releases the guard', async () => {
  await open();
  const { engine, complete, notify } = model('HEARTBEAT_OK');
  engine.saveChecklist('- [ ] 检查任务');
  complete.mockRejectedValueOnce(new Error('model unavailable'));
  const first = engine.runNow({ manual: true });
  expect(engine.status().running).toBe(true);
  await expect(engine.runNow({ manual: true })).rejects.toMatchObject({ status: 409 });
  expect(await first).toMatchObject({ outcome: 'error', error: 'model unavailable' });
  expect((await status()).runs[0].error).toBe('model unavailable');
  expect(engine.running).toBe(false);
  engine.saveConfig({ suppressOk: false });
  expect(await engine.runNow({ manual: true })).toMatchObject({ outcome: 'ok', suppressed: false });
  expect(notify).toHaveBeenCalledOnce();
});

it('respects privacy and consolidation opt-out and persists consolidation errors', async () => {
  const engine = await open();
  const memory = server.store.memory;
  const consolidate = vi.spyOn(memory, 'consolidate');
  await engine.runNow({ manual: true });
  memory.updatePrivacySettings({ autoLearnPaused: true });
  await engine.runNow({ manual: true });
  memory.updatePrivacySettings({ autoLearnPaused: false });
  engine.saveConfig({ autoConsolidateMemory: false });
  await engine.runNow({ manual: true });
  expect(consolidate).toHaveBeenCalledOnce();
  engine.saveConfig({ autoConsolidateMemory: true });
  consolidate.mockImplementationOnce(() => { throw new Error('maintenance failed'); });
  await engine.runNow({ manual: true });
  expect((await status()).runs[0]).toMatchObject({ outcome: 'error', error: expect.stringContaining('maintenance failed') });
});
