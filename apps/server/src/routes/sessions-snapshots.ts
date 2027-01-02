import path from 'node:path';
import { promises as fs } from 'node:fs';
import type { Hono } from 'hono';
import { newId } from '@harness/protocol';
import {
  captureWorkspaceSnapshot, manifestHash, restoreWorkspaceSnapshot, rollbackSelectedPaths,
  workspaceCAS, type WorkspaceManifest,
} from '@harness/dag';
import type { ChatSession, StoredCheckpoint } from '../store.js';
import type { ServerRouteContext } from './context.js';

function isMessageRequest(body: unknown): body is { messageId?: unknown } {
  return body !== null && typeof body === 'object' && !Array.isArray(body);
}

function validMessageId(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== '';
}

function checkpointManifest(ckpt: StoredCheckpoint): WorkspaceManifest | undefined {
  // Agent checkpoints store cas: references, while manifests contain bare SHA-256 digests.
  const files: Record<string, string> = Object.create(null);
  for (const [name, ref] of Object.entries(ckpt.snapshot)) {
    if (!name || typeof ref !== 'string') return;
    const digest = ref.replace(/^cas:/, '');
    if (!/^[a-f0-9]{64}$/.test(digest)) return;
    files[name] = digest;
  }
  if (manifestHash(files) !== ckpt.workspaceTreeHash) return;
  return { files, captureStatus: 'complete', skipped: [], workspaceTreeHash: ckpt.workspaceTreeHash };
}

export function registerSessionSnapshots(app: Hono, ctx: ServerRouteContext): void {
  app.get('/api/v2/sessions/:id/checkpoints/:checkpointId/files', async (c) => {
    const session = ctx.store.getSession(c.req.param('id'));
    if (!session) return c.json({ error: '会话不存在' }, 404);
    const ckpt = ctx.store.getCheckpoint(c.req.param('checkpointId'));
    if (!ckpt || ckpt.sessionId !== session.id) return c.json({ error: '检查点不存在' }, 404);
    if (session.executionNodeId !== ctx.config.runtimeId) return c.json({ error: '仅支持本地工作区' }, 409);
    const target = checkpointManifest(ckpt);
    if (!target) return c.json({ error: '检查点不完整或已损坏' }, 409);

    // Resolve first because CAS capture would otherwise create a missing workspace.
    const root = await fs.realpath(session.workspaceDir);
    const current = await workspaceCAS().capture(root, true);
    if (current.captureStatus !== 'complete') return c.json({ error: '工作区快照不完整' }, 409);
    const names = Object.keys(target.files);
    const changes = [];
    for (const path of [...new Set([...names, ...Object.keys(current.files)])].sort()) {
      if (target.files[path] === current.files[path]) continue;
      const kind = !target.files[path] ? 'added_since_checkpoint'
        : !current.files[path] ? 'deleted_since_checkpoint' : 'modified';
      changes.push({ path, kind });
    }
    return c.json({
      ok: true, checkpointId: ckpt.id, createdAt: ckpt.createdAt,
      workspaceTreeHash: ckpt.workspaceTreeHash, snapshotFileCount: names.length, changes,
    });
  });

  app.post('/api/v2/sessions/:id/checkpoints/:checkpointId/rollback-paths', async (c) => {
    const id = c.req.param('id');
    const body = await c.req.json<{ paths?: unknown; force?: unknown }>().catch(() => null);
    const paths = body?.paths;
    if (!Array.isArray(paths) || !paths.length || !paths.every(p => typeof p === 'string' && p.trim()) ||
        (body?.force !== undefined && typeof body.force !== 'boolean')) {
      return c.json({ error: '请提供非空文件路径列表和可选的布尔值 force' }, 400);
    }
    try {
      return await ctx.runManager.withIdleSession(id, async () => {
        const session = ctx.store.getSession(id);
        if (!session) return c.json({ error: '会话不存在' }, 404);
        if (session.executionNodeId !== ctx.config.runtimeId) return c.json({ error: '仅支持本地工作区' }, 409);
        if (session.executionNodeId !== ctx.config.runtimeId) return c.json({ error: '请在原设备恢复' }, 409);
        ctx.store.runtime.assertReconciled(id);
        ctx.store.workspace.assertNoRewrite(id);
        if (session.activeBranchId || ctx.store.runtime.getActiveLease(id))
          return c.json({ error: '会话正在运行或处于分支隔离状态' }, 409);
        const ckpt = ctx.store.getCheckpoint(c.req.param('checkpointId'));
        if (!ckpt || ckpt.sessionId !== session.id) return c.json({ error: '检查点不存在' }, 404);
        const target = checkpointManifest(ckpt);
        if (!target) return c.json({ error: '检查点不完整或已损坏' }, 409);
        const targetSnapshotId = await workspaceCAS().put(Buffer.from(JSON.stringify(target)));
        let result;
        try {
          result = await rollbackSelectedPaths({
            root: session.workspaceDir, targetSnapshotId, includePaths: paths,
            baseline: session.lastWorkspaceManifest, preserveUntouched: true, force: body?.force === true,
          });
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          if (/越界|symlink|Path changed|Expected regular file|Ambiguous Windows selection|Snapshot path case mismatch|Unobserved snapshot path|ENOTDIR|ELOOP/i.test(message))
            return c.json({ error: message }, 400);
          throw error;
        }
        if (!result.ok && result.status === 'conflict')
          return c.json({ ...result, error: '所选文件存在外部修改冲突，已拒绝覆盖以保护用户改动' }, 409);

        const postSnap = await captureWorkspaceSnapshot(session.workspaceDir);
        if (postSnap.captureStatus !== 'complete')
          return c.json({ ok: false, error: '所选文件已回滚，但工作区快照不完整，未更新基线' }, 500);
        session.lastWorkspaceManifest = postSnap.manifest;
        session.updatedAt = new Date().toISOString();
        ctx.store.withSessionWrite(() => {
          ctx.store.updateSessionWorkspace(session.id, { lastWorkspaceManifest: session.lastWorkspaceManifest });
          if (ctx.store.getSession(id)?.lastWorkspaceManifest?.workspaceTreeHash !== postSnap.manifest.workspaceTreeHash)
            throw new Error('所选文件已回滚，但工作区基线回读不一致');
        });
        return c.json({ checkpointId: ckpt.id, ...result });
      });
    } catch (error) {
      return c.json({ ok: false, error: String(error) }, 409);
    }
  });

  // Non-destructive Session Fork (tree-structured conversation + workspace branching)
  app.post('/api/v2/sessions/:id/fork', async (c) => {
    const session = ctx.store.getSession(c.req.param('id'));
    if (!session) return c.json({ error: '会话不存在' }, 404);
    try {
      ctx.store.runtime.assertReconciled(session.id);
      ctx.store.workspace.assertNoRewrite(session.id);
    } catch (error) {
      return c.json({ error: String(error) }, 409);
    }
    const raw = await c.req.text();
    let body: unknown;
    try {
      body = raw === '' ? {} : JSON.parse(raw);
    } catch {
      return c.json({ error: '无效的 messageId' }, 400);
    }
    if (!isMessageRequest(body) || (body.messageId !== undefined && !validMessageId(body.messageId)))
      return c.json({ error: '无效的 messageId' }, 400);
    const { messageId } = body;
    const allMsgs = ctx.store.listMessages(session.id);
    const cutIdx = messageId ? allMsgs.findIndex((m) => m.id === messageId) : allMsgs.length - 1;
    if (messageId && cutIdx < 0) return c.json({ error: '消息不存在' }, 404);

    const keptMsgs = allMsgs.slice(0, cutIdx + 1);
    const newSessionId = newId('sess');
    const newWsDir = path.join(ctx.getDefaultWorkspacesRoot(), newSessionId);
    await fs.mkdir(newWsDir, { recursive: true });

    // Restore exact workspace snapshot at fork point (or current workspace if forking from latest)
    let restoredFromCheckpoint = false;
    const nextMsg = allMsgs[cutIdx + 1];
    const ckptId = nextMsg?.checkpointId ?? allMsgs.slice(cutIdx + 1).find((m) => m.checkpointId)?.checkpointId;
    if (ckptId) {
      const ckpt = ctx.store.getCheckpoint(ckptId);
      if (ckpt) {
        await restoreWorkspaceSnapshot(newWsDir, ckpt.snapshot, ckpt.workspaceTreeHash);
        restoredFromCheckpoint = true;
      }
    }
    if (!restoredFromCheckpoint && session.executionNodeId === ctx.config.runtimeId) {
      const snap = await captureWorkspaceSnapshot(session.workspaceDir);
      await restoreWorkspaceSnapshot(newWsDir, snap.workspaceSnapshot, snap.workspaceTreeHash);
    }

    const now = new Date().toISOString();
    const copies = keptMsgs.map(m => ({ ...m, id: newId('msg'), sessionId: newSessionId }));
    const cutoff = copies[keptMsgs.findIndex(m => m.id === session.compactedUpToMessageId)];
    const forked: ChatSession = {
      ...session,
      compactedSummary: cutoff ? session.compactedSummary : undefined,
      compactedUpToMessageId: cutoff?.id,
      id: newSessionId,
      title: `${session.title}（分支）`,
      workspaceDir: newWsDir,
      executionNodeId: ctx.config.runtimeId,
      status: 'idle',
      createdAt: now,
      updatedAt: now,
    };
    const saved = ctx.store.withSessionWrite(() => {
      ctx.store.createSession(forked);
      for (const m of copies) ctx.store.saveMessage(m);
      const verified = ctx.store.getSession(newSessionId);
      if (!verified || verified.messageCount !== copies.length || verified.compactedUpToMessageId !== cutoff?.id) {
        throw new Error('分支历史或压缩边界回读不一致');
      }
      return verified;
    });
    return c.json({
      ok: true,
      session: saved,
      messageCount: keptMsgs.length,
      restoredFromCheckpoint,
    });
  });

  // 6. Real Checkpoint Rewind (restores workspace files + branches chat cleanly)
  app.post('/api/v2/sessions/:id/rewind', async (c) => {
    const id = c.req.param('id');
    const body: unknown = await c.req.json().catch(() => null);
    if (!isMessageRequest(body) || !validMessageId(body.messageId))
      return c.json({ error: '请提供有效的 messageId' }, 400);
    const { messageId } = body;
    try {
      return await ctx.runManager.withIdleSession(id, async () => {
        const session = ctx.store.getSession(id);
        if (!session) return c.json({ error: '会话不存在' }, 404);
        ctx.store.runtime.assertReconciled(id);
        ctx.store.workspace.assertNoRewrite(id);
        if (session.activeBranchId || ctx.store.runtime.getActiveLease(id))
          return c.json({ error: '会话正在运行或处于分支隔离状态' }, 409);
        const messages = ctx.store.listMessages(session.id);
        const idx = messages.findIndex((m) => m.id === messageId);
        if (idx < 0) return c.json({ error: '消息不存在' }, 404);

        const targetMsg = messages[idx];
        // Find checkpoint associated with this assistant message or the next assistant message
        const ckptId =
          targetMsg.checkpointId ??
          messages.slice(idx).find((m) => m.checkpointId)?.checkpointId;

        const previous = session.lastWorkspaceManifest;
        let restored: WorkspaceManifest | undefined;
        if (ckptId) {
          const ckpt = ctx.store.getCheckpoint(ckptId);
          if (ckpt) {
            try {
              await restoreWorkspaceSnapshot(
                session.workspaceDir,
                ckpt.snapshot,
                ckpt.workspaceTreeHash,
                session.lastWorkspaceManifest,
              );
            } catch (err) {
              const msg = err instanceof Error ? err.message : String(err);
              if (/conflict|postimage|Incomplete/i.test(msg)) {
                return c.json({ error: `工作区存在外部修改冲突，已拒绝撤回以保护用户改动：${msg}` }, 409);
              }
              return c.json({ error: msg }, 400);
            }
            const postSnap = await captureWorkspaceSnapshot(session.workspaceDir);
            if (postSnap.captureStatus !== 'complete' || postSnap.workspaceTreeHash !== ckpt.workspaceTreeHash)
              return c.json({ error: '文件已恢复，但工作区快照不完整或与检查点不一致，未更新会话' }, 500);
            restored = postSnap.manifest;
            session.lastWorkspaceManifest = restored;
          }
        }

        let remaining;
        try {
          remaining = ctx.store.withSessionWrite(() => {
            ctx.store.deleteMessagesFrom(id, messageId);
            const kept = ctx.store.listMessages(id);
            if (kept.length !== idx || kept.some((m, i) => m.id !== messages[i].id))
              throw new Error('撤回后消息历史回读不一致');
            if (session.compactedUpToMessageId && !kept.some(m => m.id === session.compactedUpToMessageId)) {
              ctx.store.clearCompaction(id);
              session.compactedSummary = undefined;
              session.compactedUpToMessageId = undefined;
            }
            session.updatedAt = new Date().toISOString();
            ctx.store.updateSessionWorkspace(session.id, { lastWorkspaceManifest: session.lastWorkspaceManifest });
            const saved = ctx.store.getSession(id);
            if (!saved || saved.lastWorkspaceManifest?.workspaceTreeHash !== session.lastWorkspaceManifest?.workspaceTreeHash)
              throw new Error('撤回后工作区基线回读不一致');
            return kept;
          });
        } catch (error) {
          // CAS refuses compensation if the workspace changed after restoration.
          if (restored && previous) {
            try {
              await workspaceCAS().apply(session.workspaceDir, restored, previous);
            } catch (rollbackError) {
              return c.json({ error: `撤回失败：${error}，工作区回滚失败：${rollbackError}` }, 500);
            }
          }
          return c.json({ error: String(error) }, 500);
        }
        return c.json({ ok: true, restoredFiles: !!restored, messages: remaining });
      });
    } catch (error) {
      return c.json({ error: String(error) }, 409);
    }
  });
}
