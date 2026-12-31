import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { captureWorkspaceSnapshot, rollbackSelectedPaths } from '../src/index.js';

let dir: string;
let root: string;
const file = (name: string) => join(root, name);
const original = Buffer.from([0, 255, 13, 10]);
beforeEach(async () => {
  dir = await fs.mkdtemp(join(tmpdir(), 'selected-'));
  root = join(dir, 'workspace');
  await fs.mkdir(root);
  await fs.writeFile(file('theme.css'), original);
  await fs.writeFile(file('layout.tsx'), 'initial');
});
afterEach(async () => {
  vi.restoreAllMocks();
  await fs.rm(dir, { recursive: true, force: true });
});

async function prepare() {
  const target = await captureWorkspaceSnapshot(root);
  await fs.writeFile(file('theme.css'), 'edited');
  await fs.writeFile(file('added'), 'new');
  const baseline = (await captureWorkspaceSnapshot(root)).manifest;
  await fs.writeFile(file('layout.tsx'), 'concurrent');
  return { root, targetSnapshotId: target.snapshotId, baseline, includePaths: ['theme.css','added'] };
}

it('preflights the entire selection and verifies forced restore and deletion without touching layout', async () => {
  const options = await prepare();
  await fs.writeFile(file('theme.css'), 'user');
  expect(await rollbackSelectedPaths(options)).toMatchObject({ ok: false, status: 'conflict', conflicts: ['theme.css'] });
  expect(await fs.readFile(file('theme.css'), 'utf8')).toBe('user');
  expect(await fs.readFile(file('added'), 'utf8')).toBe('new');
  const layout = await fs.stat(file('layout.tsx'));
  const result = await rollbackSelectedPaths({ ...options, force: true });
  expect(result).toMatchObject({ ok: true, preservedCount: 1, restoredPaths: ['theme.css'], removedPaths: ['added'],
    verifiedDigests: { added: null, 'theme.css': expect.any(String) } });
  expect(await fs.readFile(file('theme.css'))).toEqual(original);
  expect(await fs.stat(file('layout.tsx'))).toEqual(layout);
  expect(await fs.readFile(file('layout.tsx'), 'utf8')).toBe('concurrent');
  await expect(fs.stat(file('added'))).rejects.toMatchObject({ code: 'ENOENT' });
});

it('restores a deleted file from a recorded postimage and leaves additions alone', async () => {
  const options = await prepare();
  await fs.unlink(file('theme.css'));
  const baseline = (await captureWorkspaceSnapshot(root)).manifest;
  expect((await rollbackSelectedPaths({ ...options, baseline, includePaths: ['theme.css'] })).ok).toBe(true);
  expect(await fs.readFile(file('theme.css'))).toEqual(original);
  expect(await fs.readFile(file('added'), 'utf8')).toBe('new');
});

it('rejects traversal and escaping junctions even with force', async () => {
  const options = await prepare();
  await fs.symlink(dir, file('escape'), 'junction');
  await fs.writeFile(join(dir, 'other'), 'protected');
  for (const path of ['../other', 'escape/other']) {
    await expect(rollbackSelectedPaths({ ...options, force: true, includePaths: ['added', path] })).rejects.toThrow();
  }
  expect(await fs.readFile(join(dir, 'other'), 'utf8')).toBe('protected');
  expect(await fs.readFile(file('added'), 'utf8')).toBe('new');
});

it('compensates earlier deletion if a later replacement fails', async () => {
  const options = await prepare();
  vi.spyOn(fs, 'rename').mockRejectedValueOnce(new Error('disk failure'));
  await expect(rollbackSelectedPaths(options)).rejects.toThrow('disk failure');
  expect(await fs.readFile(file('added'), 'utf8')).toBe('new');
  expect(await fs.readFile(file('theme.css'), 'utf8')).toBe('edited');
});

it('uses stable snapshot IDs, refuses missing guards and never infers deletion from exclusions', async () => {
  await fs.writeFile(file('.gitignore'), 'ignored');
  await fs.writeFile(file('ignored'), 'private');
  const first = await captureWorkspaceSnapshot(root);
  expect((await captureWorkspaceSnapshot(root)).snapshotId).toBe(first.snapshotId);
  const options = { root, targetSnapshotId: first.snapshotId, includePaths: ['theme.css'] };
  await fs.writeFile(file('theme.css'), 'changed');
  expect(await rollbackSelectedPaths(options)).toMatchObject({ status: 'conflict', conflicts: ['theme.css'] });
  await expect(rollbackSelectedPaths({ ...options, includePaths: ['ignored'], force: true })).rejects.toThrow(/Unobserved/);
  expect(await fs.readFile(file('ignored'), 'utf8')).toBe('private');
});

it.runIf(process.platform === 'win32')('refuses a case alias before deleting or restoring anything', async () => {
  const options = await prepare();
  await expect(rollbackSelectedPaths({ ...options, force: true, includePaths: ['THEME.css'] })).rejects.toThrow(/case/);
  expect(await fs.readFile(file('theme.css'), 'utf8')).toBe('edited');
});
