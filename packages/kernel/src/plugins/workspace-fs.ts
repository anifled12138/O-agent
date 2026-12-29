import { promises as fs } from 'node:fs';
import path from 'node:path';
import { sha256Hex } from '@harness/protocol';
import type { KernelPlugin, CapabilityExecutionContext } from '../microkernel.js';
import { replaceWorkspaceFile } from './shared.js';
import { computeStructuredDiff, IGNORED_DIRS, makeCoreContract, safeResolveReal } from './shared.js';

const MAX_READ_CHARS = 64_000;
const MAX_READ_BYTES = 10 * 1024 * 1024;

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
      const versions = new Map<string, { digest: string; mtimeMs: number }>();
      const versionKey = (ctx: CapabilityExecutionContext, file: string) =>
        JSON.stringify([ctx.sessionId ?? ctx.taskId, file]);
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
          description: '列出文件和子目录，因限制遗漏时 truncated=true。',
          inputSchema: {
            type: 'object',
            properties: {
              path: { type: 'string', description: '目录，默认 .' },
              depth: { type: 'integer', description: '默认 3，最大 8' },
              maxItems: { type: 'integer', description: '默认 300，最多 1000' },
            },
          },
        }),
        async (args, ctx) => {
          const rel = String(args.path ?? '.');
          const maxDepth = Math.min(Math.max(Number(args.depth ?? 3), 1), 8);
          const maxItems = Math.min(Math.max(Number(args.maxItems ?? 300), 1), 1000);
          let truncated = false;
          const root = await fs
            .realpath(path.resolve(ctx.workspaceDir))
            .catch(() => path.resolve(ctx.workspaceDir));
          const startDir = await resolveFsPath(ctx.workspaceDir, rel, ctx.allowOutsideWorkspace);
          const relBase = ctx.allowOutsideWorkspace && path.isAbsolute(rel) ? startDir : root;
          const items: Array<{ path: string; type: 'file' | 'dir'; size?: number }> = [];

          async function walk(dir: string, d: number) {
            const entries = await fs.readdir(dir, { withFileTypes: true });
            for (const entry of entries) {
              if (IGNORED_DIRS.has(entry.name) || !(entry.isDirectory() || entry.isFile())) continue;
              if (d > maxDepth || items.length >= maxItems) {
                truncated = true;
                break;
              }
              const full = path.join(dir, entry.name);
              const relPath = path.relative(relBase, full).split(path.sep).join('/');
              if (entry.isDirectory()) {
                items.push({ path: relPath, type: 'dir' });
                await walk(full, d + 1);
                if (truncated && items.length >= maxItems) break;
              } else if (entry.isFile()) {
                const st = await fs.stat(full).catch(() => null);
                ctx.onAccess?.('read', relPath);
                items.push({ path: relPath, type: 'file', size: st?.size });
              }
            }
          }
          await walk(startDir, 1);
          return {
            output: { root: rel, count: items.length, items, truncated },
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
          description: '读文本（≤10 MiB），行列从 1 起，含结束行。默认 800 行，最多 64000 字符，按 nextStartLine/nextStartColumn 续读。',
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
          const target = await resolveFsPath(ctx.workspaceDir, rel, ctx.allowOutsideWorkspace);
          const st = await fs.stat(target);
          if (!st.isFile()) throw new Error(`"${rel}" 不是常规文件`);
          if (st.size > MAX_READ_BYTES) {
            throw new Error(`文件 "${rel}" 体积超过 10 MiB 读取上限 (${st.size} bytes)`);
          }
          const content = await fs.readFile(target, 'utf8');
          const digest = 'sha256:' + sha256Hex(content);
          ctx.onAccess?.('read', rel);
          const lines = content.split(/\r?\n/);
          const start = Math.max(1, Number(args.startLine ?? 1));
          const column = Math.max(1, Number(args.startColumn ?? 1));
          const requestedEnd = Math.min(lines.length, Number(args.endLine ?? start + 799));
          if (Number(args.endLine ?? start) < start || column > (lines[start - 1]?.length ?? 0) + 1)
            throw new Error('Invalid read range');
          let end = start - 1;
          let page = '';
          let nextStartColumn: number | undefined;
          while (end < requestedEnd) {
            const line = end === start - 1 ? lines[end].slice(column - 1) : lines[end];
            if (end >= start && page.length + 1 + line.length > MAX_READ_CHARS) break;
            end++;
            if (line.length > MAX_READ_CHARS) {
              // Never split a surrogate pair or skip the rest of a single long line.
              const cut = /[\uD800-\uDBFF]/.test(line[MAX_READ_CHARS - 1]) ? MAX_READ_CHARS - 1 : MAX_READ_CHARS;
              page = line.slice(0, cut);
              nextStartColumn = column + cut;
              break;
            }
            page += (end === start ? '' : '\n') + line;
          }
          const truncated = nextStartColumn !== undefined || end < lines.length;
          versions.set(versionKey(ctx, target), { digest, mtimeMs: st.mtimeMs });
          return {
            output: {
              path: rel,
              digest,
              mtimeMs: st.mtimeMs,
              totalLines: lines.length,
              startLine: start,
              endLine: end,
              truncated,
              nextStartLine: truncated ? (nextStartColumn ? end : end + 1) : undefined,
              nextStartColumn,
              content: page,
              bytes: Buffer.byteLength(content),
            },
            summary: `读取 ${rel}（第 ${start}-${end} 行，共 ${lines.length} 行）`,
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
        try {
          const st = await fs.stat(target);
          if (st.size <= MAX_READ_BYTES) {
            const existing = await fs.readFile(target);
            prevBase64 = existing.toString('base64');
            prevDigest = `sha256:${sha256Hex(existing)}`;
            prevStr = existing.toString('utf8');
          } else throw new Error('File exceeds safe write size');
        } catch (e) {
          if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
        }
        await fs.mkdir(path.dirname(target), { recursive: true });
        const key = versionKey(ctx, target);
        const observed = versions.get(key);
        if (observed && observed.digest !== prevDigest) throw new Error('File conflict: re-read ' + rel);
        await replaceWorkspaceFile(target, Buffer.from(content), prevDigest?.slice(7), observed?.mtimeMs);
        versions.set(key, {
          digest: 'sha256:' + sha256Hex(content),
          mtimeMs: (await fs.stat(target)).mtimeMs,
        });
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
          description: '创建或覆盖文件，保留撤回快照和 Diff。',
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
            description: 'Write UTF-8 content to a workspace file with automatic rollback snapshot.',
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
          description: '替换唯一匹配的 UTF-8 片段（文件 ≤10 MiB）。可指定版本，内容冲突时重新读取。',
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
          const st = await fs.stat(fullPath);
          if (st.size > MAX_READ_BYTES) {
            throw new Error(`文件 "${rel}" 体积超过 10 MiB 编辑上限`);
          }
          const existingBuf = await fs.readFile(fullPath);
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
          if (!existingStr.includes(targetText)) {
            throw new Error(`在 ${rel} 中未找到待替换的目标文本`);
          }
          // Use callback replacement so `$&`, `$$`, `$'` sequences in code are preserved literally
          const updated = existingStr.replace(targetText, () => replacement);
          if (existingStr.indexOf(targetText, existingStr.indexOf(targetText) + 1) >= 0)
            throw new Error('Ambiguous edit: target must be unique');
          await replaceWorkspaceFile(fullPath, Buffer.from(updated), digest.slice(7), args.expectedMtimeMs);
          versions.set(key, {
            digest: 'sha256:' + sha256Hex(updated),
            mtimeMs: (await fs.stat(fullPath)).mtimeMs,
          });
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
