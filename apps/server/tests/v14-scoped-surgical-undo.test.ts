import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { captureWorkspaceSnapshot } from '@harness/dag';
import { sha256Hex } from '@harness/protocol';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { HarnessServerApp } from '../src/app.js';
import { HarnessStore, type ChatSession } from '../src/store.js';

let server: HarnessServerApp;
let dir: string;
let session: ChatSession;

async function createSession() {
  const res = await server.app.request('/api/v2/sessions', {
    method: 'POST', body: JSON.stringify({ title: 'Scoped undo' }),
  });
  return (await res.json() as { session: ChatSession }).session;
}

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'scoped-undo-'));
  server = new HarnessServerApp({
    webDistDir: path.resolve('apps/web/dist'), dataDir: dir, runtimeId: 'local',
    runtimeName: 'undo', runtimeKind: 'local', masterSecret: 'scoped-undo-test-secret',
  });
  await server.init();
  session = await createSession();
});

let stopped = false;
afterEach(async () => {
  if (!stopped) await server.shutdown();
  stopped = false;
  await fs.rm(dir, { recursive: true, force: true });
});

const file = (name: string) => path.join(session.workspaceDir, name);
const url = (id = session.id, checkpoint = 'before') =>
  `/api/v2/sessions/${id}/checkpoints/${checkpoint}`;
const preview = (base = url()) => server.app.request(base + '/files');
const undo = (body: unknown, base = url()) => server.app.request(base + '/rollback-paths', {
  method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
});

async function checkpoint(raw = false) {
  const snap = await captureWorkspaceSnapshot(session.workspaceDir);
  const ckpt = {
    id: 'before', sessionId: session.id, createdAt: new Date().toISOString(),
    workspaceTreeHash: snap.workspaceTreeHash, snapshot: raw ? snap.files : snap.workspaceSnapshot,
  };
  server.store.saveCheckpoint(ckpt);
  return ckpt;
}

async function recordBaseline() {
  const { manifest } = await captureWorkspaceSnapshot(session.workspaceDir);
  server.store.saveSession({ ...session, lastWorkspaceManifest: manifest });
}

it('previews the exact diff and persists verified selective restoration and deletion across restart', async () => {
  const original = Buffer.from([0, 255, 13, 10]);
  await fs.writeFile(file('a'), original);
  await fs.writeFile(file('b'), 'before');
  await fs.writeFile(file('c'), 'stable');
  const ckpt = await checkpoint();
  await fs.writeFile(file('b'), 'keep this edit');
  await fs.writeFile(file('a'), 'changed');
  await fs.writeFile(file('d'), 'new');
  await recordBaseline();
  const before = server.store.getSession(session.id);
  const res = await preview();
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual({
    ok: true, checkpointId: ckpt.id, createdAt: ckpt.createdAt,
    workspaceTreeHash: ckpt.workspaceTreeHash, snapshotFileCount: 3,
    changes: [
      { path: 'a', kind: 'modified' }, { path: 'b', kind: 'modified' },
      { path: 'd', kind: 'added_since_checkpoint' },
    ],
  });
  expect(server.store.getSession(session.id)).toEqual(before);
  expect((await captureWorkspaceSnapshot(session.workspaceDir)).manifest).toEqual(before?.lastWorkspaceManifest);

  const rollback = await undo({ paths: ['d', 'a'] });
  expect(rollback.status).toBe(200);
  const result = await rollback.json() as { verifiedDigests: Record<string, string | null> };
  expect(result).toMatchObject({
    ok: true, checkpointId: ckpt.id, status: 'restored', restoredPaths: ['a'], removedPaths: ['d'],
  });
  expect(result.verifiedDigests).toEqual({ a: sha256Hex(original), d: null });
  expect(await fs.readFile(file('a'))).toEqual(original);
  expect(await fs.readFile(file('b'), 'utf8')).toBe('keep this edit');
  expect(await fs.readFile(file('c'), 'utf8')).toBe('stable');
  await expect(fs.stat(file('d'))).rejects.toMatchObject({ code: 'ENOENT' });
  const post = await captureWorkspaceSnapshot(session.workspaceDir);
  await server.shutdown();
  stopped = true;
  const reopened = new HarnessStore(path.join(dir, 'harness.db'));
  try {
    const saved = reopened.getSession(session.id)?.lastWorkspaceManifest;
    expect(saved).toEqual(post.manifest);
    expect(saved?.files.a).toBe(result.verifiedDigests.a);
    expect(saved?.files).not.toHaveProperty('d');
  } finally {
    reopened.close();
  }
});

it('rejects the entire selection on external edits until explicitly forced', async () => {
  await fs.writeFile(file('a'), 'original');
  await fs.writeFile(file('b'), 'base');
  await checkpoint(true);
  await fs.writeFile(file('a'), 'agent');
  await fs.writeFile(file('b'), 'agent');
  await recordBaseline();
  await fs.writeFile(file('b'), 'external');
  const paths = ['a', 'b'];
  const refused = await undo({ paths });
  expect(refused.status).toBe(409);
  expect(await refused.json()).toMatchObject({
    ok: false, status: 'conflict', conflicts: ['b'], error: '所选文件存在外部修改冲突，已拒绝覆盖以保护用户改动',
  });
  expect(await fs.readFile(file('a'), 'utf8')).toBe('agent');
  expect(await fs.readFile(file('b'), 'utf8')).toBe('external');
  const forced = await undo({ paths, force: true });
  expect(forced.status).toBe(200);
  expect(await forced.json()).toMatchObject({ ok: true, verifiedDigests: { b: sha256Hex(Buffer.from('base')) } });
  expect(await fs.readFile(file('a'), 'utf8')).toBe('original');
  expect(await fs.readFile(file('b'), 'utf8')).toBe('base');
});

it('guards path selection, checkpoint ownership, session reservation and branch isolation', async () => {
  await fs.writeFile(file('a'), 'original');
  const ckpt = await checkpoint();
  await fs.unlink(file('a'));
  expect(await (await preview()).json()).toMatchObject({ changes: [{ path: 'a', kind: 'deleted_since_checkpoint' }] });
  for (const body of [null, {}, { paths: [] }, { paths: 'a' }, { paths: [''] }, { paths: ['a', 1] },
    { paths: ['a'], force: 'true' }, { paths: ['../escape.txt'], force: true }]) {
    expect((await undo(body)).status).toBe(400);
  }
  const body = { paths: ['a'], force: true };
  if (process.platform === 'win32')
    expect((await undo({ paths: ['a', 'A'], force: true })).status).toBe(400);
  const outside = path.join(dir, 'outside');
  await fs.mkdir(outside);
  await fs.writeFile(path.join(outside, 'keep'), 'external');
  await fs.symlink(outside, file('link'), process.platform === 'win32' ? 'junction' : 'dir');
  expect((await undo({ paths: ['link/keep'], force: true })).status).toBe(400);
  expect(await fs.readFile(path.join(outside, 'keep'), 'utf8')).toBe('external');
  await fs.unlink(file('link'));
  for (const base of [url('missing'), url(session.id, 'missing'), url((await createSession()).id)]) {
    expect((await preview(base)).status).toBe(404);
    expect((await undo(body, base)).status).toBe(404);
  }
  server.store.saveCheckpoint({ ...ckpt, id: 'bad', workspaceTreeHash: 'corrupt' });
  expect((await undo(body, url(session.id, 'bad'))).status).toBe(409);
  await server.runManager.withIdleSession(session.id, async () => {
    expect((await undo(body)).status).toBe(409);
  });
  await server.branchManager.openBranch(session.id, 'experiment');
  expect((await undo(body)).status).toBe(409);
  await expect(fs.stat(file('a'))).rejects.toMatchObject({ code: 'ENOENT' });
});

it('rejects remote previews and forced rollback', async () => {
  await checkpoint();
  server.store.saveSession({ ...session, executionNodeId: 'remote' });
  expect((await preview()).status).toBe(409);
  expect((await undo({ paths: ['a'], force: true })).status).toBe(409);
});
