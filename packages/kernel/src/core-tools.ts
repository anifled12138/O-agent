import { promises as fs } from 'node:fs';
import path from 'node:path';
import { exec } from 'node:child_process';
import { promisify } from 'node:util';
import { computeDigest, sha256Hex, type CapabilityContract } from '@harness/protocol';
import type { KernelPlugin } from './microkernel.js';

const execAsync = promisify(exec);

const IGNORED_DIRS = new Set(['.git', 'node_modules', 'dist', '.next', '.cache']);

/**
 * Pi-inspired Minimal Core Substrate Plugin:
 * `read_file`, `write_file`, `edit_file`, `list_files`, `run_command`.
 * Clean, concise schemas (<1k tokens) with automatic rollback snapshots on every write/edit.
 */
export function createCoreToolsPlugin(): KernelPlugin {
  const now = new Date().toISOString();

  function safeResolve(workspaceDir: string, relativePath: string): string {
    const resolvedRoot = path.resolve(workspaceDir);
    const resolvedTarget = path.resolve(resolvedRoot, relativePath || '.');
    if (resolvedTarget !== resolvedRoot && !resolvedTarget.startsWith(resolvedRoot + path.sep)) {
      throw new Error(`路径越界被拒绝: "${relativePath}" 超出当前工作区`);
    }
    return resolvedTarget;
  }

  return {
    id: 'builtin.core-tools',
    name: 'Core Workspace Tools',
    setup(kernel, scope) {
      const makeContract = (
        id: string,
        name: string,
        effectClass: CapabilityContract['effectClass'],
        description: string,
        inputSchema: CapabilityContract['inputSchema'],
      ): CapabilityContract => {
        const base = {
          id,
          name,
          version: '2.0.0',
          tier: 'BUILTIN' as const,
          runtimeScope: 'portable' as const,
          effectClass,
          description,
          tags: ['core', 'workspace'],
          inputSchema,
          outputSchema: { type: 'object' as const },
          permissions: {
            fsReadPaths: ['.'],
            fsWritePaths: effectClass === 'read_only' ? [] : ['.'],
            netHttpsHosts: [],
            secretNames: [],
            trustedCommands: [],
            maxMemoryMb: 256,
            timeoutMs: 30000,
          },
          status: 'active' as const,
          evidenceCount: 0,
          createdAt: now,
          updatedAt: now,
        };
        return { ...base, digest: computeDigest({ id, name, version: base.version }) };
      };

      // 1. list_files
      kernel.registerScopedCapability(
        scope,
        makeContract(
          'core.list_files',
          'list_files',
          'read_only',
          '列出工作区目录下的文件和子目录（最多返回 150 项）。',
          {
            type: 'object',
            properties: {
              path: { type: 'string', description: '相对路径，默认为当前工作区根目录 "."' },
              depth: { type: 'integer', description: '递归深度，默认 2，最大 4' },
            },
          },
        ),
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

      // 2. read_file (also aliased as fs_read for backward compatibility with tests)
      const readHandler = async (args: Record<string, unknown>, ctx: { workspaceDir: string }) => {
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
      };

      kernel.registerScopedCapability(
        scope,
        makeContract(
          'core.read_file',
          'read_file',
          'read_only',
          '读取工作区内的文本文件内容，支持按起止行号分页读取。',
          {
            type: 'object',
            properties: {
              path: { type: 'string', description: '相对工作区的文件路径' },
              startLine: { type: 'integer', description: '起始行号（从 1 开始）' },
              endLine: { type: 'integer', description: '结束行号（含）' },
            },
            required: ['path'],
          },
        ),
        readHandler,
      );

      // 3. write_file (compensatable — automatic rollback snapshot)
      const writeHandler = async (args: Record<string, unknown>, ctx: { workspaceDir: string }) => {
        const rel = String(args.path ?? '');
        const content = String(args.content ?? '');
        const target = safeResolve(ctx.workspaceDir, rel);
        let prevBase64: string | null = null;
        let prevDigest: string | null = null;
        try {
          const existing = await fs.readFile(target);
          prevBase64 = existing.toString('base64');
          prevDigest = `sha256:${sha256Hex(existing)}`;
        } catch {
          // New file
        }
        await fs.mkdir(path.dirname(target), { recursive: true });
        await fs.writeFile(target, content, 'utf8');
        return {
          output: { path: rel, bytes: Buffer.byteLength(content), digest: `sha256:${sha256Hex(content)}` },
          compensation: {
            kind: 'fs_restore' as const,
            targetPath: rel,
            previousContentBase64: prevBase64,
            previousDigest: prevDigest,
          },
          summary: `写入文件 ${rel}（${Buffer.byteLength(content)} 字节）`,
        };
      };

      kernel.registerScopedCapability(
        scope,
        makeContract(
          'core.write_file',
          'write_file',
          'compensatable',
          '在工作区中创建或覆盖写入文件，自动保存撤回快照。',
          {
            type: 'object',
            properties: {
              path: { type: 'string', description: '相对工作区的文件路径' },
              content: { type: 'string', description: '完整的 UTF-8 文件内容' },
            },
            required: ['path', 'content'],
          },
        ),
        writeHandler,
      );

      // Keep fs_write alias for existing DAG tests
      kernel.registerScopedCapability(
        scope,
        makeContract(
          'core.fs_write',
          'fs_write',
          'compensatable',
          'Write UTF-8 content to a workspace file with automatic rollback snapshot.',
          {
            type: 'object',
            properties: {
              path: { type: 'string' },
              content: { type: 'string' },
            },
            required: ['path', 'content'],
          },
        ),
        writeHandler,
      );

      // 4. edit_file (compensatable)
      kernel.registerScopedCapability(
        scope,
        makeContract(
          'core.edit_file',
          'edit_file',
          'compensatable',
          '对工作区文件中的精确文本片段进行局部替换，自动保存撤回快照。',
          {
            type: 'object',
            properties: {
              path: { type: 'string', description: '相对工作区的文件路径' },
              target: { type: 'string', description: '文件中原样存在的待替换文本' },
              replacement: { type: 'string', description: '替换后的新文本' },
            },
            required: ['path', 'target', 'replacement'],
          },
        ),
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
          return {
            output: { path: rel, replaced: true, digest: `sha256:${sha256Hex(updated)}` },
            compensation: {
              kind: 'fs_restore',
              targetPath: rel,
              previousContentBase64: existingBuf.toString('base64'),
              previousDigest: `sha256:${sha256Hex(existingBuf)}`,
            },
            summary: `编辑文件 ${rel}`,
          };
        },
      );

      // 5. run_command (real shell in workspace)
      kernel.registerScopedCapability(
        scope,
        makeContract(
          'core.run_command',
          'run_command',
          'idempotent',
          '在当前工作区目录中执行终端命令（用于运行脚本、测试、构建或查看系统状态）。',
          {
            type: 'object',
            properties: {
              command: { type: 'string', description: '要执行的命令字符串' },
              timeoutMs: { type: 'integer', description: '超时时间（毫秒），默认 20000，最大 60000' },
            },
            required: ['command'],
          },
        ),
        async (args, ctx) => {
          const command = String(args.command ?? '').trim();
          if (!command) throw new Error('command 不能为空');
          const timeout = Math.min(Math.max(Number(args.timeoutMs ?? 20000), 1000), 60000);
          try {
            const { stdout, stderr } = await execAsync(command, {
              cwd: ctx.workspaceDir,
              timeout,
              maxBuffer: 1024 * 1024,
              shell: process.platform === 'win32' ? 'powershell.exe' : '/bin/bash',
            });
            return {
              output: {
                command,
                exitCode: 0,
                stdout: stdout.slice(0, 16384),
                stderr: stderr.slice(0, 8192),
              },
              summary: `执行命令成功：${command.slice(0, 60)}`,
            };
          } catch (err) {
            const e = err as { code?: number; stdout?: string; stderr?: string; message?: string };
            return {
              output: {
                command,
                exitCode: typeof e.code === 'number' ? e.code : 1,
                stdout: String(e.stdout ?? '').slice(0, 12000),
                stderr: String(e.stderr ?? e.message ?? '').slice(0, 8192),
              },
              summary: `命令退出码 ${e.code ?? 1}：${command.slice(0, 60)}`,
            };
          }
        },
      );
    },
  };
}
