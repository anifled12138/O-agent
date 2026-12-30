import path from 'node:path';
import { promises as fs } from 'node:fs';
import type { Hono } from 'hono';
import { newId } from '@harness/protocol';
import { captureWorkspaceSnapshot, restoreWorkspaceSnapshot } from '@harness/dag';
import type { ChatSession } from '../store.js';
import type { ServerRouteContext } from './context.js';

export function registerSessionSnapshots(app: Hono, ctx: ServerRouteContext): void {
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
    const { messageId } = (await c.req.json().catch(() => ({}))) as { messageId?: string };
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
      ctx.store.saveSession(forked);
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
    const { messageId } = (await c.req.json()) as { messageId: string };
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

        let restoredFiles = false;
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
              restoredFiles = true;
            } catch (err) {
              const msg = err instanceof Error ? err.message : String(err);
              if (/conflict|postimage|Incomplete/i.test(msg)) {
                return c.json({ error: `工作区存在外部修改冲突，已拒绝撤回以保护用户改动：${msg}` }, 409);
              }
              return c.json({ error: msg }, 400);
            }
          }
        }

        ctx.store.deleteMessagesFrom(session.id, messageId);
        const remaining = ctx.store.listMessages(session.id);
        if (
          session.compactedUpToMessageId &&
          !remaining.some((m) => m.id === session.compactedUpToMessageId)
        ) {
          session.compactedSummary = undefined;
          session.compactedUpToMessageId = undefined;
        }
        session.updatedAt = new Date().toISOString();
        ctx.store.saveSession(session);
        return c.json({ ok: true, restoredFiles, messages: remaining });
      });
    } catch (error) {
      return c.json({ error: String(error) }, 409);
    }
  });
}
