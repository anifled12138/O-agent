import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { WorkspaceCAS } from '../src/index.js';

let base: string;
let cas: WorkspaceCAS;
beforeEach(async () => {
  base = await fs.mkdtemp(path.join(tmpdir(), 'dag-cas-'));
  cas = new WorkspaceCAS(path.join(base, 'store'));
});
afterEach(async () => {
  await fs.rm(base, { recursive: true, force: true });
});

function staging(hash: string) {
  return path.join(cas.dir, hash.slice(0, 2), hash + '.' + randomUUID());
}

it('rejects existing and missing stores under workspace aliases but captures to a sibling', async () => {
  const root = path.join(base, 'workspace');
  const alias = path.join(base, 'alias');
  await fs.mkdir(root);
  await fs.symlink(root, alias, 'junction');
  const inside = path.join(alias, 'missing', 'store');
  const outsideOnly = /CAS must be outside the workspace/;
  await expect(new WorkspaceCAS(inside).capture(root)).rejects.toThrow(outsideOnly);
  await expect(fs.lstat(inside)).rejects.toMatchObject({ code: 'ENOENT' });
  await expect(new WorkspaceCAS(alias).capture(root)).rejects.toThrow(outsideOnly);
  await expect(new WorkspaceCAS(path.join(root, 'store')).capture(alias)).rejects.toThrow(outsideOnly);
  if (process.platform === 'win32') {
    await expect(new WorkspaceCAS(path.join(root.toUpperCase(), 'store')).capture(root))
      .rejects.toThrow(outsideOnly);
  }
  await fs.writeFile(path.join(root, 'file'), 'content');
  const manifest = await cas.capture(alias);
  expect(manifest.captureStatus).toBe('complete');
  expect(await cas.get(manifest.files.file)).toEqual(Buffer.from('content'));
});

it('inspects storage without creating it and reports exact persisted object and staging bytes', async () => {
  expect(await cas.stats()).toEqual({
    objectCount: 0, totalBytes: 0, orphanTempCount: 0, orphanTempBytes: 0,
  });
  await expect(fs.lstat(cas.dir)).rejects.toMatchObject({ code: 'ENOENT' });
  const hash = await cas.put(Buffer.from('one'));
  await cas.put(Buffer.from('second'));
  const temp = staging(hash);
  await fs.writeFile(temp, 'pending');
  expect(await new WorkspaceCAS(cas.dir).stats()).toEqual({
    objectCount: 2, totalBytes: 9, orphanTempCount: 1, orphanTempBytes: 7,
  });
  expect(await fs.readFile(temp, 'utf8')).toBe('pending');
});

it('prunes only stale UUID-like files and preserves every digest and fresh write', async () => {
  const hash = await cas.put(Buffer.from('first'));
  const other = await cas.put(Buffer.from('second'));
  const fresh = staging(hash);
  const stale = staging(other);
  const unrelated = stale + '.backup';
  await fs.writeFile(fresh, 'active');
  await fs.writeFile(stale, 'abandoned');
  await fs.writeFile(unrelated, 'backup');
  for (const file of [stale, unrelated, path.join(cas.dir, hash.slice(0, 2), hash)])
    await fs.utimes(file, 0, 0);
  for (const age of [-1, NaN, Infinity])
    await expect(cas.pruneOrphanTemps(age)).rejects.toThrow(/minAgeMs/);
  expect(await cas.pruneOrphanTemps()).toEqual({ removedCount: 1, freedBytes: 9 });
  await expect(fs.lstat(stale)).rejects.toMatchObject({ code: 'ENOENT' });
  expect(await fs.readFile(fresh, 'utf8')).toBe('active');
  expect(await fs.readFile(unrelated, 'utf8')).toBe('backup');
  expect(await cas.get(hash)).toEqual(Buffer.from('first'));
  expect(await cas.get(other)).toEqual(Buffer.from('second'));
  expect(await cas.stats()).toEqual({
    objectCount: 2, totalBytes: 11, orphanTempCount: 2, orphanTempBytes: 12,
  });
});

it('skips linked stores, shards and staging entries without touching their targets', async () => {
  const hash = await cas.put(Buffer.from('safe'));
  const shard = hash.startsWith('ab') ? 'cd' : 'ab';
  const outside = path.join(base, 'outside');
  await fs.mkdir(outside);
  const target = path.join(outside, shard.repeat(32) + '.' + randomUUID());
  await fs.writeFile(target, 'protected');
  await fs.utimes(target, 0, 0);
  const linkedShard = path.join(cas.dir, shard);
  const linkedStore = path.join(base, 'linked-store');
  const entry = staging(hash);
  await fs.symlink(cas.dir, linkedStore, 'junction');
  await fs.symlink(outside, linkedShard, 'junction');
  try {
    await fs.symlink(target, entry, 'file');
  } catch (error) {
    // Windows without Developer Mode can still exercise the entry guard via a junction.
    if (process.platform !== 'win32' || (error as NodeJS.ErrnoException).code !== 'EPERM') throw error;
    await fs.symlink(outside, entry, 'junction');
  }
  expect(await new WorkspaceCAS(linkedStore).stats()).toEqual({
    objectCount: 0, totalBytes: 0, orphanTempCount: 0, orphanTempBytes: 0,
  });
  expect(await cas.stats()).toEqual({
    objectCount: 1, totalBytes: 4, orphanTempCount: 0, orphanTempBytes: 0,
  });
  expect(await cas.pruneOrphanTemps(0)).toEqual({ removedCount: 0, freedBytes: 0 });
  for (const link of [linkedShard, linkedStore, entry])
    expect((await fs.lstat(link)).isSymbolicLink()).toBe(true);
  expect(await fs.readFile(target, 'utf8')).toBe('protected');
});
