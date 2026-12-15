import path from 'node:path';
import { computeDigest, type CapabilityContract } from '@harness/protocol';

export const IGNORED_DIRS = new Set(['.git', 'node_modules', 'dist', '.next', '.cache', '.o-attachments']);

export function safeResolve(workspaceDir: string, relativePath: string): string {
  const resolvedRoot = path.resolve(workspaceDir);
  const resolvedTarget = path.resolve(resolvedRoot, relativePath || '.');
  if (resolvedTarget !== resolvedRoot && !resolvedTarget.startsWith(resolvedRoot + path.sep)) {
    throw new Error(`路径越界被拒绝: "${relativePath}" 超出当前工作区`);
  }
  return resolvedTarget;
}

export function makeCoreContract(params: {
  id: string;
  name: string;
  pluginId: string;
  effectClass: CapabilityContract['effectClass'];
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
export function computeStructuredDiff(filePath: string, before: string, after: string, maxLines = 120): StructuredDiff {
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
