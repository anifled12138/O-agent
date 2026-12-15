import { promises as fs } from 'node:fs';
import path from 'node:path';
import { computeDigest, sha256Hex, type EffectRecord } from '@harness/protocol';

const IGNORED_DIRS = new Set(['.git', 'node_modules', '.harness-tmp']);

/**
 * Recursively captures a content-addressed snapshot of the task workspace.
 */
export async function captureWorkspaceSnapshot(workspaceDir: string): Promise<{
  workspaceTreeHash: string;
  workspaceSnapshot: Record<string, string>;
}> {
  const snapshot: Record<string, string> = {};
  const root = path.resolve(workspaceDir);

  async function walk(current: string) {
    const entries = await fs.readdir(current, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (IGNORED_DIRS.has(entry.name)) continue;
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        await walk(full);
      } else if (entry.isFile()) {
        const stat = await fs.stat(full);
        if (stat.size <= 2 * 1024 * 1024) {
          const buf = await fs.readFile(full);
          const rel = path.relative(root, full).split(path.sep).join('/');
          snapshot[rel] = buf.toString('base64');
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
      await fs.rm(path.join(root, rel), { force: true });
    }
  }

  // Restore modified or deleted files
  for (const [rel, b64] of Object.entries(targetSnapshot)) {
    const abs = path.join(root, rel);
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
