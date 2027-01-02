import { expect, it } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { copyOfflineData, storageUsage } from '../src/ops/storage.js';

it('checks the database and copied files without moving projects or replacing an existing store', async () => {
  const root = await mkdtemp(join(tmpdir(), 'storage-layout-'));
  try {
    const src = join(root, 'data'), dest = join(root, 'new'), projects = join(src, 'workspaces');
    await mkdir(projects, { recursive: true });
    await writeFile(join(projects, 'work.txt'), 'keep');
    await writeFile(join(src, 'USER.md'), 'profile');
    const db = new DatabaseSync(join(src, 'harness.db'));
    db.exec('CREATE TABLE test (id TEXT)');
    db.close();
    expect((await storageUsage(src, projects)).bytes.workspaces).toBe(4);
    await expect(copyOfflineData(src, join(src, 'nested'))).rejects.toThrow();
    expect((await copyOfflineData(src, dest)).verifiedFiles).toBe(2);
    expect(await readFile(join(dest, 'USER.md'), 'utf8')).toBe('profile');
    expect(await readFile(join(projects, 'work.txt'), 'utf8')).toBe('keep');
    await expect(stat(join(dest, 'workspaces'))).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(copyOfflineData(src, dest)).rejects.toThrow();
    await writeFile(join(src, 'harness.db-wal'), 'busy');
    await expect(copyOfflineData(src, join(root, 'busy'))).rejects.toThrow(/关闭/);
  } finally { await rm(root, { recursive: true, force: true }); }
});
