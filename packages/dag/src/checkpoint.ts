import { promises as fs } from 'node:fs';
import path from 'node:path';
import { computeDigest, sha256Hex, type EffectRecord } from '@harness/protocol';

const IGNORED_DIRS = new Set([
  '.git',
  'node_modules',
  'dist',
  'build',
  'release',
  '.next',
  '.cache',
  '.venv',
  '__pycache__',
  '.harness-tmp',
  '.o-attachments',
]);
const MAX_SNAPSHOT_FILE_BYTES = 2 * 1024 * 1024;
const MAX_SNAPSHOT_TOTAL_BYTES = 20 * 1024 * 1024;
const MAX_SNAPSHOT_FILES = 500;

function isWithinRoot(root: string, candidate: string): boolean {
  const r = process.platform === 'win32' ? root.toLowerCase() : root;
  const c = process.platform === 'win32' ? candidate.toLowerCase() : candidate;
  const prefix = r.endsWith(path.sep) ? r : r + path.sep;
  return c === r || c.startsWith(prefix);
}

async function resolveContainedSnapshotPath(root: string, rel: string): Promise<string> {
  if (!rel || path.isAbsolute(rel) || rel.includes('\0')) {
    throw new Error(`快照文件路径非法: "${rel}"`);
  }
  const realRoot = await fs.realpath(root).catch(() => root);
  const abs = path.resolve(realRoot, rel);
  if (!isWithinRoot(realRoot, abs)) {
    throw new Error(`快照路径越界被拒绝: "${rel}"`);
  }
  const parent = path.dirname(abs);
  const realParent = await fs.realpath(parent).catch(() => null);
  if (realParent && !isWithinRoot(realRoot, realParent)) {
    throw new Error(`快照符号链接越界被拒绝: "${rel}"`);
  }
  return abs;
}

/**
 * Recursively captures a content-addressed snapshot of the task workspace (bounded to prevent SQLite bloat).
 */
export async function captureWorkspaceSnapshot(workspaceDir: string): Promise<{
  workspaceTreeHash: string;
  workspaceSnapshot: Record<string, string>;
}> {
  const snapshot: Record<string, string> = {};
  const root = path.resolve(workspaceDir);
  let totalBytes = 0;
  let fileCount = 0;

  async function walk(current: string) {
    if (fileCount >= MAX_SNAPSHOT_FILES || totalBytes >= MAX_SNAPSHOT_TOTAL_BYTES) return;
    const entries = await fs.readdir(current, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (fileCount >= MAX_SNAPSHOT_FILES || totalBytes >= MAX_SNAPSHOT_TOTAL_BYTES) break;
      if (IGNORED_DIRS.has(entry.name)) continue;
      if (entry.isSymbolicLink()) continue;
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        await walk(full);
      } else if (entry.isFile()) {
        const stat = await fs.stat(full).catch(() => null);
        if (!stat) continue;
        if (stat.size <= MAX_SNAPSHOT_FILE_BYTES && totalBytes + stat.size <= MAX_SNAPSHOT_TOTAL_BYTES) {
          const buf = await fs.readFile(full);
          const rel = path.relative(root, full).split(path.sep).join('/');
          snapshot[rel] = buf.toString('base64');
          totalBytes += stat.size;
          fileCount += 1;
        }
      }
    }
  }

  await fs.mkdir(root, { recursive: true });
  await walk(root);

  const fileDigests: Record<string, string> = {};
  for (const rel of Object.keys(snapshot).sort()) {
    fileDigests[rel] = sha256Hex(Buffer.from(snapshot[rel], 'base64'));
  }
  return {
    workspaceTreeHash: computeDigest(fileDigests),
    workspaceSnapshot: snapshot,
  };
}

/**
 * Restores a workspace directory to an exact Checkpoint snapshot and verifies the resulting tree hash.
 */
export async function restoreWorkspaceSnapshot(
  workspaceDir: string,
  targetSnapshot: Record<string, string>,
  expectedTreeHash?: string,
): Promise<{ verified: boolean; actualTreeHash: string }> {
  const root = path.resolve(workspaceDir);
  const current = await captureWorkspaceSnapshot(root);

  // Remove files created after checkpoint
  for (const rel of Object.keys(current.workspaceSnapshot)) {
    if (!(rel in targetSnapshot)) {
      const abs = await resolveContainedSnapshotPath(root, rel);
      await fs.rm(abs, { force: true });
    }
  }

  // Restore modified or deleted files (strictly contained inside workspaceDir)
  for (const [rel, b64] of Object.entries(targetSnapshot)) {
    const abs = await resolveContainedSnapshotPath(root, rel);
    await fs.mkdir(path.dirname(abs), { recursive: true });
    await fs.writeFile(abs, Buffer.from(b64, 'base64'));
  }

  const after = await captureWorkspaceSnapshot(root);
  const verified = expectedTreeHash ? after.workspaceTreeHash === expectedTreeHash : true;
  return { verified, actualTreeHash: after.workspaceTreeHash };
}

/**
 * Executes LIFO reverse compensation for a single compensatable EffectRecord.
 */
export async function compensateEffect(
  workspaceDir: string,
  effect: EffectRecord,
): Promise<{ ok: boolean; error?: string }> {
  if (effect.effectClass !== 'compensatable' || !effect.compensation) {
    return { ok: false, error: `Effect ${effect.id} is not compensatable` };
  }
  const comp = effect.compensation;
  if (comp.kind === 'fs_restore' && comp.targetPath) {
    const abs = path.resolve(workspaceDir, comp.targetPath);
    const root = path.resolve(workspaceDir);
    if (!abs.startsWith(root + path.sep) && abs !== root) {
      return { ok: false, error: `Compensation target escapes workspace: ${comp.targetPath}` };
    }
    try {
      if (comp.previousContentBase64 === null || comp.previousContentBase64 === undefined) {
        await fs.rm(abs, { force: true });
      } else {
        const buf = Buffer.from(comp.previousContentBase64, 'base64');
        await fs.mkdir(path.dirname(abs), { recursive: true });
        await fs.writeFile(abs, buf);
        if (comp.previousDigest) {
          const actual = `sha256:${sha256Hex(await fs.readFile(abs))}`;
          if (actual !== comp.previousDigest) {
            return { ok: false, error: `Post-compensation digest mismatch for ${comp.targetPath}` };
          }
        }
      }
      return { ok: true };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }
  return { ok: false, error: `Unsupported compensation kind: ${comp.kind}` };
}
