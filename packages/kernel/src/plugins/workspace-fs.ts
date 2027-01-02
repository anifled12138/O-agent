import { nearestHunk, textFormat } from '../text-edit.js';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { sha256Hex } from '@harness/protocol';
import type { KernelPlugin, CapabilityExecutionContext } from '../microkernel.js';
import { checkText, inlineBudget, previewRows, replaceWorkspaceFile, scanText, statWithHints, walkWorkspace } from './shared.js';
import { computeStructuredDiff, makeCoreContract, safeResolveReal } from './shared.js';

// Preserve the documented standalone pagination defaults. Explicit line ranges
// bypass the page line count, and column cursors resume long lines losslessly.
const DEFAULT_PAGE_CHARS = 64_000;
const DEFAULT_PAGE_LINES = 800;

function editText(rel: string, raw: string, targetText: string, replacement: string) {
  const { bom, body: existingStr, mixed, eol } = textFormat(raw);
  const signed = bom && targetText.startsWith(bom);
  if (signed) targetText = targetText.slice(bom.length);
  if (!targetText) throw new Error('Cannot edit the UTF-8 BOM');
  let text = existingStr, target = targetText;
  let first = signed ? (text.startsWith(target) ? 0 : -1) : text.indexOf(target);
  if (first < 0 && (existingStr.includes('\r\n') || targetText.includes('\r\n'))) {
    text = existingStr.replaceAll('\r\n', '\n');
    target = targetText.replaceAll('\r\n', '\n');
    first = signed ? (text.startsWith(target) ? 0 : -1) : text.indexOf(target);
  }
  if (first < 0) {
    const { label, snippet } = nearestHunk(text.split(/\r?\n/), target);
    throw new Error(`Target not found in ${rel}: ${label}:\n${snippet}`);
  }
  let count = 1;
  const positions = [first];
  for (let pos = signed ? -1 : text.indexOf(target, first + 1); pos >= 0; pos = text.indexOf(target, pos + 1)) {
    count++;
    positions.push(pos);
  }
  if (count > 1) {
    let line = 1, cursor = 0;
    const lines = positions.map(pos => {
      while (cursor < pos) if (text[cursor++] === '\n') line++;
      return line;
    });
    // Keep the M1 ten-location summary and include every remaining hit below.
    throw new Error(`Ambiguous edit in ${rel}: found ${count} occurrences at lines ${lines.slice(0, 10).join(', ')}` +
      (count > 10 ? ', ...' : '') + '. Include more surrounding context. The target must be unique.' +
      (count > 10 ? ' Remaining lines: ' + lines.slice(10).join(', ') : ''));
  }

  // Map the normalized range back to the original so unrelated mixed endings stay intact.
  let start = first, end = first + target.length;
  if (text !== existingStr) {
    for (let i = existingStr.indexOf('\r\n'); i >= 0 && i < end; i = existingStr.indexOf('\r\n', i + 2)) {
      if (i < start) start++;
      end++;
    }
  } else if (target.startsWith('\n') && existingStr[start - 1] === '\r') {
    // An exact leading LF can still be the second half of a CRLF.
    start--;
  }
  if (bom && start === 0 && replacement.startsWith(bom)) replacement = replacement.slice(bom.length);
  // Reuse the replaced delimiters in order in a mixed file. Extra
  // replacement lines use the dominant ending, or the supplied one on ties.
  const endings = mixed ? existingStr.slice(start, end).match(/\r?\n/g) : null;
  let next = 0;
  const insert = replacement.replace(/\r?\n/g, supplied => endings?.[next++] ?? eol ?? supplied);
  return bom + existingStr.slice(0, start) + insert + existingStr.slice(end);
}

async function resolveFsPath(workspaceDir: string, targetPath: string, allowOutside?: boolean): Promise<string> {
  if (allowOutside) {
    if (!targetPath || targetPath.includes('\0')) throw new Error('无效路径');
    return path.resolve(workspaceDir, targetPath);
  }
  return safeResolveReal(workspaceDir, targetPath);
}

/**
 * Built-in Replaceable Substrate Plugin: `core:workspace-fs`
 * Exposes `list_files`, `read_file`, `write_file`, `edit_file` (with structured line diffs + rollback snapshots).
 */
export function createWorkspaceFsPlugin(options?: { includeLegacyAlias?: boolean }): KernelPlugin {
  const pluginId = 'core:workspace-fs';
  return {
    id: pluginId,
    name: '工作区文件读写',
    setup(kernel, scope) {
      type FileVersion = { digest: string; mtimeMs: number; size: number };
      const versions = new Map<string, FileVersion>();
      const versionKey = (ctx: CapabilityExecutionContext, file: string) =>
        JSON.stringify([ctx.sessionId ?? ctx.taskId, file]);
      // Session-scoped keys, global LRU. Charge actual key and digest characters
      // against one tool context so inactive sessions cannot accumulate forever.
      let cost = 0;
      function forget(key: string) {
        const previous = versions.get(key);
        if (previous && versions.delete(key)) cost -= key.length + previous.digest.length;
      }
      function remember(key: string, version: FileVersion, ctx: CapabilityExecutionContext) {
        forget(key);
        cost += key.length + version.digest.length;
        versions.set(key, version);
        for (const old of versions.keys()) {
          if (cost <= inlineBudget(ctx) || old === key) break;
          forget(old);
        }
      }
      scope.effect('forget-versions', () => versions.clear());
      // 1. list_files
      kernel.registerScopedCapability(
        scope,
        makeCoreContract({
          id: 'core.list_files',
          name: 'list_files',
          exposure: 'deferred',
          pluginId,
          effectClass: 'read_only',
          description: '列目录。truncated 时完整列表另存。',
          inputSchema: {
            type: 'object',
            properties: {
              path: { type: 'string', description: '目录，默认 .' },
              depth: { type: 'integer', description: '预览深度，默认 3' },
              maxItems: { type: 'integer', description: '预览项数' },
            },
          },
        }),
        async (args, ctx) => {
          const rel = String(args.path ?? '.');
          const maxDepth = Number(args.depth ?? 3);
          const maxItems = Number(args.maxItems ?? Infinity);
          if (maxDepth < 1 || maxItems < 1) throw new Error('Invalid listing range');
          const root = await resolveFsPath(ctx.workspaceDir, '.', ctx.allowOutsideWorkspace);
          const startDir = await resolveFsPath(ctx.workspaceDir, rel, ctx.allowOutsideWorkspace);
          const relBase = ctx.allowOutsideWorkspace && path.isAbsolute(rel) ? startDir : root;
          const items: Array<{ path: string; type: 'file' | 'dir'; size?: number }> = [];

          let visible = 0;
          for await (const { full, depth, entry } of walkWorkspace(startDir, ctx.signal)) {
            const name = path.relative(relBase, full).split(path.sep).join('/');
            if (entry.isDirectory()) items.push({ path: name, type: 'dir' });
            else {
              ctx.onAccess?.('read', name);
              items.push({ path: name, type: 'file', size: (await fs.stat(full)).size });
            }
            if (depth <= maxDepth) visible++;
          }
          const page = previewRows(items, inlineBudget(ctx), Math.min(visible, maxItems));
          return {
            output: { root: rel, count: page.items.length, totalCount: items.length,
              items: page.items, truncated: page.truncated },
            artifactOutput: page.artifactOutput,
            summary: `列出了 ${rel} 下 ${items.length} 个项目`,
          };
        },
      );

      // 2. read_file
      kernel.registerScopedCapability(
        scope,
        makeCoreContract({
          id: 'core.read_file',
          name: 'read_file',
          exposure: 'core',
          pluginId,
          effectClass: 'read_only',
          description: '分页读 UTF-8，跳过开头 BOM，行列从 1 起，含末行。默认 800 行，用 nextStartLine/nextStartColumn 续读。文件不存在时提示相近的同目录文件名。',
          inputSchema: {
            type: 'object',
            properties: {
              path: { type: 'string' },
              startLine: { type: 'integer' },
              endLine: { type: 'integer' },
              startColumn: { type: 'integer', description: 'UTF-16 列号' },
            },
            required: ['path'],
          },
        }),
        async (args, ctx) => {
          const rel = String(args.path ?? '');
          if (rel.toLowerCase().endsWith('.pdf')) {
            const lease = kernel.acquireLease();
            try {
              if (lease.getCapability('read_pdf')) return await lease.invoke('read_pdf', { path: rel }, ctx);
            } finally { await lease.release(); }
          }
          const target = await resolveFsPath(ctx.workspaceDir, rel, ctx.allowOutsideWorkspace);
          const st = await statWithHints(ctx.workspaceDir, target);
          if (!st.isFile()) throw new Error(`"${rel}" 不是常规文件`);
          const start = Number(args.startLine ?? 1);
          const column = Number(args.startColumn ?? 1);
          const requestedEnd = Number(args.endLine ?? start + DEFAULT_PAGE_LINES - 1);
          if (start < 1 || column < 1 || requestedEnd < start) throw new Error('Invalid read range');
          const budget = Math.max(2, ctx.maxInlineChars ?? DEFAULT_PAGE_CHARS); // one UTF-16 surrogate pair
          let end = start - 1;
          let page = '';
          let nextStartColumn: number | undefined;
          let full = false;
          ctx.onAccess?.('read', rel);
          const scan = await scanText(target, (value, n) => {
            if (full || n < start || n > requestedEnd) return;
            if (n === start && column > value.length + 1) throw new Error('Invalid read range');
            if (n === 1) value = value.replace(/^\uFEFF/, '');
            const line = n === start ? value.slice(column - 1) : value;
            if (n > start && page.length + 1 + line.length > budget) {
              full = true;
              return;
            }
            end = n;
            if (line.length > budget) {
              const cut = /[\uD800-\uDBFF]/.test(line[budget - 1]) ? budget - 1 : budget;
              page = line.slice(0, cut);
              nextStartColumn = column + cut;
              full = true;
            } else page += (n === start ? '' : '\n') + line;
          }, ctx.signal);
          if (start > scan.totalLines) throw new Error('Invalid read range: startLine past EOF');
          const truncated = nextStartColumn !== undefined || end < scan.totalLines;
          remember(versionKey(ctx, target), { digest: scan.digest, size: st.size, mtimeMs: st.mtimeMs }, ctx);
          return {
            output: {
              path: rel, ...scan, mtimeMs: st.mtimeMs, startLine: start, endLine: end, truncated,
              nextStartLine: truncated ? (nextStartColumn ? end : end + 1) : undefined,
              nextStartColumn, content: page,
            },
            summary: `读取 ${rel}（第 ${start}-${end} 行，共 ${scan.totalLines} 行）`,
          };
        },
      );

      // 3. write_file
      const writeHandler = async (args: Record<string, unknown>, ctx: CapabilityExecutionContext) => {
        const rel = String(args.path ?? '');
        const content = String(args.content ?? '');
        const target = await resolveFsPath(ctx.workspaceDir, rel, ctx.allowOutsideWorkspace);
        let prevBase64: string | null = null;
        let prevDigest: string | null = null;
        let prevStr = '';
        const key = versionKey(ctx, target);
        let liveMtimeMs: number | undefined;
        try {
          const live = await fs.stat(target);
          if (!live.isFile()) throw new Error('Expected regular file');
          const existing = await fs.readFile(target);
          checkText(existing);
          prevDigest = `sha256:${sha256Hex(existing)}`;
          const observed = versions.get(key);
          if (observed && (observed.digest !== prevDigest || observed.mtimeMs !== live.mtimeMs)) {
            throw new Error(`File conflict: ${rel} live size=${live.size} mtimeMs=${live.mtimeMs}, ` +
              `expected size=${observed.size} mtimeMs=${observed.mtimeMs}. Re-read with read_file first.`);
          }
          liveMtimeMs = live.mtimeMs;
          prevBase64 = existing.toString('base64');
          prevStr = existing.toString('utf8');
        } catch (e) {
          if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
          forget(key);
        }
        checkText(content);
        await fs.mkdir(path.dirname(target), { recursive: true });
        await replaceWorkspaceFile(target, Buffer.from(content), prevDigest?.slice(7), liveMtimeMs);
        if (!(await fs.readFile(target)).equals(Buffer.from(content))) throw new Error('Write verification failed');
        remember(key, {
          digest: 'sha256:' + sha256Hex(content),
          size: Buffer.byteLength(content),
          mtimeMs: (await fs.stat(target)).mtimeMs,
        }, ctx);
        ctx.onAccess?.('write', rel);
        const diff = computeStructuredDiff(rel, prevStr, content);
        return {
          output: {
            path: rel,
            bytes: Buffer.byteLength(content),
            digest: `sha256:${sha256Hex(content)}`,
            diff,
          },
          compensation: {
            kind: 'fs_restore' as const,
            targetPath: rel,
            previousContentBase64: prevBase64,
            previousDigest: prevDigest,
          },
          summary: `写入文件 ${rel}（+${diff.added} / -${diff.removed} 行）`,
        };
      };

      kernel.registerScopedCapability(
        scope,
        makeCoreContract({
          id: 'core.write_file',
          name: 'write_file',
          exposure: 'core',
          pluginId,
          effectClass: 'compensatable',
          description: '创建或覆盖文件，保留撤回快照和 Diff。路径已删除可重建，现有文件版本冲突时先重读。',
          inputSchema: {
            type: 'object',
            properties: {
              path: { type: 'string', description: '相对工作区的文件路径' },
              content: { type: 'string', description: '完整的 UTF-8 文件内容' },
            },
            required: ['path', 'content'],
          },
        }),
        writeHandler,
      );

      if (options?.includeLegacyAlias) {
        kernel.registerScopedCapability(
          scope,
          makeCoreContract({
            id: 'core.fs_write',
            name: 'fs_write',
            exposure: 'deferred',
            pluginId,
            effectClass: 'compensatable',
            description: 'Write UTF-8 content to a workspace file with automatic rollback snapshot. Recreates missing files. Re-read on conflict.',
            inputSchema: {
              type: 'object',
              properties: { path: { type: 'string' }, content: { type: 'string' } },
              required: ['path', 'content'],
            },
          }),
          writeHandler,
        );
      }

      // 4. edit_file
      kernel.registerScopedCapability(
        scope,
        makeCoreContract({
          id: 'core.edit_file',
          name: 'edit_file',
          exposure: 'core',
          pluginId,
          effectClass: 'compensatable',
          description: '替换唯一匹配的 UTF-8 片段。精确优先，仅允许唯一 LF/CRLF 等价匹配。保留 BOM 和主换行符，失败提示候选行。可指定版本，冲突时重读文件。文件不存在时提示相近的同目录文件名。',
          inputSchema: {
            type: 'object',
            properties: {
              path: { type: 'string', description: '相对工作区的文件路径' },
              expectedDigest: { type: 'string' },
              expectedMtimeMs: { type: 'number' },
              target: { type: 'string', description: '文件中原样存在的待替换文本' },
              replacement: { type: 'string', description: '替换后的新文本' },
            },
            required: ['path', 'target', 'replacement'],
          },
        }),
        async (args, ctx) => {
          const rel = String(args.path ?? '');
          const targetText = String(args.target ?? '');
          const replacement = String(args.replacement ?? '');
          if (!targetText) {
            throw new Error('target 不能为空字符串');
          }
          const fullPath = await resolveFsPath(ctx.workspaceDir, rel, ctx.allowOutsideWorkspace);
          const st = await statWithHints(ctx.workspaceDir, fullPath);
          const existingBuf = await fs.readFile(fullPath);
          checkText(existingBuf);
          checkText(replacement);
          const digest = 'sha256:' + sha256Hex(existingBuf);
          const key = versionKey(ctx, fullPath);
          // A timestamp-only change is harmless unless the caller requested an mtime check.
          const expectedDigest = args.expectedDigest ?? versions.get(key)?.digest;
          if (
            (expectedDigest !== undefined && expectedDigest !== digest) ||
            (args.expectedMtimeMs !== undefined && args.expectedMtimeMs !== st.mtimeMs)
          )
            throw new Error('File conflict: re-read ' + rel);
          const existingStr = existingBuf.toString('utf8');
          if (!Buffer.from(existingStr).equals(existingBuf)) throw new Error('Cannot edit non-UTF8 file');
          const updated = editText(rel, existingStr, targetText, replacement);
          const bytes = Buffer.from(updated);
          await replaceWorkspaceFile(fullPath, bytes, digest.slice(7), args.expectedMtimeMs);
          if (!(await fs.readFile(fullPath)).equals(bytes)) throw new Error('File conflict: re-read ' + rel);
          remember(key, {
            digest: 'sha256:' + sha256Hex(updated),
            size: bytes.length,
            mtimeMs: (await fs.stat(fullPath)).mtimeMs,
          }, ctx);
          ctx.onAccess?.('write', rel);
          const diff = computeStructuredDiff(rel, existingStr, updated);
          return {
            output: {
              path: rel,
              replaced: true,
              digest: `sha256:${sha256Hex(updated)}`,
              diff,
            },
            compensation: {
              kind: 'fs_restore',
              targetPath: rel,
              previousContentBase64: existingBuf.toString('base64'),
              previousDigest: `sha256:${sha256Hex(existingBuf)}`,
            },
            summary: `编辑文件 ${rel}（+${diff.added} / -${diff.removed} 行）`,
          };
        },
      );
    },
  };
}
