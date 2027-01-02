import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, promises as fs } from 'node:fs';
import { backup, DatabaseSync } from 'node:sqlite';
import path from 'node:path';
import type { BackupExportSummary, VaultRotateResult } from '@harness/protocol';
import type { SecretVault } from '@harness/provider';
import { OpsError, type OpsStore } from '../store-ops.js';

type FileInfo = { path: string; sha256: string; sizeBytes: number };
const checksum = (raw: string) => createHash('sha256').update(raw).digest('hex');

async function samePath(a: string, b: string): Promise<boolean> {
  async function canonical(file: string): Promise<string> {
    try {
      return await fs.realpath(file);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      // Preserve data directory aliases even when the archive has been deleted.
      const absolute = path.resolve(file);
      const parent = path.dirname(absolute);
      if (parent === absolute) return absolute;
      return path.resolve(await canonical(parent), path.basename(absolute));
    }
  }
  const [left, right] = await Promise.all([canonical(a), canonical(b)]);
  return process.platform === 'win32' ? left.toLowerCase() === right.toLowerCase() : left === right;
}

export async function files(root: string, rel = '', skipManifest = false, omit?: ReadonlySet<string>): Promise<FileInfo[]> {
  const dir = path.join(root, rel);
  if (!(await fs.lstat(dir)).isDirectory()) throw new Error('Expected directory');
  const result: FileInfo[] = [];
  for (const name of (await fs.readdir(dir)).sort()) {
    const leaf = rel ? rel + '/' + name : name;
    if ((skipManifest && leaf === 'manifest.json') || omit?.has(leaf)) continue;
    const abs = path.join(root, leaf);
    const stat = await fs.lstat(abs);
    if (stat.isDirectory()) result.push(...await files(root, leaf));
    else {
      if (!stat.isFile() || stat.nlink !== 1) throw new Error('Unsafe backup entry');
      const hash = createHash('sha256');
      for await (const chunk of createReadStream(abs)) hash.update(chunk);
      result.push({ path: leaf, sha256: hash.digest('hex'), sizeBytes: stat.size });
    }
  }
  return result;
}

async function verify(summary: BackupExportSummary) {
  const root = summary.archivePath;
  const manifest = path.join(root, 'manifest.json');
  if (!(await fs.lstat(root)).isDirectory() || !(await fs.lstat(manifest)).isFile()) throw new Error('Invalid archive');
  const raw = await fs.readFile(manifest, 'utf8');
  if (checksum(raw) !== summary.sha256) throw new Error('Manifest mismatch');
  const data = JSON.parse(raw);
  const actual = await files(root, '', true);
  if (data.backupId !== summary.backupId || JSON.stringify(data.files) !== JSON.stringify(actual) ||
      !actual.some(f => f.path === 'harness.db')) throw new Error('File mismatch');
  const copy = new DatabaseSync(path.join(root,'harness.db'), { readOnly: true });
  try {
    const integrity = copy.prepare('PRAGMA integrity_check').all();
    if (integrity.length !== 1 || integrity[0].integrity_check !== 'ok') throw new Error('Integrity failure');
  } finally { copy.close(); }
}

export class Backups {
  private busy = false;
  constructor(private ops: OpsStore, private dataDir: string) {}

  async export() {
    if (this.dataDir === ':memory:') throw new OpsError(409, '需要持久化数据目录');
    if (this.busy) throw new OpsError(409, '备份进行中');
    this.busy = true;
    const backupId = randomUUID();
    const root = path.resolve(this.dataDir, 'backups');
    const stage = path.join(root, '.tmp-' + backupId);
    const archivePath = path.join(root, backupId);
    let staged = false;
    try {
      await fs.mkdir(root, { recursive: true, mode: 0o700 });
      if (!(await fs.lstat(root)).isDirectory()) throw new Error('Unsafe archive root');
      await fs.mkdir(stage, { mode: 0o700 });
      staged = true;
      const database = path.join(stage, 'harness.db');
      await backup(this.ops.db, database);
      // Avoid mutable WAL sidecars when a verifier opens the copy.
      const copy = new DatabaseSync(database);
      try { copy.exec('PRAGMA journal_mode=DELETE'); } finally { copy.close(); }
      const plugins = path.resolve(this.dataDir, 'plugins');
      const target = path.join(stage, 'plugins');
      const stat = await fs.lstat(plugins).catch(error => {
        if (error.code !== 'ENOENT') throw error;
      });
      if (stat) {
        const before = await files(plugins);
        await fs.cp(plugins, target, { recursive: true, dereference: false, errorOnExist: true, force: false });
        if (JSON.stringify(before) !== JSON.stringify(await files(target)) ||
            JSON.stringify(before) !== JSON.stringify(await files(plugins))) throw new Error('Plugins changed during copy');
      } else await fs.mkdir(target);
      const entries = await files(stage);
      const createdAt = new Date().toISOString();
      const { version: engineVersion } = JSON.parse(await fs.readFile(new URL('../../package.json', import.meta.url), 'utf8'));
      const raw = JSON.stringify({ backupId, createdAt, engineVersion, files: entries }, null, 2);
      await fs.writeFile(path.join(stage,'manifest.json'), raw, { flag: 'wx', mode: 0o600 });
      const summary: BackupExportSummary = { backupId, createdAt, engineVersion, archivePath, verified: true,
        filesCount: entries.length, sha256: checksum(raw),
        sizeBytes: entries.reduce((n,f) => n + f.sizeBytes, Buffer.byteLength(raw)) };
      await verify({ ...summary, archivePath: stage });
      await fs.rename(stage, archivePath);
      staged = false;
      return this.ops.saveBackup(summary);
    } finally {
      this.busy = false;
      if (staged) await fs.rm(stage, { recursive: true, force: true });
    }
  }

  async verify(id: string) {
    if (!id || id === '.' || id.includes('..') || /[\\/:\0]/.test(id)) throw new OpsError(404, '备份不存在');
    const summary = this.ops.backups().find(b => b.backupId === id);
    if (!summary) throw new OpsError(404, '备份不存在');
    const expectedArchivePath = path.resolve(this.dataDir, 'backups', id);
    try {
      if (!await samePath(summary.archivePath, expectedArchivePath)) throw new OpsError(404, '备份不存在');
      if (!(await fs.lstat(path.dirname(summary.archivePath))).isDirectory()) throw new Error('Unsafe directory');
      await verify(summary);
    } catch (error) {
      if (error instanceof OpsError && error.status === 404) throw error;
      this.ops.saveBackup({ ...summary, verified: false });
      throw new OpsError(422, '清单、文件或数据库完整性校验失败');
    }
    return this.ops.saveBackup({ ...summary, verified: true });
  }
}

// The active vault already has the new primary key and old fallback(s).
// Only known secret fields are transformed. A malformed ciphertext aborts the entire transaction.
export function rotate(ops: OpsStore, vault: SecretVault, force = false): VaultRotateResult {
  const { db } = ops;
  return ops.transaction(() => {
    let rotatedCount = 0, skippedCount = 0;
    const rewrite = (value: unknown) => {
      if (value == null || value === '') return value;
      if (typeof value !== 'string') throw new Error('Invalid vault column');
      const previous = vault.decrypt(value);
      const next = vault.reencrypt(value, force);
      const check = vault.decryptDetailed(next.ciphertext);
      if (check.usedFallback || check.plaintext !== previous) throw new Error('Vault mismatch');
      if (next.changed) rotatedCount++;
      else skippedCount++;
      return next.ciphertext;
    };
    function transform(table: string, column: string, convert: (s: string, key: string) => string, settings = false) {
      const rows = db.prepare(`SELECT rowid AS rid, ${column} AS data ${settings ? ',key' : ''}
        FROM ${table} WHERE ${column} IS NOT NULL ${settings ?
          "AND (key IN ('mcp_servers_config','plugin_web_search_config','cloud_link_config') OR key GLOB 'toolSecret:*')" : ''}`).all();
      const update = db.prepare(`UPDATE ${table} SET ${column}=? WHERE rowid=?`);
      const read = db.prepare(`SELECT ${column} AS data FROM ${table} WHERE rowid=?`);
      for (const row of rows) {
        const next = convert(String(row.data), String(row.key));
        if (next !== row.data) update.run(next, row.rid);
        if (read.get(row.rid)?.data !== next) throw new Error('Vault readback failed');
      }
    }
    function json(raw: string, fields?: string[]) {
      const data = JSON.parse(raw);
      const entries = Array.isArray(data) ? data : [data];
      for (const entry of entries) {
        if (!entry || typeof entry !== 'object') throw new Error('Invalid vault document');
        for (const key of fields ?? Object.keys(entry)) {
          if (Object.hasOwn(entry, key)) entry[key] = rewrite(entry[key]);
        }
      }
      return JSON.stringify(data);
    }
    const scalar = (s: string) => String(rewrite(s));
    transform('providers', 'encrypted_api_key', scalar);
    transform('a2a_peers', 'data', s => json(s, ['encryptedToken']));
    transform('app_settings', 'value_json', (s, key) => key.startsWith('toolSecret:')
      ? JSON.stringify(rewrite(JSON.parse(s)))
      : json(s, ['encryptedEnv','encryptedHeaders','encryptedOAuth','encryptedApiKey','encryptedToken']), true);
    transform('plugin_bundle_settings', 'encrypted_secrets_json', s => json(s));
    transform('ops_triggers', 'encrypted', scalar);
    transform('ops_notification_channels', 'encrypted', scalar);
    return { ok: true, rotatedCount, skippedCount, verifiedAt: new Date().toISOString() };
  });
}
