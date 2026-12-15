import { promises as fs } from 'node:fs';
import path from 'node:path';
import { sha256Hex } from '@harness/protocol';
import type { KernelPlugin } from '../microkernel.js';
import { computeStructuredDiff, IGNORED_DIRS, makeCoreContract, safeResolve } from './shared.js';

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
      // 1. list_files
      kernel.registerScopedCapability(
        scope,
        makeCoreContract({
          id: 'core.list_files',
          name: 'list_files',
          pluginId,
          effectClass: 'read_only',
          description: '列出工作区目录下的文件和子目录（最多返回 150 项）。',
          inputSchema: {
            type: 'object',
            properties: {
              path: { type: 'string', description: '相对路径，默认为当前工作区根目录 "."' },
              depth: { type: 'integer', description: '递归深度，默认 2，最大 4' },
            },
          },
        }),
        async (args, ctx) => {
          const rel = String(args.path ?? '.');
          const maxDepth = Math.min(Math.max(Number(args.depth ?? 2), 1), 4);
          const root = path.resolve(ctx.workspaceDir);
          const startDir = safeResolve(ctx.workspaceDir, rel);
          const items: Array<{ path: string; type: 'file' | 'dir'; size?: number }> = [];

          async function walk(dir: string, d: number) {
            if (d > maxDepth || items.length >= 150) return;
            const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
            for (const entry of entries) {
              if (items.length >= 150) break;
              if (IGNORED_DIRS.has(entry.name)) continue;
              const full = path.join(dir, entry.name);
              const relPath = path.relative(root, full).split(path.sep).join('/');
              if (entry.isDirectory()) {
                items.push({ path: relPath, type: 'dir' });
                await walk(full, d + 1);
              } else if (entry.isFile()) {
                const st = await fs.stat(full).catch(() => null);
                items.push({ path: relPath, type: 'file', size: st?.size });
              }
            }
          }
          await walk(startDir, 1);
          return {
            output: { root: rel, count: items.length, items },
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
          pluginId,
          effectClass: 'read_only',
          description: '读取工作区内的文本文件内容，支持按起止行号分页读取。',
          inputSchema: {
            type: 'object',
            properties: {
              path: { type: 'string', description: '相对工作区的文件路径' },
              startLine: { type: 'integer', description: '起始行号（从 1 开始）' },
              endLine: { type: 'integer', description: '结束行号（含）' },
            },
            required: ['path'],
          },
        }),
        async (args, ctx) => {
          const rel = String(args.path ?? '');
          const target = safeResolve(ctx.workspaceDir, rel);
          const content = await fs.readFile(target, 'utf8');
          const lines = content.split(/\r?\n/);
          const start = Math.max(1, Number(args.startLine ?? 1));
          const end = Math.min(lines.length, Number(args.endLine ?? start + 399));
          const sliced = lines.slice(start - 1, end).join('\n');
          return {
            output: {
              path: rel,
              totalLines: lines.length,
              startLine: start,
              endLine: end,
              content: sliced.slice(0, 32768),
              bytes: Buffer.byteLength(content),
            },
            summary: `读取 ${rel}（第 ${start}-${end} 行，共 ${lines.length} 行）`,
          };
        },
      );

      // 3. write_file
      const writeHandler = async (args: Record<string, unknown>, ctx: { workspaceDir: string }) => {
        const rel = String(args.path ?? '');
        const content = String(args.content ?? '');
        const target = safeResolve(ctx.workspaceDir, rel);
        let prevBase64: string | null = null;
        let prevDigest: string | null = null;
        let prevStr = '';
        try {
          const existing = await fs.readFile(target);
          prevBase64 = existing.toString('base64');
          prevDigest = `sha256:${sha256Hex(existing)}`;
          prevStr = existing.toString('utf8');
        } catch {
          // New file
        }
        await fs.mkdir(path.dirname(target), { recursive: true });
        await fs.writeFile(target, content, 'utf8');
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
          pluginId,
          effectClass: 'compensatable',
          description: '在工作区中创建或覆盖写入文件，自动保存撤回快照并生成行级 Diff。',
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
          pluginId,
          effectClass: 'compensatable',
          description: '对工作区文件中的精确文本片段进行局部替换，自动保存撤回快照并生成行级 Diff。',
          inputSchema: {
            type: 'object',
            properties: {
              path: { type: 'string', description: '相对工作区的文件路径' },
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
          const fullPath = safeResolve(ctx.workspaceDir, rel);
          const existingBuf = await fs.readFile(fullPath);
          const existingStr = existingBuf.toString('utf8');
          if (!existingStr.includes(targetText)) {
            throw new Error(`在 ${rel} 中未找到待替换的目标文本`);
          }
          const updated = existingStr.replace(targetText, replacement);
          await fs.writeFile(fullPath, updated, 'utf8');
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
