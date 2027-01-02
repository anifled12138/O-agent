import { promises as fs } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { files } from './migration.js';

export async function storageUsage(dataDir: string, workspaceRoot: string) {
  const bytes = { database: 0, snapshots: 0, extensions: 0, workspaces: 0, backups: 0, other: 0 };
  let skipped = 0;
  async function walk(dir: string, group?: keyof typeof bytes) {
    try {
      if (!(await fs.lstat(dir)).isDirectory()) { skipped++; return; }
      for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        const category = group ?? (entry.name === 'cas' ? 'snapshots' : entry.name === 'plugins' ? 'extensions'
          : entry.name === 'workspaces' ? 'workspaces' : entry.name === 'backups' ? 'backups'
          : entry.name.startsWith('harness.db') ? 'database' : 'other');
        if (entry.isDirectory()) await walk(full, category);
        else if (entry.isFile()) bytes[category] += (await fs.lstat(full)).size;
        else skipped++;
      }
    } catch { skipped++; }
  }
  if (dataDir !== ':memory:') await walk(dataDir);
  return { dataDir, workspaceRoot, bytes, skipped, scope: 'data-directory' };
}

// Offline only. Session paths are absolute and retain their original ownership.
// The original store remains usable until the operator switches HARNESS_DATA_DIR.
export async function copyOfflineData(source: string, destination: string) {
  const root = await fs.realpath(source);
  const parent = await fs.realpath(path.dirname(path.resolve(destination)));
  const target = path.join(parent, path.basename(path.resolve(destination)));
  const rel = path.relative(root, target);
  if (!path.isAbsolute(rel) && rel.split(path.sep)[0] !== '..') throw Error('目标不能位于源目录内');
  const omit = new Set(['workspaces', 'desktop-endpoint.json', 'update-request.json', 'update-result.json']);
  const inventory = async () => {
    const names = await fs.readdir(root);
    if (!names.includes('harness.db') || names.some(n => /^harness\.db-(wal|shm|journal)$/i.test(n)))
      throw Error('请先正常关闭 O-Agent 并确认数据库已完成检查点');
    return files(root, '', false, omit);
  };
  const before = await inventory();
  // Exclusive creation. A failed copy keeps an incomplete marker and cannot be launched.
  await fs.mkdir(target, { mode: 0o700 });
  const marker = '.copy-incomplete';
  await fs.writeFile(path.join(target, marker), '', { flag: 'wx' });
  for (const entry of before) {
    const file = path.join(target, entry.path);
    await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
    await fs.copyFile(path.join(root, entry.path), file, fs.constants.COPYFILE_EXCL);
  }
  const expected = JSON.stringify(before);
  if (expected !== JSON.stringify(await files(target, '', false, new Set([marker]))) ||
      expected !== JSON.stringify(await inventory())) throw Error('复制校验不一致，未切换数据目录');
  const db = new DatabaseSync(path.join(target, 'harness.db'), { readOnly: true });
  try {
    if (db.prepare('PRAGMA quick_check').get()?.quick_check !== 'ok') throw Error('数据库检查失败');
  } finally { db.close(); }
  await fs.unlink(path.join(target, marker));
  return { target, verifiedFiles: before.length, existingWorkspaces: path.join(root, 'workspaces') };
}
