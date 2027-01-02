import path from 'node:path';
import { promises as fs } from 'node:fs';
import type { Hono } from 'hono';
import { safeResolveReal } from '@harness/kernel';
import { loadWorkspaceProjectContext } from '../workspace-context.js';
import { IGNORED_FS, type ServerRouteContext } from './context.js';

function range(query: Record<string, string>) {
  const offset = Number(query.offset ?? 0);
  const limit = query.limit === undefined ? undefined : Number(query.limit);
  if (!Number.isSafeInteger(offset) || offset < 0 ||
    (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 1))) return;
  return { offset, limit };
}

function remoteWorkspacePath(input: string): string | undefined {
  // The connected node may run Windows even when the server runs Linux.
  const relative = input.replaceAll('\\', '/');
  if (!relative || relative.includes('\0') || relative.split('/').includes('..')) return;
  const normalized = path.posix.normalize(relative);
  if (path.win32.isAbsolute(normalized) || normalized.startsWith('..')) return;
  return normalized.replace(/\/$/, '');
}

// Offsets are bytes. Round the end up to a complete UTF-8 scalar to guarantee progress.
function preview(bytes: Buffer, offset: number, totalBytes: number, limit?: number) {
  let end = Math.min(bytes.length, limit ?? bytes.length);
  while (end < bytes.length && (bytes[end] & 0xc0) === 0x80) end++;
  return { content: bytes.toString('utf8', 0, end), offset, totalBytes,
    nextOffset: offset + end, truncated: offset + end < totalBytes };
}
export function registerWorkspaceRoutes(app: Hono, ctx: ServerRouteContext): void {
  // 8. Real Workspace File Browser & Preview (supports both local and connected remote nodes!)
  app.get('/api/v2/sessions/:id/files', async (c) => {
    const session = ctx.store.getSession(c.req.param('id'));
    if (!session) return c.json({ error: '会话不存在' }, 404);
    const page = range(c.req.query());
    if (!page) return c.json({ error: 'Invalid offset or limit' }, 400);
    const { offset, limit } = page;
    const dir = c.req.query('dir') || '.';
    if (dir.split(/[\\/]/).some(part => IGNORED_FS.has(part))) return c.json({ error: 'Excluded directory' }, 400);
    if (session.executionNodeId !== ctx.config.runtimeId) {
      const normalized = remoteWorkspacePath(dir);
      if (normalized === undefined) return c.json({ error: '路径越界被拒绝' }, 400);
      try {
        const remote = await ctx.dispatchToLocalNode<{
          workspaceDir: string;
          files: Array<{ path: string; size: number; modifiedAt: string }>;
        }>(session.executionNodeId, {
          type: 'remote.fs_list',
          workspaceDir: session.workspaceDir,
        });
        const prefix = normalized === '.' ? '' : normalized + '/';
        const matches = remote.files.filter(file => file.path.startsWith(prefix));
        const files = matches.slice(offset, limit === undefined ? undefined : offset + limit);
        // Legacy connected nodes do not attest completeness of their scan.
        return c.json({ ...remote, files, offset, totalScanned: matches.length,
          truncated: offset + files.length < matches.length || !('totalScanned' in remote) });
      } catch (err) {
        return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
      }
    }
    const root = path.resolve(session.workspaceDir);
    const files: Array<{ path: string; size: number; modifiedAt: string }> = [];

    try {
      await fs.mkdir(root, { recursive: true });
      const realRoot = await fs.realpath(root).catch(() => root);
      const start = await safeResolveReal(realRoot, dir);
      const directories = [start];
      while (directories.length) {
        c.req.raw.signal.throwIfAborted();
        const current = directories.pop()!;
        for (const entry of await fs.readdir(current, { withFileTypes: true })) {
          if (IGNORED_FS.has(entry.name)) continue;
          const full = path.join(current, entry.name);
          if (entry.isDirectory()) directories.push(full);
          else if (entry.isFile()) {
            const st = await fs.stat(full);
            files.push({ path: path.relative(realRoot, full).split(path.sep).join('/'),
              size: st.size, modifiedAt: st.mtime.toISOString() });
          }
        }
      }
      files.sort((a, b) => a.path.localeCompare(b.path));
      const items = files.slice(offset, limit === undefined ? undefined : offset + limit);
      return c.json({ workspaceDir: root, files: items, offset, totalScanned: files.length,
        truncated: offset + items.length < files.length });
    } catch (error) {
      return c.json({ error: String(error) }, 400);
    }
  });

  app.get('/api/v2/sessions/:id/file', async (c) => {
    const session = ctx.store.getSession(c.req.param('id'));
    if (!session) return c.json({ error: '会话不存在' }, 404);
    const rel = c.req.query('path') ?? '';
    const page = range(c.req.query());
    if (!page) return c.json({ error: 'Invalid offset or limit' }, 400);
    const { offset, limit } = page;
    if (session.executionNodeId !== ctx.config.runtimeId) {
      if (remoteWorkspacePath(rel) === undefined) return c.json({ error: '路径越界被拒绝' }, 400);
      try {
        const remote = await ctx.dispatchToLocalNode<{ path: string; content: string }>(
          session.executionNodeId,
          {
            type: 'remote.fs_read',
            relPath: rel,
            workspaceDir: session.workspaceDir,
          },
        );
        const bytes = Buffer.from(remote.content);
        if (offset > bytes.length) return c.json({ error: 'Offset exceeds file size' }, 416);
        const view = preview(bytes.subarray(offset), offset, bytes.length, limit);
        return c.json({ path: rel, ...view, totalBytes: null, truncated: view.truncated || null });
      } catch (err) {
        return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
      }
    }
    try {
      const abs = await safeResolveReal(session.workspaceDir, rel);
      const st = await fs.stat(abs);
      if (!st.isFile()) return c.json({ error: '目标不是常规文件' }, 400);
      if (offset > st.size) return c.json({ error: 'Offset exceeds file size' }, 416);
      const file = await fs.open(abs, 'r');
      try {
        // A UTF-8 scalar occupies at most four bytes, so read ahead one scalar.
        const size = Math.min(st.size - offset, limit === undefined ? st.size : limit + 4);
        const bytes = Buffer.alloc(size);
        let read = 0;
        while (read < size) {
          c.req.raw.signal.throwIfAborted();
          const result = await file.read(bytes, read, size - read, offset + read);
          if (!result.bytesRead) return c.json({ error: 'File changed while reading' }, 409);
          read += result.bytesRead;
        }
        return c.json({ path: rel, ...preview(bytes, offset, st.size, limit) });
      } finally { await file.close(); }
    } catch (err) {
      const msg = err instanceof Error ? err.message : '';
      if (msg.includes('越界')) return c.json({ error: msg }, 400);
      return c.json({ error: '无法读取文件' }, 404);
    }
  });

  app.get('/api/v2/sessions/:id/workspace-context', async (c) => {
    const session = ctx.store.getSession(c.req.param('id'));
    if (!session) return c.json({ error: '会话不存在' }, 404);
    if (session.executionNodeId !== ctx.config.runtimeId) {
      return c.json({ rulesFile: null, skills: [] });
    }
    let contextWindow: number | undefined;
    try {
      contextWindow = ctx.resolveModelClient(session.providerId, session.model).config.contextWindow;
    } catch {
      // Project discovery is also available before the first provider is configured.
    }
    const workspaceCtx = await loadWorkspaceProjectContext(session.workspaceDir, ctx.config.dataDir, { contextWindow, bundles: ctx.pluginBundleManager.listBundles() });
    return c.json(workspaceCtx);
  });
}
