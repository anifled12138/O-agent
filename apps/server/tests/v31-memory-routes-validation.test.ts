import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { HarnessServerApp } from '../src/app.js';

let dataDir: string;
let server: HarnessServerApp;
const card = { scope: 'user', title: 'Release', content: 'Original instructions' };
const validFrom = '2026-05-01T00:00:00Z';
const validTo = '2026-05-02T00:00:00Z';

async function open() {
  server = new HarnessServerApp({ dataDir, runtimeId: 'v31', runtimeName: 'test',
    runtimeKind: 'local', masterSecret: 'v31-test-only' });
  await server.init();
}

beforeEach(async () => {
  dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'memory-validation-'));
  await open();
});

afterEach(async () => {
  await server.shutdown();
  await fs.rm(dataDir, { recursive: true, force: true });
});

async function request<T = unknown>(method: string, suffix: string, expected: number, input?: unknown) {
  const response = await server.app.request('/api/v2/memory' + suffix, {
    method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(input),
  });
  const data = await response.json();
  expect(response.status, JSON.stringify(data)).toBe(expected);
  return data as T;
}

async function create() {
  const { memory } = await request<{ memory: { id: string } }>('POST', '', 201, { ...card, validFrom, validTo });
  return memory.id;
}

it('rejects malformed timestamps and inverted intervals without creating cards', async () => {
  for (const fields of [
    { validFrom: 'not-a-date' }, { validFrom: '2026-02-31' }, { validTo: '05/02/2026' },
    { recordedAt: '2026-13-01' }, { invalidatedAt: ' ' },
  ]) {
    expect(await request('POST', '', 400, { ...card, ...fields })).toEqual({ error: '时间戳格式无效' });
  }
  expect(await request('POST', '', 400, { ...card, validFrom: validTo, validTo: validFrom }))
    .toEqual({ error: 'validTo 不能早于 validFrom' });
  expect(server.store.memory.list()).toEqual([]);
});

it('persists both ISO endpoints across restart', async () => {
  const id = await create();
  await server.shutdown();
  await open();
  expect(await request('GET', '/' + id, 200)).toMatchObject({ memory: {
    ...card, validFrom: new Date(validFrom).toISOString(), validTo: new Date(validTo).toISOString(),
  } });
});

it('checks each PATCH endpoint against the stored counterpart and allows clearing validTo', async () => {
  const id = await create();
  const history = server.store.memory.history(id);
  for (const change of [{ validTo: '2026-05-01T01:00:00+02:00' }, { validFrom: '2026-05-03' }]) {
    expect(await request('PATCH', '/' + id, 400, { ...change, content: 'Rejected' }))
      .toEqual({ error: 'validTo 不能早于 validFrom' });
  }
  expect(server.store.memory.history(id)).toEqual(history);
  expect(server.store.memory.get(id)?.content).toBe(card.content);
  await request('PATCH', '/' + id, 200, { validFrom: '2026-05-03', validTo: null });
  const updated = server.store.memory.get(id);
  expect(updated?.validFrom).toBe('2026-05-03T00:00:00.000Z');
  expect(updated?.validTo).toBeUndefined();
});

it('distinguishes invalid and missing versions and restores the original content', async () => {
  const id = await create();
  await request('PATCH', '/' + id, 200, { content: 'Revised instructions' });
  const restore = '/' + id + '/restore/';
  for (const version of ['abc', '0', '-1', '1.5', '1e0', String(Number.MAX_SAFE_INTEGER + 1)]) {
    expect(await request('POST', restore + version, 400)).toEqual({ error: '版本号无效' });
  }
  expect(await request('POST', restore + '3', 404)).toEqual({ error: '版本不存在' });
  expect(server.store.memory.get(id)).toMatchObject({ version: 2, content: 'Revised instructions' });
  await request('POST', restore + '1', 200);
  expect(server.store.memory.get(id)).toMatchObject({ version: 3, content: card.content });
});
