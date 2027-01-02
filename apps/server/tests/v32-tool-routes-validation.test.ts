import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { HarnessServerApp } from '../src/app.js';

describe('V32 tool route validation', () => {
  let dataDir: string;
  let server: HarnessServerApp;
  let id: string;

  async function start() {
    server = new HarnessServerApp({
      dataDir, runtimeId: 'v32-tools', runtimeName: 'Tool validation',
      runtimeKind: 'local', masterSecret: 'v32-tool-test-secret',
    });
    await server.init();
  }

  function request(route: string, body?: string, method = 'POST') {
    return server.app.request('/api/v2/tools/' + route, {
      method, headers: { 'Content-Type': 'application/json' }, body,
    });
  }

  async function create(name: string) {
    const response = await request('create', JSON.stringify({
      name, description: name, sourceCode: '() => ({ original: true })',
    }));
    expect(response.status).toBe(200);
    const { tool } = await response.json() as { tool: { id: string; version: string } };
    expect(server.toolManager.listPublishedTools().find(t => t.id === tool.id || t.name === tool.id)?.enabled).toBe(true);
    return tool;
  }

  beforeAll(async () => {
    dataDir = await mkdtemp(path.join(os.tmpdir(), 'v32-tools-'));
    await start();
    id = (await create('validate_inputs')).id;
  });

  afterAll(async () => {
    await server?.shutdown();
    if (dataDir) await rm(dataDir, { recursive: true, force: true });
  });

  it.each(['null', '[]', '"str"', 'false', '42', '{', ' '])('rejects %j on every JSON route', async (body) => {
    const before = server.toolManager.listPublishedTools().find(t => t.id === id || t.name === id);
    for (const route of ['create', id, ...['test', 'promote', 'toggle', 'secrets', 'rollback', 'assertions']
      .map((action) => id + '/' + action)]) {
      const response = await request(route, body, route === id ? 'PATCH' : 'POST');
      expect(response.status, route).toBe(400);
      expect(await response.json(), route).toEqual({ error: '需要 JSON 对象' });
    }
    expect(server.toolManager.listPublishedTools().find(t => t.id === id || t.name === id)).toEqual(before);
  });

  it.each([
    ['toggle', {}, 'enabled 必须是布尔值'],
    ['toggle', { enabled: 'false' }, 'enabled 必须是布尔值'],
    ['secrets', { name: '', value: 'x' }, 'name 必须是非空字符串'],
    ['secrets', { name: '  ', value: 'x' }, 'name 必须是非空字符串'],
    ['secrets', { name: 1, value: 'x' }, 'name 必须是非空字符串'],
    ['secrets', { name: 'KEY', value: false }, 'value 必须是字符串'],
    ['rollback', { version: '  ' }, '请指定要回滚的目标版本号'],
    ['rollback', { version: 1 }, '请指定要回滚的目标版本号'],
    ['assertions', { assertions: {} }, 'assertions 必须是数组'],
    ['assertions', {}, 'assertions 必须是数组'],
  ] as const)('rejects %s with %j before mutation', async (action, payload, error) => {
    const before = server.toolManager.listPublishedTools().find(t => t.id === id || t.name === id)!;
    const response = await request(id + '/' + action, JSON.stringify(payload));
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error });
    expect(server.toolManager.listPublishedTools().find(t => t.id === id || t.name === id)).toEqual(before);
    expect(server.store.getSetting('assertions:' + before.digest, null)).toBeNull();
  });

  it('keeps test and promote bodies optional and requires a toggle body', async () => {
    expect(await (await request(id + '/toggle')).json()).toEqual({ error: '需要 JSON 对象' });
    expect(await (await request(id + '/test')).json()).toMatchObject({ output: { original: true } });
    expect(await (await request(id + '/promote')).json()).toEqual({
      error: 'Promotion requires at least two distinct input/output assertions',
    });
  });

  it('trims the rollback version and executes the restored source', async () => {
    const tool = await create('validate_rollback');
    const patch = JSON.stringify({ sourceCode: '() => ({ original: false })' });
    expect((await request(tool.id, patch, 'PATCH')).status).toBe(200);
    expect(await (await request(tool.id + '/test')).json()).toMatchObject({ output: { original: false } });
    const rollback = await request(tool.id + '/rollback', JSON.stringify({ version: ' ' + tool.version + ' ' }));
    expect(rollback.status).toBe(200);
    expect(await (await request(tool.id + '/test')).json()).toMatchObject({ output: { original: true } });
  });

  it('reports domain errors and unverified deletion, then confirms removal across restart', async () => {
    const tool = await create('validate_delete');
    const remove = () => request(tool.id, undefined, 'DELETE');
    const present = () => server.toolManager.listAllTools().some((entry) => entry.id === tool.id);
    const deletion = vi.spyOn(server.toolManager, 'deleteTool')
      .mockRejectedValueOnce(new Error('Tool in use')).mockResolvedValueOnce(undefined);
    try {
      const rejected = await remove();
      expect(rejected.status).toBe(400);
      expect(await rejected.json()).toEqual({ error: 'Tool in use' });
      expect(present()).toBe(true);
      expect((await remove()).status).toBe(500);
      expect(present()).toBe(true);
    } finally {
      deletion.mockRestore();
    }
    expect((await remove()).status).toBe(200);
    expect(present()).toBe(false);
    await server.shutdown();
    await start();
    expect(present()).toBe(false);
    expect(server.toolManager.listPublishedTools().find(t => t.id === tool.id || t.name === tool.id)).toBeUndefined();
    expect(server.kernel.listActiveCapabilities().some((c) => c.name === 'validate_inputs')).toBe(true);
  });
});
