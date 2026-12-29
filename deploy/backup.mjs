import { DatabaseSync, backup } from 'node:sqlite';
import { mkdir, readdir, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import assert from 'node:assert/strict';

process.umask(0o077);
const source = join(process.env.HARNESS_DATA_DIR || '/var/lib/o-agent', 'harness.db');
const dest = process.env.HARNESS_BACKUP_DIR || '/var/backups/o-agent';
const keep = Number(process.env.HARNESS_BACKUP_KEEP || 14);
assert(Number.isSafeInteger(keep) && keep > 0, 'Invalid backup count');
await mkdir(dest, { recursive: true });
const name = 'harness-' + new Date().toISOString().replaceAll(':', '-') + '.db';
const pending = join(dest, '.tmp-' + randomUUID());
try {
  const db = new DatabaseSync(source, { readOnly: true });
  try {
    await backup(db, pending);
  } finally {
    db.close();
  }
  const copy = new DatabaseSync(pending, { readOnly: true });
  try {
    assert.equal(copy.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
    copy.prepare('SELECT count(*) FROM sessions').get();
  } finally {
    copy.close();
  }
  await rename(pending, join(dest, name));
  const copies = (await readdir(dest))
    .filter((f) => /^harness-\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d\.\d{3}Z\.db$/.test(f))
    .sort()
    .reverse();
  assert(copies.includes(name));
  for (const file of copies.slice(keep)) await rm(join(dest, file));
  console.log('SQLite backup verified', name);
} finally {
  for (const suffix of ['', '-shm', '-wal']) await rm(pending + suffix, { force: true });
}
