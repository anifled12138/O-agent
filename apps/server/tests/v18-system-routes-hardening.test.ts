import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { HarnessServerApp } from '../src/app.js';
import type { DeclarativeOAgentProfile } from '../src/profile.js';

const apps = new Set<HarnessServerApp>();
const dirs = new Set<string>();

async function open(dataDir = ':memory:') {
  const server = new HarnessServerApp({
    dataDir, runtimeId: 'system', runtimeName: 'System routes', runtimeKind: 'local',
    masterSecret: 'system-test-only-0123456789abcdef',
  });
  apps.add(server);
  await server.init();
  server.scheduler.stop();
  return server;
}

async function tempDir() {
  const dir = await mkdtemp(join(tmpdir(), 'system-routes-'));
  dirs.add(dir);
  return dir;
}

async function restart(server: HarnessServerApp, dir: string) {
  await server.shutdown();
  apps.delete(server);
  return open(dir);
}

afterEach(async () => {
  for (const server of apps) await server.shutdown();
  apps.clear();
  for (const dir of dirs) await rm(dir, { recursive: true, force: true });
  dirs.clear();
});

function json(method: 'POST' | 'PUT', value: unknown) {
  return { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(value) };
}

const importPath = '/api/v2/profile/import';
const note = { title: 'Guide', tags: ['portable'], content: 'Read this', enabled: false };
const job = { name: 'Digest', cronExpression: '@daily', prompt: 'Summarize', enabled: true };

it.each(['wrapped', 'raw'])('round-trips a %s export and reports duplicates after restart', async format => {
  const source = await open();
  const now = new Date().toISOString();
  source.store.saveNote({ ...note, id: 'guide', createdAt: now, updatedAt: now });
  source.scheduler.createJob(job);
  const response = await source.app.request('/api/v2/profile/export');
  expect(response.status).toBe(200);
  const exported = await response.json() as { ok: boolean; profile: DeclarativeOAgentProfile };
  expect(exported).toMatchObject({ ok: true, profile: { profileVersion: 2, notes: [note], automations: [job] } });
  const payload = format === 'wrapped' ? exported : exported.profile;
  const dir = await tempDir();
  const target = await open(dir);
  const first = await target.app.request(importPath, json('POST', payload));
  expect(first.status).toBe(200);
  const result = await first.json() as { appliedPlugins: number; warnings: { kind: string }[] };
  expect(result).toEqual({
    ok: true, appliedPlugins: expect.any(Number), importedTools: 0, importedNotes: 1, importedAutomations: 1,
    warnings: expect.any(Array), skippedCount: result.warnings.length,
  });
  expect(result.warnings.every(w => w.kind === 'plugin')).toBe(true);
  expect(result.appliedPlugins + result.warnings.length).toBe(Object.keys(exported.profile.plugins.enabledMap).length);

  const reopened = await restart(target, dir);
  expect(reopened.store.listNotes()).toMatchObject([note]);
  expect(reopened.scheduler.listJobs()).toMatchObject([job]);
  const repeat = await reopened.app.request(importPath, json('POST', payload));
  expect(repeat.status).toBe(200);
  const warnings = [
    ...result.warnings,
    { kind: 'note', name: note.title, reason: 'Duplicate note title.' },
    { kind: 'automation', name: job.name, reason: 'Duplicate automation name.' },
  ];
  expect(await repeat.json()).toEqual({
    ...result, importedNotes: 0, importedAutomations: 0, warnings, skippedCount: warnings.length,
  });
  expect(reopened.store.listNotes()).toMatchObject([note]);
  expect(reopened.scheduler.listJobs()).toMatchObject([job]);
});

it('rejects malformed JSON and invalid profile shapes before writing notes', async () => {
  const server = await open();
  for (const body of ['{', 'null', '[]', '{}', 'false', '"text"', '{"profile":null}', '{"profile":[]}',
    JSON.stringify({ profileVersion: 2, notes: [note], automations: [null] })]) {
    const response = await server.app.request(importPath, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body,
    });
    expect(response.status, body).toBe(400);
    expect(await response.json()).toEqual({ error: '无效的 Profile JSON 格式' });
  }
  expect(server.store.listNotes()).toEqual([]);
});

it('rejects invalid settings without partial writes and restores normalized preferences after restart', async () => {
  const dir = await tempDir();
  const server = await open(dir);
  const notifications = '/api/v2/settings/notifications';
  const composer = '/api/v2/settings/composer-defaults';
  const prefs = { notifyOnTaskComplete: false, notifyOnAskUser: false, notifySound: false };
  const defaults = { providerId: 'demo', model: 'main', effort: '', effortByModel: { other: 'high' } };
  const put = (path: string, body: unknown) => server.app.request(path, json('PUT', body));
  expect(await (await put(notifications, prefs)).json()).toEqual(prefs);
  expect((await put(composer, { effort: 'high' })).status).toBe(200);
  const saved = await put(composer, {
    providerId: ' demo ', model: ' main ', effort: 'auto', effortByModel: { main: 'auto', other: ' high ' },
  });
  expect(await saved.json()).toEqual(defaults);
  for (const invalid of [null, [], true, 'text']) {
    expect((await put(notifications, invalid)).status).toBe(400);
    expect((await put(composer, invalid)).status).toBe(400);
  }
  for (const invalid of [{ notifyOnTaskComplete: 1 }, { notifyOnAskUser: null }, { notifyOnTaskComplete: true, notifySound: 'no' }]) {
    expect((await put(notifications, invalid)).status).toBe(400);
  }
  for (const invalid of [{ providerId: false }, { model: 1 }, { effort: null }, { effortByModel: [] },
    { model: 'changed', effortByModel: { other: true } }]) {
    expect((await put(composer, invalid)).status).toBe(400);
  }
  const reopened = await restart(server, dir);
  expect(await (await reopened.app.request(notifications)).json()).toEqual(prefs);
  expect(await (await reopened.app.request(composer)).json()).toEqual(defaults);
});

it('validates decimal event limits and cursors and returns a verified event chain', async () => {
  const server = await open();
  const taskId = 'audit';
  server.kernel.events.append({ taskId, kind: 'task.created', payload: {} });
  server.kernel.events.append({ taskId, kind: 'task.completed', payload: {} });
  const get = (query: string) => server.app.request(`/api/v2/events?taskId=${taskId}&${query}`);
  for (const limit of ['', '0', '1001', 'abc', '10abc', 'NaN', '1.5', '10%20', '1e2', '0x10', '%2B1']) {
    expect((await get(`limit=${limit}`)).status, limit).toBe(400);
  }
  for (const cursor of ['', 'unknown']) {
    const response = await get(`afterId=${cursor}`);
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: 'Unknown event cursor' });
  }
  const response = await get('limit=1000');
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({
    events: [{ kind: 'task.created' }, { kind: 'task.completed' }], chain: { valid: true },
  });
  expect(await (await get('afterId=start&limit=1')).json()).toMatchObject({
    events: [{ kind: 'task.created' }], hasMore: true,
  });
});
