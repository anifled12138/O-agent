import { promises as fs } from 'node:fs';
import { replaceWorkspaceFile } from '@harness/kernel';
import { canonicalJSON, sha256Hex, type EffectRecord } from '@harness/protocol';
import { workspaceCAS, workspacePath, manifestHash, type WorkspaceManifest } from './cas.js';

export async function captureWorkspaceSnapshot(root: string, portable = false, verified?: WorkspaceManifest) {
  const cas = workspaceCAS();
  const manifest = verified ?? await cas.capture(root);
  const workspaceSnapshot: Record<string, string> = Object.create(null);
  for (const [p, hash] of Object.entries(manifest.files)) {
    workspaceSnapshot[p] = portable ? (await cas.get(hash)).toString('base64') : 'cas:' + hash;
  }
  // The legacy checkpoint column only stores the map. Preserve incomplete status on round trip.
  if (manifest.captureStatus === 'partial') workspaceSnapshot[''] = JSON.stringify(manifest.skipped);
  // Persist the exclusions too: an excluded file is never proof of absence.
  const snapshotId = await cas.put(Buffer.from(canonicalJSON(manifest)));
  return { ...manifest, workspaceSnapshot, manifest, snapshotId };
}

export async function restoreWorkspaceSnapshot(
  root: string,
  snapshot: Record<string, string>,
  expectedTreeHash?: string,
  postimage?: WorkspaceManifest,
) {
  if (Object.hasOwn(snapshot, '')) throw new Error('Incomplete workspace snapshot');
  await fs.mkdir(root, { recursive: true });
  const cas = workspaceCAS();
  const files: Record<string, string> = Object.create(null);
  for (const [p, v] of Object.entries(snapshot)) {
    await workspacePath(root, p);
    if (v.startsWith('cas:')) {
      files[p] = v.slice(4);
      await cas.get(files[p]);
    } else {
      const data = Buffer.from(v, 'base64');
      if (data.toString('base64') !== v) throw new Error('Malformed snapshot data');
      files[p] = await cas.put(data);
    }
  }
  const target: WorkspaceManifest = {
    files,
    skipped: [],
    captureStatus: 'complete',
    workspaceTreeHash: manifestHash(files),
  };
  if (expectedTreeHash && target.workspaceTreeHash !== expectedTreeHash)
    throw new Error('Snapshot digest mismatch');
  // Without an independently recorded postimage only a new workspace or a no-op is safe.
  const current = postimage ?? (await cas.capture(root));
  if (
    !postimage &&
    Object.keys(current.files).length &&
    current.workspaceTreeHash !== target.workspaceTreeHash
  )
    throw new Error('Workspace conflict: missing recorded postimage');
  return cas.apply(root, current, target);
}

/**
 * Executes LIFO reverse compensation for a single compensatable EffectRecord.
 */
export async function compensateEffect(
  workspaceDir: string,
  effect: EffectRecord,
  expectedDigest?: string,
): Promise<{ ok: boolean; error?: string }> {
  const comp = effect.compensation;
  if (
    effect.effectClass !== 'compensatable' ||
    comp?.kind !== 'fs_restore' ||
    !comp.targetPath ||
    !expectedDigest
  )
    return { ok: false, error: 'Missing compensatable file postimage' };
  try {
    const file = await workspacePath(workspaceDir, comp.targetPath);
    const bytes =
      comp.previousContentBase64 == null ? undefined : Buffer.from(comp.previousContentBase64, 'base64');
    if (bytes && comp.previousDigest && 'sha256:' + sha256Hex(bytes) !== comp.previousDigest)
      throw new Error('Invalid compensation bytes');
    await replaceWorkspaceFile(file, bytes, expectedDigest.replace(/^sha256:/, ''));
    return { ok: true };
  } catch (e) {
    return { ok: false, error: String(e) };
  }
}
