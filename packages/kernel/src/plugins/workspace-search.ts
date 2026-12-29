import { promises as fs } from 'node:fs';
import path from 'node:path';
import type { KernelPlugin } from '../microkernel.js';
import { IGNORED_DIRS, makeCoreContract, safeResolveReal } from './shared.js';

async function resolveSearchPath(workspaceDir: string, targetPath: string, allowOutside?: boolean): Promise<string> {
  if (allowOutside) {
    if (!targetPath || targetPath.includes('\0')) throw new Error('无效路径');
    return path.resolve(workspaceDir, targetPath);
  }
  return safeResolveReal(workspaceDir, targetPath);
}

function globToRegExp(pattern: string): RegExp {
  const normalized = pattern.trim().replace(/\\/g, '/');
  let re = '^';
  let i = 0;
  while (i < normalized.length) {
    const ch = normalized[i];
    if (ch === '*') {
      if (normalized[i + 1] === '*') {
        re += '.*';
        i += 2;
        if (normalized[i] === '/') i++;
      } else {
        re += '[^/]*';
        i++;
      }
    } else if (ch === '?') {
      re += '[^/]';
      i++;
    } else if ('\\^$.|+()[]{}'.includes(ch)) {
      re += `\\${ch}`;
      i++;
    } else {
      re += ch;
      i++;
    }
  }
  re += '$';
  return new RegExp(re, 'i');
}

function isLikelyBinary(buf: Buffer): boolean {
  const len = Math.min(buf.length, 4096);
  for (let i = 0; i < len; i++) {
    if (buf[i] === 0) return true;
  }
  return false;
}

/**
 * Built-in Replaceable Substrate Plugin: `core:workspace-search`
 * Cross-platform `grep_search` and `glob_files` (zero shell syntax differences between Windows/Linux).
 */
export function createWorkspaceSearchPlugin(): KernelPlugin {
  const pluginId = 'core:workspace-search';
  return {
    id: pluginId,
    name: '代码与文件检索',
    setup(kernel, scope) {
      // 1. glob_files
      kernel.registerScopedCapability(
        scope,
        makeCoreContract({
          id: 'core.glob_files',
          name: 'glob_files',
          exposure: 'core',
          pluginId,
          effectClass: 'read_only',
          description: '按通配符找文件，最多 12 层，跳过 node_modules/.git/dist 等。',
          inputSchema: {
            type: 'object',
            properties: {
              pattern: { type: 'string', description: '如 **/*.ts' },
              path: { type: 'string', description: '子目录，默认 .' },
              maxResults: { type: 'integer', description: '默认 80，最多 200' },
            },
            required: ['pattern'],
          },
        }),
        async (args, ctx) => {
          const pattern = String(args.pattern ?? '').trim();
          if (!pattern) throw new Error('pattern 不能为空');
          const relRoot = String(args.path ?? '.');
          const maxResults = Math.min(Math.max(Number(args.maxResults ?? 80), 1), 200);
          const wsRoot = await fs
            .realpath(path.resolve(ctx.workspaceDir))
            .catch(() => path.resolve(ctx.workspaceDir));
          const startDir = await resolveSearchPath(ctx.workspaceDir, relRoot, ctx.allowOutsideWorkspace);
          const displayRoot = ctx.allowOutsideWorkspace && path.isAbsolute(relRoot) ? startDir : wsRoot;
          const regex = globToRegExp(pattern.includes('/') ? pattern : `**/${pattern}`);
          const baseRegex = globToRegExp(pattern);
          const matches: Array<{ path: string; size: number }> = [];

          async function walk(dir: string, depth: number) {
            if (depth > 12 || matches.length >= maxResults) return;
            const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
            for (const entry of entries) {
              if (matches.length >= maxResults) break;
              if (IGNORED_DIRS.has(entry.name)) continue;
              const full = path.join(dir, entry.name);
              if (entry.isDirectory()) {
                await walk(full, depth + 1);
              } else if (entry.isFile()) {
                const relPath = path.relative(displayRoot, full).split(path.sep).join('/');
                if (regex.test(relPath) || baseRegex.test(entry.name)) {
                  const st = await fs.stat(full).catch(() => null);
                  ctx.onAccess?.('read', relPath);
                  matches.push({ path: relPath, size: st?.size ?? 0 });
                }
              }
            }
          }

          await walk(startDir, 1);
          return {
            output: { pattern, count: matches.length, matches },
            summary: `按 "${pattern}" 找到 ${matches.length} 个文件`,
          };
        },
      );

      // 2. grep_search
      kernel.registerScopedCapability(
        scope,
        makeCoreContract({
          id: 'core.grep_search',
          name: 'grep_search',
          exposure: 'core',
          pluginId,
          effectClass: 'read_only',
          description: '默认忽略大小写搜字面量，返回行号和 260 字符预览。最多 800 个 ≤1 MiB 文本文件。',
          inputSchema: {
            type: 'object',
            properties: {
              query: { type: 'string' },
              path: { type: 'string', description: '文件或目录，默认 .' },
              filePattern: { type: 'string', description: '如 *.ts' },
              isRegex: { type: 'boolean' },
              caseSensitive: { type: 'boolean' },
              maxMatches: { type: 'integer', description: '默认 60，最多 150 行' },
            },
            required: ['query'],
          },
        }),
        async (args, ctx) => {
          const query = String(args.query ?? '');
          if (!query) throw new Error('query 不能为空');
          const relStart = String(args.path ?? '.');
          const isRegex = Boolean(args.isRegex);
          const caseSensitive = Boolean(args.caseSensitive);
          const maxMatches = Math.min(Math.max(Number(args.maxMatches ?? 60), 1), 150);
          const fileFilter = args.filePattern ? globToRegExp(String(args.filePattern)) : null;

          let matcher: RegExp;
          try {
            const src = isRegex ? query : query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
            matcher = new RegExp(src, caseSensitive ? '' : 'i');
          } catch (err) {
            throw new Error(`无效的正则表达式: ${err instanceof Error ? err.message : String(err)}`);
          }

          const wsRoot = await fs
            .realpath(path.resolve(ctx.workspaceDir))
            .catch(() => path.resolve(ctx.workspaceDir));
          const target = await resolveSearchPath(ctx.workspaceDir, relStart, ctx.allowOutsideWorkspace);
          const displayRoot = ctx.allowOutsideWorkspace && path.isAbsolute(relStart) ? path.dirname(target) : wsRoot;
          const matches: Array<{ path: string; line: number; text: string }> = [];
          let scannedFiles = 0;

          async function scanFile(fullPath: string) {
            if (matches.length >= maxMatches || scannedFiles >= 800) return;
            const relPath = path.relative(displayRoot, fullPath).split(path.sep).join('/');
            if (fileFilter && !fileFilter.test(path.basename(fullPath)) && !fileFilter.test(relPath)) {
              return;
            }
            const st = await fs.stat(fullPath).catch(() => null);
            if (!st || !st.isFile() || st.size > 1024 * 1024) return;
            ctx.onAccess?.('read', relPath);
            const buf = await fs.readFile(fullPath).catch(() => null);
            if (!buf || isLikelyBinary(buf)) return;
            scannedFiles++;
            const lines = buf.toString('utf8').split(/\r?\n/);
            for (let i = 0; i < lines.length; i++) {
              if (matches.length >= maxMatches) break;
              if (matcher.test(lines[i])) {
                matches.push({
                  path: relPath,
                  line: i + 1,
                  text: lines[i].trim().slice(0, 260),
                });
              }
            }
          }

          async function walk(dir: string, depth: number) {
            if (depth > 12 || matches.length >= maxMatches || scannedFiles >= 800) return;
            const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
            for (const entry of entries) {
              if (matches.length >= maxMatches || scannedFiles >= 800) break;
              if (IGNORED_DIRS.has(entry.name)) continue;
              const full = path.join(dir, entry.name);
              if (entry.isDirectory()) await walk(full, depth + 1);
              else if (entry.isFile()) await scanFile(full);
            }
          }

          const st = await fs.stat(target).catch(() => null);
          if (!st) throw new Error(`路径不存在: ${relStart}`);
          if (st.isFile()) await scanFile(target);
          else await walk(target, 1);

          return {
            output: { query, scannedFiles, count: matches.length, matches },
            summary: `在 ${scannedFiles} 个文件中找到 ${matches.length} 处 "${query.slice(0, 30)}"`,
          };
        },
      );
    },
  };
}
