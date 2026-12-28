import { promises as fs } from 'node:fs';
import path from 'node:path';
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

export class WorkspaceCAS {
  private readonly index = new Map<string, { fingerprint: string; hash: string; objectStamp: string }>();
  constructor(readonly dir: string) {}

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

  async capture(root: string, fresh = false): Promise<WorkspaceManifest> {
    await fs.mkdir(root, { recursive: true });
    const real = await fs.realpath(root);
    const relStore = path.relative(real, path.resolve(this.dir));
    if (!relStore || (!path.isAbsolute(relStore) && relStore.split(path.sep)[0] !== '..'))
      throw new Error('CAS must be outside the workspace');
    const files: Record<string, string> = Object.create(null);
    const skipped: WorkspaceManifest['skipped'] = [];
    const walk = async (dir: string, prefix: string) => {
      const entries = await fs.readdir(dir, { withFileTypes: true });
      // Bound open files and avoid multiplying concurrency at nested directory levels.
      const visit = async (entry: (typeof entries)[number]) => {
        const rel = prefix + entry.name;
        if (IGNORED_DIRS.has(entry.name.toLowerCase()) || entry.name === '.harness-tmp') {
          skipped.push({ path: rel, reason: 'excluded' });
          return;
        }
        try {
          const file = await workspacePath(real, rel);
          if (entry.isDirectory()) {
            if (path.resolve(this.dir) === file) throw new Error('CAS inside workspace');
            await walk(file, rel + '/');
          } else if (entry.isFile()) {
            const fingerprint = await this.stamp(file);
            const cached = this.index.get(file);
            if (
              !fresh &&
              cached?.fingerprint === fingerprint &&
              (await this.stamp(this.object(cached.hash)).catch(() => null)) === cached.objectStamp
            ) {
              files[rel] = cached.hash;
              return;
            }
            const buf = await fs.readFile(file);
            if (fingerprint !== (await this.stamp(file))) throw new Error('changed during capture');
            const hash = await this.put(buf);
            files[rel] = hash;
            if (this.index.size >= 100000) this.index.clear();
            this.index.set(file, { fingerprint, hash, objectStamp: await this.stamp(this.object(hash)) });
          } else throw new Error('unsupported entry');
        } catch (err) {
          skipped.push({ path: rel, reason: String(err) });
        }
      };
      for (const entry of entries) if (entry.isDirectory()) await visit(entry);
      const leaves = entries.filter(e => !e.isDirectory());
      for (let i = 0; i < leaves.length; i += 4) {
        await Promise.all(leaves.slice(i, i + 4).map(visit));
      }
    };
    await walk(real, '');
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
    for (let i = 0; i < changes.length; i += 4) {
      const checks = await Promise.allSettled(changes.slice(i, i + 4).map(async p => {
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
          while (batch.length < 4 && i < changes.length) {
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
