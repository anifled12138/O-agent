import path from 'node:path';
import { promises as fs } from 'node:fs';
import type { Hono } from 'hono';
import { safeResolveReal } from '@harness/kernel';
import { loadWorkspaceProjectContext } from '../workspace-context.js';
import { IGNORED_FS, type ServerRouteContext } from './context.js';

export function registerWorkspaceRoutes(app: Hono, ctx: ServerRouteContext): void {
  // 8. Real Workspace File Browser & Preview (supports both local and connected remote nodes!)
  app.get('/api/v2/sessions/:id/files', async (c) => {
    const session = ctx.store.getSession(c.req.param('id'));
    if (!session) return c.json({ error: '会话不存在' }, 404);
    if (session.executionNodeId !== ctx.config.runtimeId) {
      try {
        const remote = await ctx.dispatchToLocalNode<{
          workspaceDir: string;
          files: Array<{ path: string; size: number; modifiedAt: string }>;
        }>(session.executionNodeId, {
          type: 'remote.fs_list',
          workspaceDir: session.workspaceDir,
        });
        return c.json(remote);
      } catch (err) {
        return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
      }
    }
    const root = path.resolve(session.workspaceDir);
    const files: Array<{ path: string; size: number; modifiedAt: string }> = [];

    async function walk(dir: string, depth: number) {
      if (depth > 4 || files.length >= 200) return;
      const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
      for (const e of entries) {
        if (files.length >= 200) break;
        if (IGNORED_FS.has(e.name)) continue;
        const full = path.join(dir, e.name);
        if (e.isDirectory()) {
          await walk(full, depth + 1);
        } else if (e.isFile()) {
          const st = await fs.stat(full).catch(() => null);
          if (st) {
            files.push({
              path: path.relative(root, full).split(path.sep).join('/'),
              size: st.size,
              modifiedAt: st.mtime.toISOString(),
            });
          }
        }
      }
    }

    await fs.mkdir(root, { recursive: true });
    await walk(root, 1);
    return c.json({ workspaceDir: root, files: files.sort((a, b) => a.path.localeCompare(b.path)) });
  });

  app.get('/api/v2/sessions/:id/file', async (c) => {
    const session = ctx.store.getSession(c.req.param('id'));
    if (!session) return c.json({ error: '会话不存在' }, 404);
    const rel = c.req.query('path') ?? '';
    if (session.executionNodeId !== ctx.config.runtimeId) {
      try {
        const remote = await ctx.dispatchToLocalNode<{ path: string; content: string }>(
          session.executionNodeId,
          {
            type: 'remote.fs_read',
            relPath: rel,
            workspaceDir: session.workspaceDir,
          },
        );
        return c.json(remote);
      } catch (err) {
        return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
      }
    }
    try {
      const abs = await safeResolveReal(session.workspaceDir, rel);
      const st = await fs.stat(abs);
      if (!st.isFile()) return c.json({ error: '目标不是常规文件' }, 400);
      if (st.size > 4 * 1024 * 1024) return c.json({ error: '文件过大，超过预览上限' }, 400);
      const content = await fs.readFile(abs, 'utf8');
      return c.json({ path: rel, content: content.slice(0, 100_000) });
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
    const workspaceCtx = await loadWorkspaceProjectContext(session.workspaceDir, ctx.config.dataDir, { contextWindow });
    return c.json(workspaceCtx);
  });
}
