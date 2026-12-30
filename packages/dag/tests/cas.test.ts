import { it, expect, afterEach, vi } from 'vitest';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
const dirs: string[] = [];
async function tmp() {
  const dir = await fs.mkdtemp(path.join(tmpdir(), 'o-track-b-'));
  dirs.push(dir);
  return dir;
}
afterEach(async () => {
  for (const dir of dirs.splice(0)) await fs.rm(dir, { recursive: true, force: true });
});
import {
  captureWorkspaceSnapshot,
  restoreWorkspaceSnapshot,
  WorkspaceCAS,
  recordStep,
  revertSteps,
} from '../src/index.js';
it('exports portable bytes and verifies content before restoration', async () => {
  const root = await tmp();
  await fs.writeFile(path.join(root, 'example'), 'hello');
  const portable = await captureWorkspaceSnapshot(root, true);
  expect(portable.workspaceSnapshot.example).toEqual(Buffer.from('hello').toString('base64'));
  const local = await captureWorkspaceSnapshot(root);
  expect(local.workspaceSnapshot.example).toMatch(/^cas:/);
  const dest = await tmp();
  await expect(restoreWorkspaceSnapshot(dest, portable.workspaceSnapshot, 'wrong')).rejects.toThrow(
    /mismatch/,
  );
  expect(await fs.readdir(dest)).toEqual([]);
  await restoreWorkspaceSnapshot(dest, portable.workspaceSnapshot, portable.workspaceTreeHash);
  expect(await fs.readFile(path.join(dest, 'example'), 'utf8')).toBe('hello');
});
it('H07 stores over 500 files and 20 MiB, deduplicates and restores after restart', async () => {
  const dir = await tmp();
  const objects = await tmp();
  const cas = new WorkspaceCAS(objects);
  for (let i = 0; i < 502; i++) await fs.writeFile(path.join(dir, String(i)), 'same');
  await fs.writeFile(path.join(dir, 'big'), Buffer.alloc(21 * 1024 * 1024, 7));
  const head = await cas.capture(dir);
  expect(head.captureStatus).toBe('complete');
  expect(Object.keys(head.files)).toHaveLength(503);
  expect(
    (await fs.readdir(objects, { recursive: true })).filter((f) => /[a-f0-9]{64}$/.test(f)),
  ).toHaveLength(2);
  const dest = await tmp();
  const reopened = new WorkspaceCAS(objects);
  await reopened.apply(dest, await reopened.capture(dest), head);
  expect((await reopened.capture(dest)).workspaceTreeHash).toBe(head.workspaceTreeHash);
  expect((await fs.stat(path.join(dest, 'big'))).size).toBe(21 * 1024 * 1024);
});
it('H07 marks skipped links partial and refuses restore', async () => {
  const root = await tmp();
  const cas = new WorkspaceCAS(await tmp());
  const before = await cas.capture(root);
  await fs.symlink(await tmp(), path.join(root, 'outside'), 'junction');
  const after = await cas.capture(root);
  expect(after.captureStatus).toBe('partial');
  expect(after.skipped[0].path).toBe('outside');
  await expect(cas.apply(root, before, after)).rejects.toThrow(/Incomplete/);
});
it('H08 preflights all paths before reverting any change', async () => {
  const root = await tmp();
  const cas = new WorkspaceCAS(await tmp());
  const before = await cas.capture(root);
  await fs.writeFile(path.join(root, 'a'), 'agent');
  await fs.writeFile(path.join(root, 'b'), 'agent');
  const head = await cas.capture(root);
  await fs.writeFile(path.join(root, 'b'), 'user');
  await expect(
    revertSteps(cas, root, head, [recordStep('a', before, head, [])], new Set(['a'])),
  ).rejects.toThrow(/conflict/);
  expect(await fs.readFile(path.join(root, 'a'), 'utf8')).toBe('agent');
  expect(await fs.readFile(path.join(root, 'b'), 'utf8')).toBe('user');
});

it('excludes transient and ignored files, retries busy reads and preserves source locks', async () => {
  const root = await tmp();
  const cas = new WorkspaceCAS(await tmp(), 1);
  await fs.writeFile(path.join(root, '.gitignore'), '*.log\n!keep.log\ncache/\n');
  await fs.mkdir(path.join(root, 'cache'));
  for (const file of ['Cargo.lock', 'debug.log', 'keep.log', '~$locked.doc', 'cache/file'])
    await fs.writeFile(path.join(root, file), 'ok');
  const read = fs.readFile;
  let busy = true;
  const spy = vi.spyOn(fs, 'readFile').mockImplementation(async (file, opts) => {
    if (String(file).endsWith('Cargo.lock') && busy) {
      busy = false;
      throw Object.assign(new Error('busy'), { code: 'EBUSY' });
    }
    return read(file, opts);
  });
  try {
    const manifest = await cas.capture(root);
    expect(busy).toBe(false);
    expect(manifest.captureStatus).toBe('complete');
    expect(Object.keys(manifest.files).sort()).toEqual(['.gitignore', 'Cargo.lock', 'keep.log']);
  } finally { spy.mockRestore(); }
});
