import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { captureWorkspaceSnapshot } from '@harness/dag';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { HarnessServerApp } from '../src/app.js';
import type { ChatSession } from '../src/store.js';

let dir: string;
let server: HarnessServerApp;
let session: ChatSession;
let file: string;

async function start() {
  server = new HarnessServerApp({
    dataDir: dir, webDistDir: path.resolve('apps/web/dist'), runtimeId: 'local',
    runtimeName: 'rewind', runtimeKind: 'local', masterSecret: 'rewind-test-secret',
  });
  await server.init();
}

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'v30-rewind-'));
  await start();
  const response = await server.app.request('/api/v2/sessions', {
    method: 'POST', body: JSON.stringify({ title: 'Rewind' }),
  });
  session = (await response.json() as { session: ChatSession }).session;
  file = path.join(session.workspaceDir, 'state.txt');
});

afterEach(async () => {
  vi.restoreAllMocks();
  await server.shutdown();
  await fs.rm(dir, { recursive: true, force: true });
});

function post(action: 'rewind' | 'fork', body?: string) {
  return server.app.request(`/api/v2/sessions/${session.id}/${action}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body,
  });
}

it.each(['{', '{}', 'null', '[]', '{"messageId":123}', '{"messageId":"   "}'])(
  'rejects invalid rewind payload %s', async body => {
    const response = await post('rewind', body);
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: '请提供有效的 messageId' });
  },
);

it.each(['{', 'null', '{"messageId":123}', '{"messageId":"   "}'])(
  'rejects invalid fork payload %s without creating a session', async body => {
    const before = server.store.listSessions();
    const response = await post('fork', body);
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: '无效的 messageId' });
    expect(server.store.listSessions()).toEqual(before);
  },
);

it('allows a fork without a request body', async () => {
  const response = await post('fork');
  expect(response.status).toBe(200);
  const fork = (await response.json() as { session: ChatSession }).session;
  expect(fork.id).not.toBe(session.id);
  expect(server.store.getSession(fork.id)?.workspaceDir).toBe(fork.workspaceDir);
});

async function checkpoint(id: string) {
  await fs.writeFile(file, id);
  const snap = await captureWorkspaceSnapshot(session.workspaceDir);
  const createdAt = new Date().toISOString();
  server.store.saveCheckpoint({
    id, sessionId: session.id, createdAt, snapshot: snap.workspaceSnapshot,
    workspaceTreeHash: snap.workspaceTreeHash,
  });
  server.store.saveMessage({
    id: 'msg-' + id, sessionId: session.id, role: 'assistant', createdAt,
    content: id, toolCalls: [], checkpointId: id,
  });
  return snap.manifest;
}

async function recordLatest() {
  await fs.writeFile(file, 'latest');
  const { manifest } = await captureWorkspaceSnapshot(session.workspaceDir);
  server.store.saveSession({ ...session, lastWorkspaceManifest: manifest });
  return manifest;
}

const baseline = () => server.store.getSession(session.id)?.lastWorkspaceManifest;
const history = () => server.store.listMessages(session.id).map(m => m.id);

it('uses the persisted baseline after restart to rewind a second time', async () => {
  const first = await checkpoint('first');
  const second = await checkpoint('second');
  const latest = await recordLatest();
  expect(baseline()).toEqual(latest);

  const response = await post('rewind', JSON.stringify({ messageId: 'msg-second' }));
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({ ok: true, restoredFiles: true });
  expect(await fs.readFile(file, 'utf8')).toBe('second');
  expect(baseline()).toEqual(second);
  expect(history()).toEqual(['msg-first']);

  await server.shutdown();
  await start();
  expect(baseline()).toEqual(second);
  expect(history()).toEqual(['msg-first']);
  const again = await post('rewind', JSON.stringify({ messageId: 'msg-first' }));
  expect(again.status).toBe(200);
  expect(await fs.readFile(file, 'utf8')).toBe('first');
  expect(baseline()).toEqual(first);
  expect(history()).toEqual([]);
});

it('rolls back history and files when the saved baseline fails readback', async () => {
  await checkpoint('first');
  const latest = await recordLatest();
  vi.spyOn(server.store, 'updateSessionWorkspace').mockImplementationOnce(() => undefined);
  const response = await post('rewind', JSON.stringify({ messageId: 'msg-first' }));
  expect(response.status).toBe(500);
  expect(await response.json()).toMatchObject({ error: expect.stringContaining('基线回读不一致') });
  expect(history()).toEqual(['msg-first']);
  expect(baseline()).toEqual(latest);
  expect(await fs.readFile(file, 'utf8')).toBe('latest');
});
