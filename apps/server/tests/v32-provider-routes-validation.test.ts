import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { HarnessServerApp } from '../src/app.js';

const provider = {
  id: 'local', kind: 'mock', name: 'Local', model: 'test-model',
  baseUrl: 'https://example.invalid/v1', contextWindow: 128000,
};
let dir: string;
let server: HarnessServerApp;

async function openServer() {
  server = new HarnessServerApp({
    dataDir: dir, runtimeId: 'v32', runtimeName: 'test', runtimeKind: 'local', masterSecret: 'test',
  });
  await server.init({ readOnly: true });
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'v32-providers-'));
  await openServer();
});

afterEach(async () => {
  await server.shutdown();
  await rm(dir, { recursive: true, force: true });
});

function request(method: string, path: string, body?: unknown) {
  return server.app.request('/api/v2/' + path, {
    method, headers: { 'Content-Type': 'application/json' },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
}

async function createProvider() {
  expect((await request('POST', 'providers', provider)).status).toBe(200);
  expect(server.store.getProvider(provider.id)).toMatchObject(provider);
}

it.each([
  ['POST', 'providers'], ['PUT', 'models/order'], ['PUT', 'providers/local'],
  ['POST', 'providers/fetch-models'], ['POST', 'providers/test'],
])('%s %s rejects malformed and non-object JSON', async (method, path) => {
  await createProvider();
  const before = server.store.listProviders();
  for (const raw of ['{', 'null', '[]', '"x"', 'false', '42']) {
    const response = await request(method, path, raw);
    expect(response.status, raw).toBe(400);
    expect(await response.json()).toEqual({ error: '需要 JSON 对象' });
  }
  expect(server.store.listProviders()).toEqual(before);
  expect(server.store.getSetting('enabled_model_order', [])).toEqual([]);
});

it('rejects invalid creates and updates without changing saved providers', async () => {
  await createProvider();
  const before = server.store.listProviders();
  const invalid = [
    { kind: 'unknown' }, { kind: 'constructor' }, { kind: null },
    ...['ftp://x', 'not-a-url', '', null, 42].map(baseUrl => ({ baseUrl })),
    { kind: 'openai', apiKey: 'test', baseUrl: 'mock://local' },
    ...[0, -1, 1.5, '128000', null, Number.MAX_SAFE_INTEGER + 1].map(contextWindow => ({ contextWindow })),
  ];
  for (const fields of invalid) {
    const create = await request('POST', 'providers', { ...provider, id: 'other', apiKey: 'test', ...fields });
    expect(create.status, JSON.stringify(fields)).toBe(400);
    expect(server.store.listProviders()).toEqual(before);
    const update = await request('PUT', 'providers/local', { name: 'Changed', ...fields });
    expect(update.status, JSON.stringify(fields)).toBe(400);
    expect(server.store.listProviders()).toEqual(before);
  }
});

it.each(['fetch-models', 'test'])('rejects unknown kinds before %s can use a saved provider', async path => {
  await createProvider();
  const before = server.store.getProvider(provider.id);
  for (const kind of ['unknown', '', null]) {
    const response = await request('POST', 'providers/' + path, { providerId: provider.id, kind });
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: '无效的供应商类型' });
  }
  expect(server.store.getProvider(provider.id)).toEqual(before);
});

it('persists updates across restart and verifies deletion across another restart', async () => {
  await createProvider();
  const changes = { name: 'Updated', baseUrl: 'http://localhost/v1', contextWindow: 64000 };
  const response = await request('PUT', 'providers/local', { ...changes, baseUrl: ' ' + changes.baseUrl + ' ' });
  expect(response.status).toBe(200);
  expect(server.store.getProvider(provider.id)).toMatchObject(changes);
  await server.shutdown();
  await openServer();
  expect(server.resolveModelClientForCli(provider.id).config).toMatchObject(changes);
  expect((await request('DELETE', 'providers/local')).status).toBe(200);
  expect(server.store.getProvider(provider.id)).toBeUndefined();
  await server.shutdown();
  await openServer();
  expect(await (await request('GET', 'providers')).json()).toMatchObject({ providers: [] });
  expect((await request('DELETE', 'providers/local')).status).toBe(200);
});

it('reports a failed deletion when SQLite silently retains the provider', async () => {
  await createProvider();
  server.store.getRawDb().exec(`CREATE TRIGGER keep_provider BEFORE DELETE ON providers
    BEGIN SELECT RAISE(IGNORE); END`);
  const response = await request('DELETE', 'providers/local');
  expect(response.status).toBe(500);
  expect(await response.json()).toEqual({ error: '删除供应商校验失败' });
  expect(server.store.getProvider(provider.id)).toMatchObject(provider);
});
