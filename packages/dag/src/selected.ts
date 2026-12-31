import { promises as fs } from 'node:fs';
import { dirname } from 'node:path';
import { replaceWorkspaceFile } from '@harness/kernel';
import { sha256Hex } from '@harness/protocol';
import { manifestHash, workspaceCAS, workspacePath, type WorkspaceManifest } from './cas.js';

interface Selection {
  root: string;
  targetSnapshotId: string;
  includePaths: string[];
  baseline?: WorkspaceManifest;
  preserveUntouched?: true;
  force?: boolean;
}

function digest(m: WorkspaceManifest, path: string) {
  if (m.skipped.some(s => path === s.path || path.startsWith(s.path + '/')))
    throw new Error('Unobserved snapshot path: ' + path);
  return Object.hasOwn(m.files, path) ? m.files[path] : undefined;
}

// preservedCount counts unselected target entries. Never scan or hash unrelated live files.
export async function rollbackSelectedPaths(options: Selection) {
  const { baseline, targetSnapshotId, force } = options;
  const root = await fs.realpath(options.root);
  const cas = workspaceCAS();
  const target: WorkspaceManifest = JSON.parse((await cas.get(targetSnapshotId)).toString());
  for (const m of [target, baseline]) {
    if (m && (m.captureStatus !== 'complete' || m.workspaceTreeHash !== manifestHash(m.files)))
      throw new Error('Incomplete or corrupt manifest');
  }
  const paths = new Set([...options.includePaths].sort());
  if (process.platform === 'win32') {
    // A case alias must never turn a tracked or excluded file into an apparent addition.
    const names = new Map([...paths].map(p => [p.toLowerCase(), p]));
    if (names.size !== paths.size) throw new Error('Ambiguous Windows selection');
    for (const m of [target, baseline]) {
      if (!m) continue;
      for (const p of Object.keys(m.files)) {
        const selected = names.get(p.toLowerCase());
        if (selected && selected !== p) throw new Error('Snapshot path case mismatch: ' + p);
      }
      for (const { path } of m.skipped) {
        const excluded = path.toLowerCase();
        for (const p of names.keys()) {
          if (p === excluded || p.startsWith(excluded + '/')) throw new Error('Unobserved snapshot path: ' + path);
        }
      }
    }
  }
  const preservedCount = Object.keys(target.files).filter(p => !paths.has(p)).length;
  const changes: { path: string; from?: string; to?: string }[] = [];
  const conflicts: string[] = [];
  const verifiedDigests: Record<string, string | null> = Object.create(null);

  async function read(path: string) {
    const file = await workspacePath(root, path);
    try {
      if (!(await fs.lstat(file)).isFile()) throw new Error('Expected regular file: ' + path);
      return await fs.readFile(file);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
  const conflict = () => ({ ok: false, status: 'conflict' as const, conflicts, preservedCount,
    restoredPaths: [] as string[], removedPaths: [] as string[], verifiedDigests: {} });

  for (const path of paths) {
    const bytes = await read(path);
    const from = bytes && sha256Hex(bytes);
    const to = digest(target, path);
    if (from === to) continue;
    // Without a postimage only non-destructive creation is safe.
    if (force !== true && from !== (baseline && digest(baseline, path))) {
      conflicts.push(path);
      continue;
    }
    if (to !== undefined) await cas.get(to);
    if (bytes) await cas.put(bytes);
    changes.push({ path, from, to });
  }
  if (conflicts.length) return conflict();

  async function replace(path: string, from?: string, to?: string) {
    const bytes = to === undefined ? undefined : await cas.get(to);
    if (bytes) await fs.mkdir(dirname(await workspacePath(root, path)), { recursive: true });
    await replaceWorkspaceFile(await workspacePath(root, path), bytes, from);
  }
  const applied: typeof changes = [];
  try {
    for (const change of changes) {
      try {
        await replace(change.path, change.from, change.to);
        applied.push(change);
      } catch (error) {
        if (String(error).includes('File conflict:') ||
            ['ENOENT', 'EEXIST'].includes((error as NodeJS.ErrnoException).code ?? '')) {
          const bytes = await read(change.path);
          if ((bytes && sha256Hex(bytes)) !== change.from) conflicts.push(change.path);
        }
        throw error;
      }
    }
    for (const path of paths) {
      const bytes = await read(path);
      const actual = bytes && sha256Hex(bytes);
      if (actual !== digest(target, path)) {
        conflicts.push(path);
        throw new Error('Readback conflict: ' + path);
      }
      verifiedDigests[path] = actual ?? null;
    }
  } catch (error) {
    const failures: unknown[] = [];
    for (const { path, from, to } of applied.reverse()) {
      try {
        const bytes = await read(path);
        if ((bytes && sha256Hex(bytes)) !== to) {
          if (!conflicts.includes(path)) conflicts.push(path);
          continue;
        }
        await replace(path, to, from);
        const restored = await read(path);
        if ((restored && sha256Hex(restored)) !== from) throw new Error('Compensation failed: ' + path);
      } catch (failure) { failures.push(failure); }
    }
    if (failures.length) throw new AggregateError([error, ...failures], 'Incomplete rollback');
    if (conflicts.length) return conflict();
    throw error;
  }
  return { ok: true, status: 'restored' as const, preservedCount, conflicts, verifiedDigests,
    restoredPaths: changes.filter(c => c.to).map(c => c.path),
    removedPaths: changes.filter(c => !c.to).map(c => c.path) };
}
