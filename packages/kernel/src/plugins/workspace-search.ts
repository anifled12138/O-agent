import { promises as fs } from 'node:fs';
import path from 'node:path';
import type { KernelPlugin } from '../microkernel.js';
import { BinaryFileError, inlineBudget, previewRows, scanText, statWithHints, walkWorkspace, makeCoreContract, safeResolveReal } from './shared.js';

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

function diagnostics(root: string) {
  const readErrors: Array<{path: string; error: string}> = [];
  const display = (file: string) => path.relative(root, file).split(path.sep).join('/');
  const record = (file: string, error: unknown) => readErrors.push({ path: display(file), error: String(error) });
  return { readErrors, display, record };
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
          description: '通配查找，跳过依赖和构建目录。可指定 .o-artifacts。超长结果另存。',
          inputSchema: {
            type: 'object',
            properties: {
              pattern: { type: 'string', description: '如 **/*.ts' },
              path: { type: 'string', description: '子目录，默认 .' },
              maxResults: { type: 'integer', description: '预览条数' },
            },
            required: ['pattern'],
          },
        }),
        async (args, ctx) => {
          const pattern = String(args.pattern ?? '').trim();
          if (!pattern) throw new Error('pattern 不能为空');
          const relRoot = String(args.path ?? '.');
          const maxResults = Number(args.maxResults ?? Infinity);
          if (maxResults < 1) throw new Error('Invalid maxResults');
          const wsRoot = await resolveSearchPath(ctx.workspaceDir, '.', ctx.allowOutsideWorkspace);
          const startDir = await resolveSearchPath(ctx.workspaceDir, relRoot, ctx.allowOutsideWorkspace);
          const displayRoot = ctx.allowOutsideWorkspace && path.isAbsolute(relRoot) ? startDir : wsRoot;
          const regex = globToRegExp(pattern.includes('/') ? pattern : `**/${pattern}`);
          const baseRegex = globToRegExp(pattern);
          const matches: Array<{ path: string; size: number }> = [];

          const { readErrors, display, record } = diagnostics(displayRoot);
          for await (const { full, entry } of walkWorkspace(startDir, ctx.signal, record)) {
            if (!entry.isFile()) continue;
            const name = display(full);
            if (!regex.test(name) && !baseRegex.test(entry.name)) continue;
            ctx.onAccess?.('read', name);
            const st = await fs.stat(full).catch(error => { record(full, error); });
            if (st) matches.push({ path: name, size: st.size });
          }
          const page = previewRows(matches, inlineBudget(ctx), maxResults);
          return {
            output: { pattern, count: page.items.length, totalCount: matches.length, matches: page.items,
              truncated: page.truncated, skippedFiles: readErrors.length, readErrors },
            artifactOutput: page.artifactOutput,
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
          description: '逐行搜 UTF-8，默认字面量忽略大小写。可指定 .o-artifacts。返回命中片段和读取错误，超长另存完整行。文件不存在时提示相近的同目录文件名。',
          inputSchema: {
            type: 'object',
            properties: {
              query: { type: 'string' },
              path: { type: 'string', description: '文件或目录，默认 .' },
              filePattern: { type: 'string', description: '如 *.ts' },
              isRegex: { type: 'boolean' },
              caseSensitive: { type: 'boolean' },
              maxMatches: { type: 'integer', description: '预览行数' },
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
          const maxMatches = Number(args.maxMatches ?? Infinity);
          if (maxMatches < 1) throw new Error('Invalid maxMatches');
          const fileFilter = args.filePattern ? globToRegExp(String(args.filePattern)) : null;

          let matcher: RegExp;
          try {
            const src = isRegex ? query : query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
            matcher = new RegExp(src, caseSensitive ? '' : 'i');
          } catch (err) {
            throw new Error(`无效的正则表达式: ${err instanceof Error ? err.message : String(err)}`);
          }

          const wsRoot = await resolveSearchPath(ctx.workspaceDir, '.', ctx.allowOutsideWorkspace);
          const target = await resolveSearchPath(ctx.workspaceDir, relStart, ctx.allowOutsideWorkspace);
          const st = await statWithHints(ctx.workspaceDir, target);
          const displayRoot = ctx.allowOutsideWorkspace && path.isAbsolute(relStart)
            ? (st.isDirectory() ? target : path.dirname(target)) : wsRoot;
          const { readErrors, display, record } = diagnostics(displayRoot);
          const matches: Array<{ path: string; line: number; column: number; text: string }> = [];
          let scannedFiles = 0, binaryFiles = 0;
          async function scanFile(file: string) {
            const name = display(file);
            if (fileFilter && !fileFilter.test(path.basename(file)) && !fileFilter.test(name)) return;
            ctx.onAccess?.('read', name);
            const checkpoint = matches.length;
            try {
              await scanText(file, (text, line) => {
                const hit = matcher.exec(text);
                if (hit) matches.push({ path: name, line, column: hit.index + 1, text });
              }, ctx.signal);
              scannedFiles++;
            } catch (error) {
              ctx.signal?.throwIfAborted();
              matches.length = checkpoint;
              if (error instanceof BinaryFileError) binaryFiles++;
              else record(file, error);
            }
          }
          if (st.isFile()) await scanFile(target);
          else for await (const { full, entry } of walkWorkspace(target, ctx.signal, record)) {
            if (entry.isFile()) await scanFile(full);
          }
          // Preserve the tool's published snippet width, extending it for long hits.
          // The artifact always contains the complete original matching lines.
          let shortened = false;
          const snippets = matches.map(row => {
            const hit = matcher.exec(row.text)!;
            const width = Math.max(260, hit[0].length);
            if (row.text.length <= width) return row;
            shortened = true;
            const offset = Math.max(0, Math.min(row.text.length - width,
              hit.index - Math.floor((width - hit[0].length) / 2)));
            return { ...row, text: row.text.slice(offset, offset + width), startColumn: offset + 1 };
          });
          const page = previewRows(snippets, inlineBudget(ctx), maxMatches);
          const truncated = shortened || page.truncated;
          return {
            output: { query, scannedFiles, count: page.items.length, totalCount: matches.length, matches: page.items,
              truncated, skippedFiles: binaryFiles + readErrors.length, readErrors },
            artifactOutput: truncated ? matches.map(m => m.path + ':' + m.line + ':' + m.text).join('\n') : undefined,
            summary: `在 ${scannedFiles} 个文件中找到 ${matches.length} 处 "${query}"`,
          };
        },
      );
    },
  };
}
