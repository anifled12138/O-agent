import { randomUUID } from 'node:crypto';
import { sha256Hex } from '@harness/protocol';

/** Stage new bytes first. Use exclusive links so a concurrent creator always wins. */
export async function replaceWorkspaceFile(
  file: string,
  data: Buffer | undefined,
  expected?: string,
  mtimeMs?: number,
) {
  const suffix = '.' + randomUUID();
  const backup = file + suffix + '.bak';
  const stage = file + suffix + '.tmp';
  const stat = expected ? await fs.stat(file) : undefined;
  if (mtimeMs !== undefined && stat?.mtimeMs !== mtimeMs) throw new Error('File conflict: ' + file);
  if (data) await fs.writeFile(stage, data, { flag: 'wx', flush: true, mode: stat?.mode ?? 0o600 });
  try {
    if (expected) await fs.rename(file, backup);
    try {
      if (
        expected &&
        (sha256Hex(await fs.readFile(backup)) !== expected ||
          (await fs.stat(backup)).mtimeMs !== stat?.mtimeMs)
      )
        throw new Error('File conflict: ' + file);
      if (data) await fs.link(stage, file);
    } catch (err) {
      if (expected) {
        try {
          await fs.link(backup, file);
        } catch (conflict) {
          throw new AggregateError([err, conflict], 'Concurrent write, original retained at ' + backup);
        }
        await fs.unlink(backup);
      }
      throw err;
    }
    if (expected) await fs.unlink(backup);
  } finally {
    if (data) await fs.unlink(stage);
  }
}
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { computeDigest, type CapabilityContract } from '@harness/protocol';

export const IGNORED_DIRS = new Set([
  '.git',
  '.o-artifacts',
  'node_modules',
  'dist',
  'build',
  'release',
  '.next',
  '.cache',
  '.venv',
  '__pycache__',
  '.o-attachments',
]);

function isContainedPath(root: string, candidate: string): boolean {
  const normRoot = process.platform === 'win32' ? root.toLowerCase() : root;
  const normCandidate = process.platform === 'win32' ? candidate.toLowerCase() : candidate;
  const rootWithSep = normRoot.endsWith(path.sep) ? normRoot : normRoot + path.sep;
  return normCandidate === normRoot || normCandidate.startsWith(rootWithSep);
}

export function safeResolve(workspaceDir: string, relativePath: string): string {
  const resolvedRoot = path.resolve(workspaceDir);
  const resolvedTarget = path.resolve(resolvedRoot, relativePath || '.');
  if (!isContainedPath(resolvedRoot, resolvedTarget)) {
    throw new Error(`路径越界被拒绝: "${relativePath}" 超出当前工作区`);
  }
  return resolvedTarget;
}

/**
 * Symlink-safe workspace path resolver:
 * Verifies both lexical containment and `fs.realpath` containment (walking up to the deepest
 * existing ancestor for files not yet created), preventing symlink traversal escapes.
 */
export async function safeResolveReal(workspaceDir: string, relativePath: string): Promise<string> {
  const lexicalTarget = safeResolve(workspaceDir, relativePath);
  const resolvedRoot = path.resolve(workspaceDir);
  const realRoot = await fs.realpath(resolvedRoot).catch(() => resolvedRoot);

  // Walk up from lexicalTarget until an existing path is found, then re-append the non-existent tail
  const missingTail: string[] = [];
  let cursor = lexicalTarget;
  let realAnchor: string | null = null;
  while (true) {
    try {
      realAnchor = await fs.realpath(cursor);
      break;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
      const entry = await fs.lstat(cursor).catch((e) => {
        if (e.code !== 'ENOENT') throw e;
      });
      if (entry?.isSymbolicLink()) throw new Error('Dangling symlink blocked');
      const parent = path.dirname(cursor);
      if (parent === cursor) break;
      missingTail.unshift(path.basename(cursor));
      cursor = parent;
    }
  }
  const realTarget = realAnchor ? path.join(realAnchor, ...missingTail) : lexicalTarget;
  if (!isContainedPath(realRoot, realTarget)) {
    throw new Error(`符号链接越界被拒绝: "${relativePath}" 指向当前工作区之外`);
  }
  return realTarget;
}

export function makeCoreContract(params: {
  id: string;
  name: string;
  pluginId: string;
  effectClass: CapabilityContract['effectClass'];
  exposure?: CapabilityContract['exposure'];
  description: string;
  inputSchema: CapabilityContract['inputSchema'];
  tags?: string[];
  timeoutMs?: number;
}): CapabilityContract {
  const now = new Date().toISOString();
  const base = {
    id: params.id,
    name: params.name,
    version: '2.1.0',
    tier: 'BUILTIN' as const,
    ...(params.exposure ? { exposure: params.exposure } : {}),
    runtimeScope: 'portable' as const,
    effectClass: params.effectClass,
    description: params.description,
    tags: params.tags ?? ['core', params.pluginId],
    inputSchema: params.inputSchema,
    outputSchema: { type: 'object' as const },
    permissions: {
      fsReadPaths: ['.'],
      fsWritePaths: params.effectClass === 'read_only' ? [] : ['.'],
      netHttpsHosts: [],
      secretNames: [],
      trustedCommands: [],
      maxMemoryMb: 256,
      timeoutMs: params.timeoutMs ?? 30000,
    },
    status: 'active' as const,
    evidenceCount: 0,
    createdAt: now,
    updatedAt: now,
  };
  return { ...base, digest: computeDigest({ id: params.id, name: params.name, version: base.version }) };
}

export interface DiffLine {
  type: 'context' | 'add' | 'remove';
  oldLine?: number;
  newLine?: number;
  text: string;
}

export interface StructuredDiff {
  path: string;
  added: number;
  removed: number;
  truncated: boolean;
  lines: DiffLine[];
}

/**
 * Lightweight, zero-dependency line diff generator (LCS for small/medium files, prefix/suffix fallback for huge files).
 */
export function computeStructuredDiff(
  filePath: string,
  before: string,
  after: string,
  maxLines = 120,
): StructuredDiff {
  const oldLines = before === '' ? [] : before.split(/\r?\n/);
  const newLines = after === '' ? [] : after.split(/\r?\n/);

  // Trim common prefix and suffix first so large files with small edits stay O(N)
  let prefix = 0;
  while (prefix < oldLines.length && prefix < newLines.length && oldLines[prefix] === newLines[prefix]) {
    prefix++;
  }
  let suffix = 0;
  while (
    suffix < oldLines.length - prefix &&
    suffix < newLines.length - prefix &&
    oldLines[oldLines.length - 1 - suffix] === newLines[newLines.length - 1 - suffix]
  ) {
    suffix++;
  }

  const midOld = oldLines.slice(prefix, oldLines.length - suffix);
  const midNew = newLines.slice(prefix, newLines.length - suffix);

  const raw: DiffLine[] = [];
  const contextStart = Math.max(0, prefix - 2);
  for (let i = contextStart; i < prefix; i++) {
    raw.push({ type: 'context', oldLine: i + 1, newLine: i + 1, text: oldLines[i] });
  }

  let added = 0;
  let removed = 0;

  if (midOld.length * midNew.length <= 250_000) {
    // Classic LCS on changed middle slice
    const m = midOld.length;
    const n = midNew.length;
    const dp: Uint32Array[] = Array.from({ length: m + 1 }, () => new Uint32Array(n + 1));
    for (let i = m - 1; i >= 0; i--) {
      for (let j = n - 1; j >= 0; j--) {
        dp[i][j] = midOld[i] === midNew[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
      }
    }
    let i = 0;
    let j = 0;
    while (i < m && j < n) {
      if (midOld[i] === midNew[j]) {
        raw.push({ type: 'context', oldLine: prefix + i + 1, newLine: prefix + j + 1, text: midOld[i] });
        i++;
        j++;
      } else if (dp[i + 1][j] >= dp[i][j + 1]) {
        raw.push({ type: 'remove', oldLine: prefix + i + 1, text: midOld[i] });
        removed++;
        i++;
      } else {
        raw.push({ type: 'add', newLine: prefix + j + 1, text: midNew[j] });
        added++;
        j++;
      }
    }
    while (i < m) {
      raw.push({ type: 'remove', oldLine: prefix + i + 1, text: midOld[i] });
      removed++;
      i++;
    }
    while (j < n) {
      raw.push({ type: 'add', newLine: prefix + j + 1, text: midNew[j] });
      added++;
      j++;
    }
  } else {
    midOld.forEach((line, idx) => {
      raw.push({ type: 'remove', oldLine: prefix + idx + 1, text: line });
      removed++;
    });
    midNew.forEach((line, idx) => {
      raw.push({ type: 'add', newLine: prefix + idx + 1, text: line });
      added++;
    });
  }

  const tailCount = Math.min(2, suffix);
  for (let k = 0; k < tailCount; k++) {
    const oi = oldLines.length - suffix + k;
    const ni = newLines.length - suffix + k;
    raw.push({ type: 'context', oldLine: oi + 1, newLine: ni + 1, text: oldLines[oi] });
  }

  const truncated = raw.length > maxLines;
  return {
    path: filePath,
    added,
    removed,
    truncated,
    lines: truncated ? raw.slice(0, maxLines) : raw,
  };
}
