import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { beforeEach, expect, it, vi } from 'vitest';
import type { BackupExportSummary } from '@harness/protocol';
import { Backups } from '../src/ops/migration.js';
import { HarnessStore } from '../src/store.js';

let root: string;
let alias: string;
let store: HarnessStore;
let backups: Backups;
let summary: BackupExportSummary;

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(tmpdir(), 'v26-backup-'));
  const data = path.join(root, 'data');
  alias = path.join(root, 'alias');
  await fs.mkdir(path.join(data, 'plugins'), { recursive: true });
  await fs.writeFile(path.join(data, 'plugins', 'sample.txt'), 'original');
  await fs.symlink(data, alias, process.platform === 'win32' ? 'junction' : 'dir');
  const original = new HarnessStore(path.join(data, 'harness.db'));
  try {
    summary = await new Backups(original.ops, data).export();
  } finally {
    original.close();
  }
  store = new HarnessStore(path.join(alias, 'harness.db'));
  backups = new Backups(store.ops, alias);
  return async () => {
    vi.restoreAllMocks();
    store.close();
    await fs.rm(root, { recursive: true, force: true });
  };
});

it('verifies the persisted backup after reopening through a data directory alias', async () => {
  store.ops.saveBackup({ ...summary, verified: false });
  await expect(backups.verify(summary.backupId)).resolves.toEqual(summary);
  expect(store.ops.backups()).toEqual([{ ...summary, verified: true }]);
});

it('rejects unsafe IDs before consulting the backup index', async () => {
  const lookup = vi.spyOn(store.ops, 'backups');
  for (const id of ['../other', 'a/b', 'a\\b', '.', '..', 'a..b', 'a\0b', '', 'C:other']) {
    await expect(backups.verify(id)).rejects.toMatchObject({ status: 404, message: '备份不存在' });
  }
  expect(lookup).not.toHaveBeenCalled();
});

it('rejects a different data directory without invalidating the original backup', async () => {
  await expect(new Backups(store.ops, root).verify(summary.backupId)).rejects.toMatchObject({ status: 404 });
  expect(store.ops.backups()).toEqual([summary]);
});

it.each(['file', 'manifest', 'missing database', 'corrupt database', 'linked plugins', 'deleted archive'])(
  'persists verification failure after archive damage (%s)',
  async damage => {
    const archive = summary.archivePath;
    const plugins = path.join(archive, 'plugins');
    const database = path.join(archive, 'harness.db');
    switch (damage) {
      case 'file': await fs.writeFile(path.join(plugins, 'sample.txt'), 'modified'); break;
      case 'manifest': await fs.appendFile(path.join(archive, 'manifest.json'), ' '); break;
      case 'missing database': await fs.unlink(database); break;
      case 'corrupt database': await fs.writeFile(database, 'invalid SQLite'); break;
      case 'linked plugins':
        await fs.rm(plugins, { recursive: true });
        await fs.symlink(path.join(alias, 'plugins'), plugins, process.platform === 'win32' ? 'junction' : 'dir');
        break;
      case 'deleted archive': await fs.rm(archive, { recursive: true }); break;
    }
    await expect(backups.verify(summary.backupId)).rejects.toMatchObject({
      status: 422, message: '清单、文件或数据库完整性校验失败',
    });
    expect(store.ops.backups()).toEqual([{ ...summary, verified: false }]);
  },
);
