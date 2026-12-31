import { promises as fs } from 'node:fs';
import path from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { availableParallelism } from 'node:os';
import { randomUUID } from 'node:crypto';
import { tmpdir, homedir } from 'node:os';
import { computeDigest, sha256Hex } from '@harness/protocol';
import { replaceWorkspaceFile, safeResolveReal, IGNORED_DIRS } from '@harness/kernel';

export interface WorkspaceManifest {
  files: Record<string, string>;
  captureStatus: 'complete' | 'partial';
  skipped: { path: string; reason: string }[];
  workspaceTreeHash: string;
}

export function manifestHash(files: Record<string, string>) {
  return computeDigest(files);
}

export async function workspacePath(root: string, rel: string) {
  if (
    !rel ||
    /[\\:\0]/.test(rel) ||
    rel
      .split('/')
      .some(
        (p) =>
          !p ||
          p === '.' ||
          p === '..' ||
          IGNORED_DIRS.has(p.toLowerCase()) ||
          p === '.harness-tmp' ||
          (process.platform === 'win32' && /[. ]$/.test(p)),
      )
  ) {
    throw new Error('非法快照路径越界: ' + rel);
  }
  const abs = await safeResolveReal(root, rel);
  let cursor = await fs.realpath(root);
  for (const segment of rel.split('/')) {
    cursor = path.join(cursor, segment);
    const st = await fs.lstat(cursor).catch((e) => {
      if (e.code !== 'ENOENT') throw e;
    });
    if (st?.isSymbolicLink()) throw new Error('Symlink conflict: ' + rel);
  }
  if (path.relative(cursor, abs)) throw new Error('Path changed: ' + rel);
  return abs;
}

// Give pending Windows handle releases a turn before rechecking. Persistent
// errors on source files must still mark the manifest partial.
async function readWorkspace(file: string) {
  try {
    return await fs.readFile(file);
  } catch (error) {
    if (!['EBUSY', 'EPERM'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
    await setImmediate();
    return fs.readFile(file);
  }
}

type IgnoreRule = (file: string, directory: boolean) => boolean | undefined;
function ignoreRules(prefix: string, content: string): IgnoreRule[] {
  const rules: IgnoreRule[] = [];
  for (const line of content.split(/\r?\n/)) {
    if (!line.trim() || line.startsWith('#')) continue;
    const invert = line.startsWith('!');
    const pattern = line.replace(/^!/, '').trimEnd().replace(/^\\([!#])/, '$1');
    const directoryOnly = pattern.endsWith('/');
    const glob = pattern.replace(/\/$/, '');
    rules.push((file, directory) => {
      if (directoryOnly && !directory) return;
      const name = glob.includes('/') ? file.substring(prefix.length) : path.posix.basename(file);
      if (path.posix.matchesGlob(name, glob.replace(/^\//, ''))) return !invert;
    });
  }
  return rules;
}

// Use libuv's configured worker count for filesystem batches (default per libuv).
const workers = Number(process.env.UV_THREADPOOL_SIZE) || 4;
const ioWidth = Math.max(1, Math.min(availableParallelism(), workers));

// A concurrent put can unlink its staging file between listing and inspection.
function allowMissing(error: NodeJS.ErrnoException) {
  if (error.code !== 'ENOENT') throw error;
  return undefined;
}

export class WorkspaceCAS {
  private readonly index = new Map<string, { fingerprint: string; hash: string; objectStamp: string }>();
  constructor(readonly dir: string, private readonly cacheEntries?: number) {
    if (cacheEntries !== undefined && (!Number.isSafeInteger(cacheEntries) || cacheEntries < 0))
      throw new Error('Invalid CAS cache size');
  }

  private evict(capacity: number) {
    while (this.index.size > capacity) this.index.delete(this.index.keys().next().value!);
  }

  private async stamp(file: string) {
    const s = await fs.stat(file, { bigint: true });
    return [s.dev, s.ino, s.size, s.mtimeNs, s.ctimeNs].join(':');
  }

  private object(hash: string) {
    if (!/^[a-f0-9]{64}$/.test(hash)) throw new Error('Invalid CAS digest');
    return path.join(this.dir, hash.slice(0, 2), hash);
  }

  async get(hash: string) {
    const bytes = await fs.readFile(this.object(hash));
    if (sha256Hex(bytes) !== hash) throw new Error('CAS integrity failure: ' + hash);
    return bytes;
  }

  async put(bytes: Buffer) {
    const hash = sha256Hex(bytes);
    const dest = this.object(hash);
    try {
      await this.get(hash);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
      await fs.mkdir(path.dirname(dest), { recursive: true, mode: 0o700 });
      const tmp = dest + '.' + randomUUID();
      await fs.writeFile(tmp, bytes, { flag: 'wx', mode: 0o600, flush: true });
      try {
        await fs.link(tmp, dest).catch((e) => {
          if (e.code !== 'EEXIST') throw e;
        });
      } finally {
        await fs.unlink(tmp);
      }
      await this.get(hash);
    }
    return hash;
  }

  private async *storageFiles(pattern: RegExp) {
    const root = path.resolve(this.dir);
    if (!(await fs.lstat(root).catch(allowMissing))?.isDirectory()) return;
    for (const shard of await fs.readdir(root, { withFileTypes: true })) {
      // put stores SHA-256 hex digests under their first byte.
      if (!shard.isDirectory() || !/^[a-f0-9]{2}$/i.test(shard.name)) continue;
      const dir = path.join(root, shard.name);
      for (const name of await fs.readdir(dir)) {
        if (!pattern.test(name) || !name.toLowerCase().startsWith(shard.name.toLowerCase())) continue;
        const file = path.join(dir, name);
        const stat = await fs.lstat(file).catch(allowMissing);
        if (stat?.isFile()) yield { file, name, stat };
      }
    }
  }

  /** Logical bytes by filename, including staging files from in-progress puts. */
  async stats() {
    const result = { objectCount: 0, totalBytes: 0, orphanTempCount: 0, orphanTempBytes: 0 };
    for await (const { stat, name } of this.storageFiles(/^[a-f0-9]{64}(?:\..*)?$/is)) {
      if (name.includes('.')) {
        result.orphanTempCount++;
        result.orphanTempBytes += stat.size;
      } else {
        result.objectCount++;
        result.totalBytes += stat.size;
      }
    }
    return result;
  }

  /** Allow active puts a one-minute grace period by default. Bytes are logical file sizes. */
  async pruneOrphanTemps(minAgeMs = 60_000) {
    if (!Number.isFinite(minAgeMs) || minAgeMs < 0)
      throw new RangeError('minAgeMs must be a finite non-negative number');
    const cutoff = Date.now() - minAgeMs;
    const result = { removedCount: 0, freedBytes: 0 };
    // Filter before lstat so cleanup doesn't query metadata for every committed object.
    for await (const { file, stat } of this.storageFiles(/^[a-f0-9]{64}\.[0-9a-f-]{8,}$/i)) {
      if (stat.mtimeMs >= cutoff) continue;
      try {
        await fs.unlink(file);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
        throw error;
      }
      result.removedCount++;
      result.freedBytes += stat.size;
    }
    return result;
  }

  async capture(root: string, fresh = false): Promise<WorkspaceManifest> {
    await fs.mkdir(root, { recursive: true });
    const real = await fs.realpath(root);
    // Resolve even a missing store through its existing ancestors (junctions and 8.3 aliases).
    // Native path.relative compares case-insensitively on Windows for both guards.
    const store = await safeResolveReal(this.dir, '.');
    const relStore = path.relative(real, store);
    if (!relStore || (!path.isAbsolute(relStore) && relStore.split(path.sep)[0] !== '..'))
      throw new Error('CAS must be outside the workspace');
    const files: Record<string, string> = Object.create(null);
    const skipped: WorkspaceManifest['skipped'] = [];
    const walk = async (dir: string, prefix: string, inherited: IgnoreRule[]) => {
      const entries = await fs.readdir(dir, { withFileTypes: true });
      let rules = inherited;
      if (entries.some(e => e.isFile() && e.name === '.gitignore')) {
        try {
          const bytes = await readWorkspace(await workspacePath(real, prefix + '.gitignore'));
          rules = inherited.concat(ignoreRules(prefix, bytes.toString('utf8')));
        } catch (error) {
          skipped.push({ path: prefix + '.gitignore', reason: String(error) });
        }
      }
      // Bound open files and avoid multiplying concurrency at nested directory levels.
      const visit = async (entry: (typeof entries)[number]) => {
        const rel = prefix + entry.name;
        let excluded = false;
        for (const match of rules) excluded = match(rel, entry.isDirectory()) ?? excluded;
        // Do not ignore dependency lockfiles such as yarn.lock or Cargo.lock.
        const transient = /^(?:~\$|\.#)|^\.~lock\..*#$|^index\.lock$|\.tmp\.lock$/.test(entry.name);
        if (IGNORED_DIRS.has(entry.name.toLowerCase()) || entry.name === '.harness-tmp' ||
            (entry.isFile() && transient) || (excluded && entry.name !== '.gitignore')) {
          skipped.push({ path: rel, reason: 'excluded' });
          return;
        }
        try {
          const file = await workspacePath(real, rel);
          if (entry.isDirectory()) {
            if (!path.relative(store, file)) throw new Error('CAS inside workspace');
            await walk(file, rel + '/', rules);
          } else if (entry.isFile()) {
            const fingerprint = await this.stamp(file);
            const cached = this.index.get(file);
            if (
              !fresh &&
              cached?.fingerprint === fingerprint &&
              (await this.stamp(this.object(cached.hash)).catch(() => null)) === cached.objectStamp
            ) {
              this.index.delete(file);
              this.index.set(file, cached);
              files[rel] = cached.hash;
              return;
            }
            const buf = await readWorkspace(file);
            if (fingerprint !== (await this.stamp(file))) throw new Error('changed during capture');
            const hash = await this.put(buf);
            files[rel] = hash;
            this.index.delete(file);
            this.index.set(file, { fingerprint, hash, objectStamp: await this.stamp(this.object(hash)) });
            if (this.cacheEntries !== undefined) this.evict(this.cacheEntries);
          } else throw new Error('unsupported entry');
        } catch (err) {
          skipped.push({ path: rel, reason: String(err) });
        }
      };
      for (const entry of entries) if (entry.isDirectory()) await visit(entry);
      const leaves = entries.filter(e => !e.isDirectory());
      for (let i = 0; i < leaves.length; i += ioWidth) {
        await Promise.all(leaves.slice(i, i + ioWidth).map(visit));
      }
    };
    await walk(real, '', []);
    // Default working set is the current manifest. Evict least recently used paths first.
    this.evict(this.cacheEntries ?? Object.keys(files).length);
    skipped.sort((a, b) => a.path.localeCompare(b.path));
    return {
      files,
      skipped,
      captureStatus: skipped.some((s) => s.reason !== 'excluded') ? 'partial' : 'complete',
      workspaceTreeHash: manifestHash(files),
    };
  }

  // Only the caller's recorded postimage may be replaced. Preserve concurrent edits.
  async apply(root: string, expected: WorkspaceManifest, target: WorkspaceManifest) {
    for (const m of [expected, target]) {
      if (m.captureStatus !== 'complete' || m.workspaceTreeHash !== manifestHash(m.files))
        throw new Error('Incomplete or corrupt manifest');
    }
    const before = await this.capture(root, true);
    if (before.captureStatus !== 'complete' || before.workspaceTreeHash !== expected.workspaceTreeHash)
      throw new Error('Workspace conflict: external changes');
    const changes = [...new Set([...Object.keys(expected.files), ...Object.keys(target.files)])].filter(
      (p) => expected.files[p] !== target.files[p],
    );
    const checked = new Set<string>();
    for (let i = 0; i < changes.length; i += ioWidth) {
      const checks = await Promise.allSettled(changes.slice(i, i + ioWidth).map(async p => {
        await workspacePath(root, p);
        const hash = target.files[p];
        if (hash && !checked.has(hash)) {
          checked.add(hash);
          await this.get(hash);
        }
      }));
      const error = checks.find(r => r.status === 'rejected');
      if (error) throw error.reason;
    }
    const applied: string[] = [];
    const replace = async (p: string, from?: string, to?: string) => {
      const file = await workspacePath(root, p);
      const data = to ? await this.get(to) : undefined;
      await fs.mkdir(path.dirname(file), { recursive: true });
      await replaceWorkspaceFile(file, data, from);
    };
    try {
      // Batch only independent new siblings. Drain all writes before rollback.
      for (let i = 0; i < changes.length;) {
        const first = changes[i++];
        const batch = [first];
        if (!expected.files[first]) {
          while (batch.length < ioWidth && i < changes.length) {
            const p = changes[i];
            if (expected.files[p] || path.dirname(p) !== path.dirname(first) ||
                batch.some(b => b.toLowerCase() === p.toLowerCase())) break;
            batch.push(p);
            i++;
          }
        }
        const settled = await Promise.allSettled(batch.map(async p => {
          await replace(p, expected.files[p], target.files[p]);
          applied.push(p);
        }));
        const failed = settled.find(r => r.status === 'rejected');
        if (failed) throw failed.reason;
      }
      const after = await this.capture(root, true);
      if (after.captureStatus !== 'complete' || after.workspaceTreeHash !== target.workspaceTreeHash)
        throw new Error('Workspace verification failed');
      return { verified: true, actualTreeHash: after.workspaceTreeHash };
    } catch (e) {
      const errors: unknown[] = [];
      for (const p of applied.reverse()) {
        try {
          await replace(p, target.files[p], expected.files[p]);
        } catch (err) {
          errors.push(err);
        }
      }
      if (errors.length)
        throw new AggregateError([e, ...errors], 'Incomplete rollback, reconciliation required');
      throw e;
    }
  }
}

// Set once at process startup to an application-owned persistent directory.
let defaultCAS: WorkspaceCAS | undefined;
export function workspaceCAS() {
  const base = process.env.VITEST
    ? tmpdir()
    : process.env.LOCALAPPDATA || process.env.XDG_DATA_HOME || path.join(homedir(), '.local', 'share');
  const dir = process.env.O_AGENT_CAS_DIR ?? path.join(base, 'o-agent', 'cas-v1');
  if (defaultCAS?.dir !== dir) defaultCAS = new WorkspaceCAS(dir);
  return defaultCAS;
}
