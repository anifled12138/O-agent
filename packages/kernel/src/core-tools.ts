import { promises as fs } from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { computeDigest, sha256Hex, type CapabilityContract } from '@harness/protocol';
import type { KernelPlugin } from './microkernel.js';

const execFileAsync = promisify(execFile);

/**
 * Pi-inspired Minimal 4-Tool Substrate Plugin (`fs_read`, `fs_write`, `fs_edit`, `shell_exec`).
 * Keeps initial prompt compact (<1k tokens) while attaching compensatable snapshots on every write/edit!
 */
export function createCoreToolsPlugin(): KernelPlugin {
  const now = new Date().toISOString();

  function safeResolve(workspaceDir: string, relativePath: string): string {
    const resolvedRoot = path.resolve(workspaceDir);
    const resolvedTarget = path.resolve(resolvedRoot, relativePath);
    if (resolvedTarget !== resolvedRoot && !resolvedTarget.startsWith(resolvedRoot + path.sep)) {
      throw new Error(`Path escape denied: "${relativePath}" is outside workspace`);
    }
    return resolvedTarget;
  }

  return {
    id: 'builtin.core-tools',
    name: 'Pi Minimal 4-Tool Substrate',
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
          tags: ['core', 'pi-minimal'],
          inputSchema,
          outputSchema: { type: 'object' as const },
          permissions: {
            fsReadPaths: ['.'],
            fsWritePaths: effectClass === 'read_only' ? [] : ['.'],
            netHttpsHosts: [],
            secretNames: [],
            trustedCommands: name === 'shell_exec' ? ['node', 'npm', 'git', 'python3'] : [],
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

      // 1. fs_read (read_only)
      kernel.registerScopedCapability(
        scope,
        makeContract(
          'core.fs_read',
          'fs_read',
          'read_only',
          'Read a UTF-8 file inside the workspace.',
          {
            type: 'object',
            properties: {
              path: { type: 'string', description: 'Workspace-relative file path' },
            },
            required: ['path'],
          },
        ),
        async (args, ctx) => {
          const target = safeResolve(ctx.workspaceDir, String(args.path ?? ''));
          const content = await fs.readFile(target, 'utf8');
          return {
            output: { path: String(args.path), content, bytes: Buffer.byteLength(content) },
            summary: `Read ${args.path} (${Buffer.byteLength(content)} bytes)`,
          };
        },
      );

      // 2. fs_write (compensatable — records previous content for exact rollback!)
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
        async (args, ctx) => {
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
            // File did not previously exist; undo will remove it.
          }
          await fs.mkdir(path.dirname(target), { recursive: true });
          await fs.writeFile(target, content, 'utf8');
          return {
            output: { path: rel, bytes: Buffer.byteLength(content), digest: `sha256:${sha256Hex(content)}` },
            compensation: {
              kind: 'fs_restore',
              targetPath: rel,
              previousContentBase64: prevBase64,
              previousDigest: prevDigest,
            },
            summary: `Wrote ${rel}`,
          };
        },
      );

      // 3. fs_edit (compensatable — exact string replacement with rollback snapshot)
      kernel.registerScopedCapability(
        scope,
        makeContract(
          'core.fs_edit',
          'fs_edit',
          'compensatable',
          'Replace an exact substring in a workspace file with automatic rollback snapshot.',
          {
            type: 'object',
            properties: {
              path: { type: 'string' },
              target: { type: 'string' },
              replacement: { type: 'string' },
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
            throw new Error(`Target snippet not found in ${rel}`);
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
            summary: `Edited ${rel}`,
          };
        },
      );

      // 4. shell_exec (guarded command runner)
      kernel.registerScopedCapability(
        scope,
        makeContract(
          'core.shell_exec',
          'shell_exec',
          'idempotent',
          'Run a bounded command inside the task workspace.',
          {
            type: 'object',
            properties: {
              command: { type: 'string' },
              args: { type: 'array', items: { type: 'string' } },
              timeoutMs: { type: 'number' },
            },
            required: ['command'],
          },
        ),
        async (args, ctx) => {
          const command = String(args.command ?? '');
          const cmdArgs = Array.isArray(args.args) ? args.args.map(String) : [];
          const timeout = Math.min(Number(args.timeoutMs ?? 15000), 60000);
          const { stdout, stderr } = await execFileAsync(command, cmdArgs, {
            cwd: ctx.workspaceDir,
            timeout,
            maxBuffer: 512 * 1024,
          });
          return {
            output: { stdout: stdout.slice(0, 16384), stderr: stderr.slice(0, 8192), exitCode: 0 },
            summary: `Executed ${command} ${cmdArgs.join(' ')}`.trim(),
          };
        },
      );
    },
  };
}
