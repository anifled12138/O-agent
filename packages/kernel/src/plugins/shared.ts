import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, promises as fs } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import path from 'node:path';
import { computeDigest, sha256Hex, type CapabilityContract } from '@harness/protocol';
import type { CapabilityExecutionContext } from '../microkernel.js';

// Mirrors the runtime's toolInlineChars() fallback when invoked without model metadata.
// Only previews use this threshold. Full results remain available via artifactOutput.
export function inlineBudget(ctx: Pick<CapabilityExecutionContext, 'maxInlineChars'>) {
  return ctx.maxInlineChars ?? 12_000;
}

export function previewRows<T>(rows: T[], budget: number, requested = Infinity) {
  const items: T[] = [];
  for (const row of rows) {
    budget -= JSON.stringify(row).length + 1;
    if (items.length >= requested || (items.length && budget < 0)) break;
    items.push(row);
  }
  const truncated = items.length < rows.length || budget < 0;
  return { items, truncated, artifactOutput: truncated ? JSON.stringify(rows, null, 2) : undefined };
}

// Keep the built-in contract and Windows transient sharing-violation retry deadline in sync.
export const coreTimeoutMs = 30_000;
export const coreMemoryMb = 256; // Existing built-in manifest heap policy.

export async function replaceWorkspaceFile(file: string, data: Buffer | undefined, expected?: string, mtimeMs?: number) {
  const stage = file + '.' + randomUUID() + '.tmp';
  const stat = expected ? await fs.stat(file) : undefined;
  if (mtimeMs !== undefined && stat?.mtimeMs !== mtimeMs) throw new Error('File conflict: ' + file);
  let staged = false;
  let failure: unknown;
  try {
    if (data) {
      const handle = await fs.open(stage, 'wx', stat?.mode ?? 0o600);
      staged = true;
      try {
        await handle.writeFile(data);
        await handle.sync();
      } finally {
        await handle.close();
      }
    }
    if (!expected) {
      // rename overwrites a concurrent creator. Preserve exclusive creation.
      if (!data) throw new Error('Deletion requires an expected digest');
      await fs.copyFile(stage, file, fs.constants.COPYFILE_EXCL);
      return;
    }
    const deadline = performance.now() + coreTimeoutMs;
    let backoff = 1;
    for (;;) {
      if (sha256Hex(await fs.readFile(file)) !== expected || (await fs.stat(file)).mtimeMs !== stat?.mtimeMs)
        throw new Error('File conflict: ' + file);
      try {
        if (data) await fs.rename(stage, file);
        else await fs.unlink(file);
        staged = false;
        return;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (process.platform !== 'win32' || (code !== 'EBUSY' && code !== 'EPERM')
          || performance.now() + backoff > deadline) throw error;
        await delay(backoff);
        backoff *= 2;
      }
    }
  } catch (error) {
    failure = error;
    throw error;
  } finally {
    if (staged) await fs.rm(stage, { force: true }).catch(error => {
      if (!failure) throw error;
      throw new AggregateError([failure, error], String(failure) + '; cleanup failed for ' + stage);
    });
  }
}

export class BinaryFileError extends Error {}

export function checkText(data: Buffer | string) {
  if (data.includes('\0')) throw new BinaryFileError('Binary file contains NUL');
  if (typeof data !== 'string') new TextDecoder('utf8', { fatal: true }).decode(data);
}

// Decode each byte exactly once and preserve the final empty line after LF.
// A callback keeps the scan synchronous per line even on very large logs.
export async function scanText(file: string, line: (value: string, number: number) => void, signal?: AbortSignal) {
  const hash = createHash('sha256');
  const decoder = new TextDecoder('utf8', { fatal: true, ignoreBOM: true });
  let rest = '', bytes = 0, totalLines = 0;
  for await (const chunk of createReadStream(file, { signal })) {
    hash.update(chunk);
    bytes += chunk.length;
    if (chunk.includes(0)) throw new BinaryFileError('Binary file contains NUL');
    const part = decoder.decode(chunk, { stream: true });
    let start = 0;
    for (let end = part.indexOf('\n'); end >= 0; end = part.indexOf('\n', start)) {
      const value = rest + part.slice(start, end);
      line(value.endsWith('\r') ? value.slice(0, -1) : value, ++totalLines);
      rest = '';
      start = end + 1;
    }
    rest += part.slice(start);
  }
  line(rest + decoder.decode(), ++totalLines);
  return { bytes, totalLines, digest: 'sha256:' + hash.digest('hex') };
}

export async function* walkWorkspace(start: string, signal?: AbortSignal,
  onError?: (file: string, error: unknown) => void) {
  const queue = [{ dir: start, depth: 1 }];
  const seen = new Set<string>();
  for (const { dir, depth } of queue) {
    signal?.throwIfAborted();
    let entries;
    try {
      const real = await fs.realpath(dir);
      const key = process.platform === 'win32' ? real.toLowerCase() : real;
      if (seen.has(key)) continue;
      seen.add(key);
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch (error) {
      if (!onError) throw error;
      onError(dir, error);
      continue;
    }
    for (const entry of entries) {
      if (IGNORED_DIRS.has(entry.name) || (!entry.isDirectory() && !entry.isFile())) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) queue.push({ dir: full, depth: depth + 1 });
      yield { full, depth, entry };
    }
  }
}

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

function filenameDistance(left: string, right: string) {
  const chars = Array.from(left);
  let row = Array.from({ length: chars.length + 1 }, (_, i) => i);
  for (const ch of right) {
    const next = [row[0] + 1];
    for (const [i, original] of chars.entries()) {
      next.push(Math.min(row[i + 1] + 1, next[i] + 1, row[i] + Number(original !== ch)));
    }
    row = next;
  }
  return row[chars.length];
}

async function siblingHints(workspaceDir: string, target: string) {
  // Even tools with outside access must keep discovery inside the canonical workspace.
  const root = await fs.realpath(workspaceDir);
  const parent = await fs.realpath(path.dirname(target));
  if (!isContainedPath(root, parent)) return [];
  const wanted = path.basename(target).toLowerCase();
  const { name, ext } = path.parse(wanted);
  const closest: { name: string; distance: number }[] = [];
  for await (const entry of await fs.opendir(parent)) {
    if (!entry.isFile()) continue;
    const candidate = entry.name.toLowerCase();
    const parsed = path.parse(candidate);
    const distance = filenameDistance(wanted, candidate);
    // One adjacent transposition costs two ordinary Levenshtein edits.
    if (distance > 2 && parsed.name !== name && !(ext && parsed.ext === ext)) continue;
    closest.push({ name: entry.name, distance });
    closest.sort((a, b) => a.distance - b.distance || a.name.localeCompare(b.name));
    // Five names keep the requested recovery hint readable on one line without flooding context.
    if (closest.length > 5) closest.pop();
  }
  return closest.map(item => JSON.stringify(item.name));
}

export async function statWithHints(workspaceDir: string, target: string) {
  try {
    return await fs.stat(target);
  } catch (error) {
    const missing = error as NodeJS.ErrnoException;
    if (missing.code !== 'ENOENT') throw error;
    // Optional, read-only discovery must preserve the original ENOENT even for inaccessible parents.
    const hints = await siblingHints(workspaceDir, target).catch(() => []);
    // Keep the first diagnostic line stable for failure-immunity matching across directory changes.
    if (hints.length) missing.message += '\nDid you mean ' + hints.join(', ') + '?';
    throw error;
  }
}

export function safeResolve(workspaceDir: string, relativePath: string): string {
  const resolvedRoot = path.resolve(workspaceDir);
  const resolvedTarget = path.resolve(resolvedRoot, relativePath || '.');
  if (!isContainedPath(resolvedRoot, resolvedTarget)) {
    throw new Error(`路径越界被拒绝: "${relativePath}" 超出当前工作区`);
  }
  return resolvedTarget;
}

async function resolveRealWithMissingTail(targetPath: string): Promise<string> {
  // Walk up from targetPath until an existing path is found, then re-append the non-existent tail.
  // Using this for both workspace root and target ensures Windows 8.3 short-path aliases
  // (e.g. RUNNER~1 vs runneradmin) canonicalize identically even when workspaceDir does not exist yet.
  const missingTail: string[] = [];
  let cursor = targetPath;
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
  return realAnchor ? path.join(realAnchor, ...missingTail) : targetPath;
}

/**
 * Symlink-safe workspace path resolver:
 * Verifies both lexical containment and `fs.realpath` containment (walking up to the deepest
 * existing ancestor for files not yet created), preventing symlink traversal escapes.
 */
export async function safeResolveReal(workspaceDir: string, relativePath: string): Promise<string> {
  const lexicalTarget = safeResolve(workspaceDir, relativePath);
  const resolvedRoot = path.resolve(workspaceDir);
  const realRoot = await resolveRealWithMissingTail(resolvedRoot);
  const realTarget = await resolveRealWithMissingTail(lexicalTarget);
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
      maxMemoryMb: coreMemoryMb,
      timeoutMs: params.timeoutMs ?? coreTimeoutMs,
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
