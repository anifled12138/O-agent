import { allowsEffort } from '@harness/provider';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { promises as fs } from 'node:fs';
import type { Context, Hono } from 'hono';
import { newId, type MessageAttachment } from '@harness/protocol';
import { safeResolveReal } from '@harness/kernel';
import { SteeringError, normalizeRunBudget, type ContextCompactorService } from '@harness/runtime';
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
        body.effort === 'adaptive' ? undefined : body.effort,
      );
      if (body.effort === 'adaptive' && allowsEffort(modelClient.config.limits, 'auto')) {
        modelClient = ctx.resolveModelClient(body.providerId ?? session.providerId, body.model ?? session.model, 'auto');
      }
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
    }

    if (
      (body.providerId && body.providerId !== session.providerId) ||
      (body.model && body.model !== session.model)
    ) {
      if (body.providerId) session.providerId = body.providerId;
      if (body.model) session.model = body.model;
      ctx.store.updateSessionSettings(session.id, { providerId: body.providerId || undefined, model: body.model || undefined });
    }

    try {
      ctx.runManager.startRun(session.id, async ({ signal, emit, runId }) => {
        await runRealAgentTurn({
          runId,
          interactive: true,
          directChat: true,
          adaptive: body.effort === 'adaptive',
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
          asyncCoordinator: ctx.asyncCoordinator,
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
    if (!['allow', 'allow_auto', 'allow_tool', 'deny'].includes(body.decision)) {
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

  // Only server-issued attachment IDs resolve to files. A chat message may contain
  // user-provided metadata, so it cannot authorize reads of arbitrary workspace paths.
  type Upload = Pick<MessageAttachment, 'relPath' | 'mimeType'> & { digest: string };
  const key = (sessionId: string, id: string) => 'attachment:' + JSON.stringify([sessionId, id]);
  const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
  app.get('/api/v2/sessions/:id/attachments/:attId', async c => {
    const session = ctx.store.getSession(c.req.param('id'));
    const upload = session && ctx.store.getSetting<Upload | null>(key(session.id, c.req.param('attId')), null);
    if (!session || !upload || session.executionNodeId !== ctx.config.runtimeId)
      return c.json({ error: 'Attachment not found' }, 404);
    try {
      const file = await safeResolveReal(session.workspaceDir, upload.relPath);
      const bytes = await fs.readFile(file);
      if (digest(bytes) !== upload.digest) return c.json({ error: 'Attachment changed' }, 409);
      const inline = /^image\/(png|jpeg|gif|webp|avif)$/i.test(upload.mimeType);
      return c.body(new Uint8Array(bytes), 200, {
        'Content-Type': inline ? upload.mimeType : 'application/octet-stream',
        'Content-Disposition': inline ? 'inline' : 'attachment',
        'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff',
        'Content-Security-Policy': "default-src 'none'; sandbox",
      });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return c.json({ error: 'Attachment missing' }, 404);
      throw error;
    }
  });

  app.post('/api/v2/sessions/:id/attachments', async c => {
    const session = ctx.store.getSession(c.req.param('id'));
    if (!session) return c.json({ error: '会话不存在' }, 404);
    if (session.executionNodeId !== ctx.config.runtimeId)
      return c.json({ error: '请在原设备添加附件' }, 409);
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
    // Retain the existing upload DoS guard as the default for this buffered JSON endpoint.
    const maxBytes = Number(process.env.HARNESS_MAX_ATTACHMENT_BYTES ?? 10 * 1024 * 1024);
    if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0) throw new Error('Invalid HARNESS_MAX_ATTACHMENT_BYTES');
    if (buf.length > maxBytes) return c.json({ error: '附件超过字节上限 ' + maxBytes }, 413);
    const mimeType = body.mimeType || 'application/octet-stream';
    const isImage = mimeType.startsWith('image/');
    const safeName = path.basename(body.name).replace(/[^a-zA-Z0-9._\-\u4e00-\u9fa5]/g, '_') || 'file';
    const subDir = isImage ? '.o-attachments' : 'uploads';
    const id = newId('att');
    const uniqueName = id + '_' + safeName;
    const relPath = subDir + '/' + uniqueName;
    const absPath = await safeResolveReal(session.workspaceDir, relPath);
    await fs.mkdir(path.dirname(absPath), { recursive: true });
    await fs.writeFile(absPath, buf, { flag: 'wx', mode: 0o600, flush: true });
    const upload = { mimeType, relPath, digest: digest(buf) };
    try {
      if (digest(await fs.readFile(absPath)) !== upload.digest) throw new Error('Attachment verification failed');
      ctx.store.withSessionWrite(() => {
        ctx.store.setSetting(key(session.id, id), upload);
        const saved = ctx.store.getSetting<Upload | null>(key(session.id, id), null);
        if (saved?.digest !== upload.digest || saved.relPath !== relPath) throw new Error('Attachment registration failed');
      });
    } catch (error) {
      await fs.unlink(absPath);
      throw error;
    }
    const attachment: MessageAttachment = {
      id, name: safeName,
      mimeType,
      size: buf.length,
      kind: isImage ? 'image' : 'file',
      relPath,
      dataUrl: isImage && buf.length <= 2 * 1024 * 1024 ? `data:${mimeType};base64,${rawBase64}` : undefined,
    };
    const previewUrl = '/api/v2/sessions/' + encodeURIComponent(session.id) + '/attachments/' + id;
    return c.json({ ok: true, attachment: { ...attachment, previewUrl } });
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
          workspaceDir: session.executionNodeId === ctx.config.runtimeId ? session.workspaceDir : undefined,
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

  const mutate = (action: 'enqueue' | 'edit' | 'delete' | 'interrupt') => async (c: Context) => {
    const id = c.req.param('id')!;
    const steerId = c.req.param('steerId')!;
    if (!ctx.store.getSession(id)) return c.json({ error: 'Session not found' }, 404);
    const raw = await c.req.text();
    let body: Record<string, unknown>;
    try {
      body = raw ? JSON.parse(raw) : {};
    } catch {
      return c.json({ error: 'Invalid JSON' }, 400);
    }
    if (!body || typeof body !== 'object' || Array.isArray(body)) return c.json({ error: 'Invalid body' }, 400);
    const { expectedRunId, content } = body;
    const query = c.req.query('expectedRevision');
    const expectedRevision = body.expectedRevision === undefined && action === 'delete' && query !== undefined
      ? Number(query) : body.expectedRevision;
    if (expectedRevision !== undefined && (typeof expectedRevision !== 'number' ||
        !Number.isSafeInteger(expectedRevision) || expectedRevision < 1))
      return c.json({ error: 'Invalid expectedRevision' }, 400);
    if (expectedRunId !== undefined && (typeof expectedRunId !== 'string' || !expectedRunId.trim()))
      return c.json({ error: 'Invalid expectedRunId' }, 400);
    if (content !== undefined && (typeof content !== 'string' || !content.trim()))
      return c.json({ error: 'Invalid content' }, 400);

    const manager = ctx.runManager;
    try {
      if (action === 'delete') {
        manager.steeringQueue.remove(id, steerId, expectedRevision);
        return c.json({ ok: true, deletedId: steerId, pending: manager.broadcastQueue(id) });
      }
      if (action === 'interrupt') {
        return c.json({ ok: true, ...manager.interruptRun(id, { existingSteerId: steerId, expectedRevision, expectedRunId }) });
      }
      const mode = body.mode === undefined && action === 'enqueue' ? 'steer' : body.mode;
      if (action === 'edit') {
        if ((mode !== undefined && mode !== 'steer' && mode !== 'follow_up') ||
            (mode === undefined && content === undefined)) return c.json({ error: 'Invalid patch' }, 400);
        const item = manager.steeringQueue.update(id, steerId, { content, mode, expectedRevision });
        return c.json({ ok: true, item, pending: manager.broadcastQueue(id) });
      }
      if (typeof content !== 'string') return c.json({ error: 'Missing content' }, 400);
      if (mode === 'interrupt') return c.json({ ok: true, ...manager.interruptRun(id, { content, expectedRunId }) });
      if (mode !== 'steer' && mode !== 'follow_up') return c.json({ error: 'Invalid mode' }, 400);
      const running = manager.isRunning(id);
      if (!running && mode === 'follow_up') return c.json({ error: 'Session is idle' }, 409);
      const item = manager.steer(id, content, mode);
      return c.json({ ok: true, item, pending: manager.listUserPendingSteering(id),
        delivery: !running ? 'queued_for_resume' : mode === 'steer' ? 'next_step' : 'after_run' });
    } catch (error) {
      if (error instanceof SteeringError)
        return c.json({ error: error.message, code: error.code }, error.code === 'NOT_FOUND' ? 404 : 409);
      throw error;
    }
  };
  app.post('/api/v2/sessions/:id/steer', mutate('enqueue'));
  app.patch('/api/v2/sessions/:id/steer/:steerId', mutate('edit'));
  app.delete('/api/v2/sessions/:id/steer/:steerId', mutate('delete'));
  app.post('/api/v2/sessions/:id/steer/:steerId/interrupt', mutate('interrupt'));
}
