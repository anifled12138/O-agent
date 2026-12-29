import { chmod, lstat, mkdir, readFile, rmdir } from 'node:fs/promises';
import path from 'node:path';
import { replaceWorkspaceFile } from '@harness/kernel';
import { sha256Hex } from '@harness/protocol';

interface Image {
  bytes: Buffer;
  mode: number;
  mtimeMs: number;
}

export interface Change {
  file: string;
  before?: Image;
  after?: Image;
}

async function inspect(file: string) {
  try {
    return await lstat(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    return undefined;
  }
}

async function readImage(file: string): Promise<Image | undefined> {
  const stat = await inspect(file);
  if (!stat) return undefined;
  if (!stat.isFile()) throw new Error('Expected a regular file: ' + file);
  return { bytes: await readFile(file), mode: stat.mode & 0o777, mtimeMs: stat.mtimeMs };
}

async function target(root: string, relPath: string) {
  const parts = relPath.split('/');
  let file = root;
  for (const part of parts) {
    if (!part || part === '.' || part === '..' || /^\.git[ .]*$/i.test(part) || /[\\:]/.test(part))
      throw new Error('Unsafe merge path: ' + relPath);
    file = path.join(file, part);
    if ((await inspect(file))?.isSymbolicLink()) throw new Error('Symlink in merge path: ' + relPath);
  }
  return file;
}

export async function snapshot(root: string, dir: string, relPath: string): Promise<Change> {
  const file = await target(root, relPath);
  const before = await readImage(file);
  const after = await readImage(await target(dir, relPath));
  if (!before && !after) throw new Error('Missing merge target: ' + relPath);
  // Git only tracks the executable bit. Preserve other parent permissions.
  if (before && after) after.mode = (before.mode & ~0o111) | (after.mode & 0o111);
  return { file, before, after };
}

function matches(actual?: Image, expected?: Image) {
  if (!actual || !expected) return actual === expected;
  return actual.mode === expected.mode && actual.bytes.equals(expected.bytes);
}

async function verify(file: string, expected?: Image) {
  if (!matches(await readImage(file), expected)) throw new Error('Merge read-back failed: ' + file);
}

async function ensureDirectory(dir: string, created: string[]) {
  const stat = await inspect(dir);
  if (stat?.isDirectory()) return;
  const parent = path.dirname(dir);
  if (stat || dir === parent) throw new Error('Invalid merge directory: ' + dir);
  await ensureDirectory(parent, created);
  await mkdir(dir);
  created.push(dir);
}

// Apply the checked postimages, not the lossy review text. The kernel uses an
// exclusive link for creates and checks the old digest before replacing files.
export async function applyTransaction(changes: Change[], signal?: AbortSignal) {
  const touched: Change[] = [];
  const created: string[] = [];
  try {
    for (const change of changes) {
      signal?.throwIfAborted();
      const { file, before, after } = change;
      if (!before) await ensureDirectory(path.dirname(file), created);
      // The replacement may already be visible if removing a backup or staging
      // link throws. Keep this entry in the undo log until read-back proves otherwise.
      touched.push(change);
      try {
        await replaceWorkspaceFile(file, after?.bytes, before && sha256Hex(before.bytes), before?.mtimeMs);
      } catch (error) {
        // An exclusive create collision belongs to the other writer.
        if (!before && (error as NodeJS.ErrnoException).code === 'EEXIST') touched.pop();
        throw error;
      }
      if (after && process.platform !== 'win32') await chmod(file, after.mode);
    }
    for (const { file, after } of changes) await verify(file, after);
    signal?.throwIfAborted();
  } catch (error) {
    const failures: string[] = [];
    for (const { file, before, after } of touched.reverse()) {
      try {
        if (matches(await readImage(file), before)) continue;
        await replaceWorkspaceFile(file, before?.bytes, after && sha256Hex(after.bytes));
        if (before && process.platform !== 'win32') await chmod(file, before.mode);
        await verify(file, before);
      } catch (failure) {
        failures.push(String(failure));
      }
    }
    for (const dir of created.reverse()) {
      try { await rmdir(dir); } catch (failure) { failures.push(String(failure)); }
    }
    if (failures.length) throw new Error(String(error) + ' / rollback failed: ' + failures.join(', '));
    throw error;
  }
}
