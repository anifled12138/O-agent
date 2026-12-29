import path from 'node:path';
import { promises as fs } from 'node:fs';
import type { Hono } from 'hono';
import { newId, type MessageAttachment } from '@harness/protocol';
import { safeResolveReal } from '@harness/kernel';
import { normalizeRunBudget, type ContextCompactorService } from '@harness/runtime';
import type { ApprovalDecision } from '../approval.js';
import { compactSessionContext, parseCompactionOptions } from '../compaction.js';
import { runRealAgentTurn } from '../agent-runner.js';
import type { ServerRouteContext } from './context.js';
import { streamSession } from './sessions-stream.js';

export function registerSessionChat(app: Hono, ctx: ServerRouteContext): void {
  // Detached Background Streaming Chat Turn (SSE with disconnect resilience)
  app.post('/api/v2/sessions/:id/chat', async (c) => {
    if (ctx.store.runtime.pendingEffects(c.req.param('id')).length && !ctx.runManager.isRunning(c.req.param('id'))) {
      return c.json({ error: 'needs_reconciliation: 请先核实外部操作结果' }, 409);
    }
    const session = ctx.store.getSession(c.req.param('id'));
    if (!session) return c.json({ error: '会话不存在' }, 404);
    const body = (await c.req.json()) as {
      content: string;
      budget?: Parameters<typeof normalizeRunBudget>[0];
      taskMode?: 'continue' | 'new';
      effort?: string;
      attachments?: MessageAttachment[];
      providerId?: string;
      model?: string;
    };
    if (!body.content?.trim() && (!body.attachments || body.attachments.length === 0)) {
      return c.json({ error: '消息不能为空' }, 400);
    }

    let budget;
    let modelClient;
    try {
      if (body.taskMode !== undefined && body.taskMode !== 'continue' && body.taskMode !== 'new') {
        return c.json({ error: 'Invalid taskMode' }, 400);
      }
      budget = normalizeRunBudget(body.budget, true);
      modelClient = ctx.resolveModelClient(
        body.providerId ?? session.providerId,
        body.model ?? session.model,
        body.effort,
      );
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
    }

    if (
      (body.providerId && body.providerId !== session.providerId) ||
      (body.model && body.model !== session.model)
    ) {
      if (body.providerId) session.providerId = body.providerId;
      if (body.model) session.model = body.model;
      ctx.store.saveSession(session);
    }

    ctx.asyncCoordinator.resetWakeupCounter(session.id);

    try {
      ctx.runManager.startRun(session.id, async ({ signal, emit }) => {
        await runRealAgentTurn({
          interactive: true,
          session,
          budget,
          taskMode: body.taskMode,
          userContent: body.content?.trim() || '请查看我发送的附件。',
          attachments: body.attachments,
          modelClient,
          kernel: ctx.kernel,
          bootstrap: ctx.bootstrap,
          toolManager: ctx.toolManager,
          branchManager: ctx.branchManager,
          scheduler: ctx.scheduler,
          remoteToolExecutor: ctx.buildRemoteToolExecutor(session),
          approvalBroker: ctx.approvalBroker,
          interactionBroker: ctx.interactionBroker,
          globalDataDir: ctx.config.dataDir,
          steeringQueue: ctx.runManager.steeringQueue,
          hooks: ctx.runtimeHooks,
          store: ctx.store,
          signal,
          emit,
        });
      });
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 409);
    }

    return streamSession(c, ctx, session.id);
  });

  // Reconnect to an in-flight background run and replay missed events
  app.get('/api/v2/sessions/:id/stream', (c) => {
    const id = c.req.param('id');
    const from = Number(c.req.query('from') ?? 0) || 0;
    return streamSession(c, ctx, id, from);
  });

  // Resolve an in-flight tool approval card (scoped strictly to session :id)
  app.post('/api/v2/sessions/:id/approvals/:approvalId', async (c) => {
    const sessionId = c.req.param('id');
    const approvalId = c.req.param('approvalId');
    const body = (await c.req.json()) as { decision: ApprovalDecision };
    if (!['allow', 'allow_auto', 'deny'].includes(body.decision)) {
      return c.json({ error: '无效的审批决定' }, 400);
    }
    const ok = ctx.approvalBroker.resolve(approvalId, body.decision, sessionId);
    if (!ok) return c.json({ error: '该审批请求已过期或已处理' }, 404);
    return c.json({ ok: true });
  });

  // Resolve an in-flight structured question card (ask_user plugin, scoped strictly to session :id)
  app.post('/api/v2/sessions/:id/questions/:questionId', async (c) => {
    const sessionId = c.req.param('id');
    const questionId = c.req.param('questionId');
    const body = (await c.req.json()) as { answer: string };
    const answer = String(body.answer ?? '').trim();
    if (!answer) return c.json({ error: '回答不能为空' }, 400);
    const ok = ctx.interactionBroker.answer(questionId, answer, sessionId);
    if (!ok) return c.json({ error: '该反问卡片已过期或已回复' }, 404);
    return c.json({ ok: true });
  });

  // Upload image or workspace file attachment (up to 10 MiB)
  app.post('/api/v2/sessions/:id/attachments', async (c) => {
    const session = ctx.store.getSession(c.req.param('id'));
    if (!session) return c.json({ error: '会话不存在' }, 404);
    const body = (await c.req.json()) as {
      name: string;
      mimeType?: string;
      base64: string;
    };
    if (!body.name || !body.base64) {
      return c.json({ error: '缺少文件名或内容' }, 400);
    }
    const rawBase64 = body.base64.includes(',') ? body.base64.split(',').pop()! : body.base64;
    const buf = Buffer.from(rawBase64, 'base64');
    if (buf.length > 10 * 1024 * 1024) {
      return c.json({ error: '单个附件不能超过 10 MB' }, 400);
    }
    const mimeType = body.mimeType || 'application/octet-stream';
    const isImage = mimeType.startsWith('image/');
    const safeName = path.basename(body.name).replace(/[^a-zA-Z0-9._\-\u4e00-\u9fa5]/g, '_') || 'file';
    const subDir = isImage ? '.o-attachments' : 'uploads';
    const uniqueName = `${Date.now().toString(36)}_${safeName}`;
    const relPath = `${subDir}/${uniqueName}`;
    const absPath = await safeResolveReal(session.workspaceDir, relPath);
    await fs.mkdir(path.dirname(absPath), { recursive: true });
    await fs.writeFile(absPath, buf);

    const attachment: MessageAttachment = {
      id: newId('att'),
      name: safeName,
      mimeType,
      size: buf.length,
      kind: isImage ? 'image' : 'file',
      relPath,
      dataUrl: isImage && buf.length <= 2 * 1024 * 1024 ? `data:${mimeType};base64,${rawBase64}` : undefined,
    };
    return c.json({ ok: true, attachment });
  });

  // Optional { focus, keepRecentCount }. Savings compare estimated active context before and after.
  app.post('/api/v2/sessions/:id/compact', async (c) => {
    const id = c.req.param('id');
    let options;
    try {
      const raw = await c.req.text();
      options = parseCompactionOptions(raw.trim() ? JSON.parse(raw) : {});
    } catch (error) {
      return c.json({ error: String(error) }, 400);
    }
    const session = ctx.store.getSession(id);
    if (!session) return c.json({ error: '会话不存在' }, 404);
    const service = ctx.kernel.getService<ContextCompactorService>('context.compactor');
    if (!service) return c.json({ error: '上下文压缩插件未启用' }, 409);
    let modelClient;
    try {
      modelClient = ctx.resolveModelClient(session.providerId, session.model);
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
    }
    try {
      const result = await ctx.runManager.withIdleSession(id, async () => {
        ctx.store.workspace.assertNoRewrite(id);
        ctx.store.runtime.assertReconciled(id);
        if (ctx.store.runtime.getActiveLease(id)) throw new Error('会话正在运行');
        if (session.activeBranchId || ctx.store.runtime.hasHiddenTurns(id)) {
          throw new Error('分支隔离或隐藏历史期间不可压缩会话');
        }
        return compactSessionContext({
          ...options, store: ctx.store, service, session, messages: ctx.store.listMessages(id),
          modelClient, taskState: ctx.store.runtime.getLatestRun(id)?.taskState, signal: c.req.raw.signal,
        });
      });
      if (result.compacted && ctx.store.getSession(id)?.compactedSummary !== result.summary) {
        throw new Error('压缩摘要回读不一致');
      }
      const before = result.beforeTokens ?? 0;
      const savedTokens = Math.max(0, before - (result.afterTokens ?? 0));
      const savedPercent = before > 0 ? Math.min(100, Math.round(100 * savedTokens / before)) : 0;
      return c.json({ ok: result.compacted, ...result, savedTokens, savedPercent });
    } catch (error) {
      return c.json({ error: String(error) }, 409);
    }
  });
}

export function registerSessionControls(app: Hono, ctx: ServerRouteContext): void {
  // Stop an active generation explicitly
  app.post('/api/v2/sessions/:id/stop', (c) => {
    const id = c.req.param('id');
    ctx.asyncCoordinator.cancelPendingWakeups(id);
    const requested = ctx.runManager.stopRun(id);
    return c.json({ status: requested ? 'stop_requested' : 'idle' });
  });

  // Inject real-time steering guidance or queue a follow-up instruction
  app.post('/api/v2/sessions/:id/steer', async (c) => {
    const id = c.req.param('id');
    const session = ctx.store.getSession(id);
    if (!session) return c.json({ error: '会话不存在' }, 404);
    const body = (await c.req.json()) as { content?: string; mode?: 'steer' | 'follow_up' };
    const content = String(body.content ?? '').trim();
    if (!content) return c.json({ error: '引导指令内容不能为空' }, 400);
    const mode = body.mode === 'follow_up' ? 'follow_up' : 'steer';
    const running = ctx.runManager.isRunning(id);
    if (!running && mode === 'follow_up') return c.json({ error: 'Session is idle' }, 409);
    const item = ctx.runManager.steer(id, content, mode);
    return c.json({
      ok: true,
      item,
      pending: ctx.runManager.listPendingSteering(id),
      delivery: !running ? 'queued_for_resume' : mode === 'steer' ? 'next_step' : 'after_run',
    });
  });
}
