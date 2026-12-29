import path from 'node:path';
import { promises as fs } from 'node:fs';
import type { Hono } from 'hono';
import { streamSSE } from 'hono/streaming';
import {
  DEFAULT_PERMISSION_PROFILE,
  isPermissionProfile,
  newId,
  type MessageAttachment,
  type RecoveryPolicyId,
} from '@harness/protocol';
import { safeResolveReal } from '@harness/kernel';
import { captureWorkspaceSnapshot, restoreWorkspaceSnapshot } from '@harness/dag';
import { normalizeRunBudget, resolveCompressAt, type ContextCompactorService } from '@harness/runtime';
import { approvalContext, bindApprovalSettings, type ApprovalDecision } from '../approval.js';
import { compactSessionContext, estimateSessionContextTokens, parseCompactionOptions } from '../compaction.js';
import {
  computeStepInvalidationClosure,
  prepareSurgicalStepRewrite,
} from '../step-graph.js';
import type { ChatSession } from '../store.js';
import { runRealAgentTurn } from '../agent-runner.js';
import { inspectRecovery } from '../recovery-evidence.js';
import { reconstructContextForRecovery } from '../plugins/workspace-attribution.js';
import type { BrowserSessions } from '../plugins/browser.js';
import type { ServerRouteContext } from './context.js';

export function registerSessionRoutes(app: Hono, ctx: ServerRouteContext): void {
  function invalidProfile(value: unknown) {
    return { error: value === 'readonly' ? 'readonly 权限档位已移除，请使用 ask_every_time' : '无效的 permissionProfile' };
  }

  const vaultSetting = 'approval_protect_vault';
  const approvalSettings = () => ({
    protectVaultFiles: ctx.store.getSetting<boolean>(vaultSetting, true) !== false,
  });
  app.use('/api/v2/*', (_, next) => approvalContext.run(approvalSettings, next));
  ctx.runtimeHooks.register({
    id: 'approval-settings',
    priority: Number.MAX_SAFE_INTEGER,
    beforeToolCall({ toolCall }) {
      if (approvalContext.getStore()) return;
      return { action: 'modify', modifiedArgs: bindApprovalSettings(toolCall.arguments, approvalSettings) };
    },
  }, ctx.kernel.rootScope);

  app.get('/api/v2/settings/approval', (c) => c.json(approvalSettings()));

  app.put('/api/v2/settings/approval', async (c) => {
    const body = await c.req.json().catch(() => null);
    if (typeof body?.protectVaultFiles !== 'boolean') {
      return c.json({ error: 'protectVaultFiles 必须是布尔值' }, 400);
    }
    const saved = ctx.store.withSessionWrite(() => {
      ctx.store.setSetting(vaultSetting, body.protectVaultFiles);
      // Absence or malformed JSON must fail verification even when saving the default.
      const protectVaultFiles = ctx.store.getSetting<boolean | null>(vaultSetting, null);
      if (protectVaultFiles !== body.protectVaultFiles) throw new Error('审批设置回读不一致');
      return { protectVaultFiles };
    });
    return c.json(saved);
  });

  // 4. Sessions CRUD
  app.get('/api/v2/sessions', (c) => {
    return c.json({ sessions: ctx.store.listSessions() });
  });

  app.post('/api/v2/sessions', async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as {
      permissionProfile?: unknown;
      title?: string;
      providerId?: string;
      model?: string;
      executionNodeId?: string;
      workspaceDir?: string;
    };
    if (body.permissionProfile !== undefined && !isPermissionProfile(body.permissionProfile))
      return c.json(invalidProfile(body.permissionProfile), 400);
    const id = newId('sess');
    const wsDir = body.workspaceDir?.trim()
      ? path.resolve(body.workspaceDir.trim())
      : path.join(ctx.getDefaultWorkspacesRoot(), id);
    await fs.mkdir(wsDir, { recursive: true });
    const now = new Date().toISOString();
    const defaultProv = ctx.store.listProviders()[0];
    const session: ChatSession = {
      id,
      title: body.title?.trim() || '新对话',
      providerId: body.providerId ?? defaultProv?.id ?? null,
      model: body.model ?? defaultProv?.model ?? null,
      executionNodeId: body.executionNodeId ?? ctx.config.runtimeId,
      workspaceDir: wsDir,
      permissionProfile: body.permissionProfile ?? DEFAULT_PERMISSION_PROFILE,
      status: 'idle',
      planSteps: [],
      createdAt: now,
      updatedAt: now,
    };
    ctx.store.saveSession(session);
    const saved = ctx.store.getSession(session.id);
    if (saved?.permissionProfile !== session.permissionProfile) return c.json({ error: '权限保存验证失败' }, 500);
    return c.json({ session: saved });
  });

  app.get('/api/v2/sessions/:id', (c) => {
    const session = ctx.store.getSession(c.req.param('id'));
    if (!session) return c.json({ error: '会话不存在' }, 404);
    const messages = ctx.store.listMessages(session.id);
    const prov = session.providerId ? ctx.store.getProvider(session.providerId) : ctx.store.listProviders()[0];
    const activeModelOpt = prov?.models.find((m) => m.id === (session.model || prov.model));
    const contextWindow = activeModelOpt?.contextWindow ?? prov?.contextWindow ?? 128000;
    const compactor = ctx.kernel.getService<ContextCompactorService>('context.compactor');
    const { estimatedTokens, activeMessages } = estimateSessionContextTokens(session, messages, compactor);
    const latest = ctx.store.runtime.getLatestRun(session.id);
    const error = latest && 'error' in latest && typeof latest.error === 'string' ? latest.error : undefined;
    const lastPauseReason = latest && !['created', 'queued', 'running', 'verifying', 'completed'].includes(latest.status)
      ? latest.stopReason || error || latest.budgetExhaustionReason
      : undefined;
    return c.json({
      session,
      messages,
      isRunning: ctx.runManager.isRunning(session.id),
      lastPauseReason,
      pendingSteering: ctx.runManager.listPendingSteering(session.id),
      pendingApprovals: ctx.approvalBroker.listBySession(session.id),
      pendingEffects: ctx.store.runtime
        .pendingEffects(session.id)
        .map(({ id, toolName, startedAt, argsDigest }) => ({ id, toolName, startedAt, argsDigest })),
      pendingQuestions: ctx.interactionBroker.listBySession(session.id),
      contextStats: {
        estimatedTokens,
        compressAt: resolveCompressAt(session.compressAt, activeModelOpt?.compressAt),
        activeMessageCount: activeMessages.length,
        compactorEnabled: !!compactor,
        contextWindow,
        compacted: Boolean(session.compactedSummary),
      },
    });
  });

  app.patch('/api/v2/sessions/:id', async (c) => {
    const session = ctx.store.getSession(c.req.param('id'));
    if (!session) return c.json({ error: '会话不存在' }, 404);
    const body = (await c.req.json()) as Partial<
      Pick<
        ChatSession,
        'title' | 'providerId' | 'model' | 'workspaceDir' | 'permissionProfile' | 'executionNodeId' | 'compressAt'
      >
    >;
    if (body.compressAt !== undefined) {
      const value = body.compressAt;
      if (value !== null && (!Number.isInteger(value) || resolveCompressAt(value) !== value)) {
        return c.json({ error: 'compressAt 须为 50–90 的整数或 null' }, 400);
      }
      session.compressAt = value;
    }
    if (body.title !== undefined) session.title = body.title.trim() || session.title;
    if (body.providerId !== undefined) session.providerId = body.providerId;
    if (body.model !== undefined) session.model = body.model;
    if (body.executionNodeId !== undefined && body.executionNodeId.trim()) {
      session.executionNodeId = body.executionNodeId.trim();
      if (session.executionNodeId !== ctx.config.runtimeId && body.workspaceDir === undefined) {
        const remote = ctx.localNodes.get(session.executionNodeId);
        if (remote?.info.workspaceRoot) {
          session.workspaceDir = remote.info.workspaceRoot;
        }
      }
    }
    if (body.permissionProfile !== undefined) {
      if (!isPermissionProfile(body.permissionProfile)) return c.json(invalidProfile(body.permissionProfile), 400);
      session.permissionProfile = body.permissionProfile;
    }
    if (body.workspaceDir !== undefined && body.workspaceDir.trim()) {
      if (session.executionNodeId === ctx.config.runtimeId) {
        session.workspaceDir = path.resolve(body.workspaceDir.trim());
        await fs.mkdir(session.workspaceDir, { recursive: true });
      } else {
        session.workspaceDir = body.workspaceDir.trim();
      }
    }
    session.updatedAt = new Date().toISOString();
    const saved = ctx.store.withSessionWrite(() => {
      ctx.store.saveSession(session, body.compressAt !== undefined);
      const verified = ctx.store.getSession(session.id);
      if (
        !verified ||
        verified.permissionProfile !== session.permissionProfile ||
        (body.compressAt !== undefined && verified.compressAt !== body.compressAt)
      ) {
        throw new Error('会话设置回读不一致');
      }
      return verified;
    });
    return c.json({ session: saved });
  });

  app.delete('/api/v2/sessions/:id', async (c) => {
    const id = c.req.param('id');
    await ctx.kernel.getService<BrowserSessions>('browser.sessions')?.close(id);
    ctx.asyncCoordinator.killSessionTasks(id);
    ctx.runManager.stopRun(id);
    ctx.store.deleteSession(id);
    return c.json({ ok: true });
  });

  // 5. Irreversible Effects Reconciliation & Recovery Preview
  app.post('/api/v2/sessions/:id/effects/:invocation/resolve', async (c) => {
    const id = c.req.param('id');
    if (!ctx.store.getSession(id)) return c.json({ error: '会话不存在' }, 404);
    const body = await c.req.json().catch(() => null);
    if (
      !['confirmed_success', 'confirmed_failure'].includes(body?.outcome) ||
      typeof body.note !== 'string' ||
      !body.note.trim() ||
      body.note.length > 1000
    ) {
      return c.json({ error: '请提供核实结果和核实依据' }, 400);
    }
    try {
      const result = await ctx.runManager.withIdleSession(id, async () =>
        ctx.store.runtime.resolveEffect(id, c.req.param('invocation'), body.outcome, body.note.trim()),
      );
      return c.json(result);
    } catch (error) {
      return c.json({ error: String(error) }, 409);
    }
  });

  app.post('/api/v2/sessions/:id/recovery/preview', async (c) => {
    const session = ctx.store.getSession(c.req.param('id'));
    if (!session) return c.json({ error: '会话不存在' }, 404);
    const cause = await c.req.json().catch(() => null);
    if (
      !['step', 'artifact', 'capability', 'wiki', 'immunity', 'note'].includes(cause?.kind) ||
      typeof cause.id !== 'string' ||
      !cause.id ||
      (!['step', 'artifact'].includes(cause.kind) && typeof cause.digest !== 'string')
    ) {
      return c.json({ error: '缺少依赖类型、资源或版本摘要' }, 400);
    }
    try {
      const { invalidatedIds, blockedInvocationIds } = inspectRecovery(ctx.store, session, cause);
      return c.json({ invalidatedIds, blockedInvocationIds });
    } catch (error) {
      return c.json({ error: String(error) }, 409);
    }
  });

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

    return streamSSE(c, async (stream) => {
      let writeQueue = Promise.resolve();
      let resolveClosed!: () => void;
      const clientClosed = new Promise<void>((r) => {
        resolveClosed = r;
      });
      const sub = ctx.runManager.subscribe(
        session.id,
        (ev, idx) => {
          writeQueue = writeQueue
            .then(() => stream.writeSSE({ id: String(idx), event: ev.type, data: JSON.stringify(ev) }))
            .catch(() => {});
        },
        0,
      );
      // Disconnect only unsubscribes this client — background run continues uninterrupted!
      stream.onAbort(() => {
        sub.unsubscribe();
        resolveClosed();
      });
      try {
        await Promise.race([sub.promise, clientClosed]);
      } finally {
        sub.unsubscribe();
        await writeQueue;
      }
    });
  });

  // Reconnect to an in-flight background run and replay missed events
  app.get('/api/v2/sessions/:id/stream', (c) => {
    const id = c.req.param('id');
    const from = Number(c.req.query('from') ?? 0) || 0;
    return streamSSE(c, async (stream) => {
      let writeQueue = Promise.resolve();
      let resolveClosed!: () => void;
      const clientClosed = new Promise<void>((r) => {
        resolveClosed = r;
      });
      const sub = ctx.runManager.subscribe(
        id,
        (ev, idx) => {
          writeQueue = writeQueue
            .then(() => stream.writeSSE({ id: String(idx), event: ev.type, data: JSON.stringify(ev) }))
            .catch(() => {});
        },
        from,
      );
      stream.onAbort(() => {
        sub.unsubscribe();
        resolveClosed();
      });
      try {
        if (sub.active) {
          await Promise.race([sub.promise, clientClosed]);
        }
      } finally {
        sub.unsubscribe();
        await writeQueue;
      }
    });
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

  // Surgical step rollback to committed step checkpoint (preserving independent steps!)
  app.post('/api/v2/sessions/:id/steps/:stepId/rollback', async (c) => {
    const session = ctx.store.getSession(c.req.param('id'));
    if (!session) return c.json({ error: '会话不存在' }, 404);
    const stepId = c.req.param('stepId');
    const target = session.planSteps.find((s) => s.id === stepId);
    if (!target) return c.json({ error: '步骤不存在' }, 404);
    if (!target.checkpointId) {
      return c.json({ error: '该步骤尚未生成检查点，无法直接恢复' }, 400);
    }

    const ckpt = ctx.store.getCheckpoint(target.checkpointId);
    if (!ckpt) return c.json({ error: '对应的检查点快照不存在' }, 404);

    if (session.activeBranchId || ctx.runManager.isRunning(session.id)) {
      return c.json({ error: 'Finish the active run or exploration branch before rollback' }, 409);
    }
    let review;
    try {
      ctx.store.runtime.assertReconciled(session.id);
      review = inspectRecovery(ctx.store, session, { kind: 'step', id: stepId });
    } catch (error) {
      return c.json({ error: String(error) }, 409);
    }
    if (review.blockedInvocationIds.length) {
      return c.json({ error: 'needs_reconciliation', blockedInvocationIds: review.blockedInvocationIds }, 409);
    }
    const { invalidatedIds, preservedDoneIds } = computeStepInvalidationClosure(review.steps, stepId);
    if (ctx.store.workspace.history(session.id).length) {
      try {
        const op = newId('rollback');
        const result = await ctx.runManager.withIdleSession(session.id, () =>
          ctx.store.workspace.rewrite(session.id, op, session.workspaceDir, review.steps, stepId, '', true),
        );
        Object.assign(session, ctx.store.getSession(session.id)!);
        return c.json({
          ok: true,
          verified: true,
          workspaceTreeHash: result.head.workspaceTreeHash,
          invalidatedDownstreamIds: result.invalidatedIds,
          preservedDoneIds: result.preservedDoneIds,
          session,
        });
      } catch (err) {
        return c.json({ error: err instanceof Error ? err.message : String(err) }, 409);
      }
    }
    if (preservedDoneIds.length) {
      return c.json({ error: 'Missing file evidence for retained steps' }, 409);
    }
    let restored;
    try {
      restored = await restoreWorkspaceSnapshot(
        session.workspaceDir,
        ckpt.snapshot,
        ckpt.workspaceTreeHash,
        session.lastWorkspaceManifest,
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (/conflict|postimage|Incomplete/i.test(msg)) {
        return c.json({ error: `工作区存在外部修改冲突，已拒绝回滚以保护用户改动：${msg}` }, 409);
      }
      return c.json({ error: msg }, 400);
    }

    const downstreamSet = new Set(invalidatedIds.filter((id) => id !== stepId));
    session.planSteps = session.planSteps.map((s) =>
      downstreamSet.has(s.id)
        ? { ...s, status: 'pending', summary: undefined, checkpointId: undefined, updatedAt: new Date().toISOString() }
        : s,
    );
    session.updatedAt = new Date().toISOString();
    ctx.store.saveSession(session);

    return c.json({
      ok: true,
      verified: restored.verified,
      workspaceTreeHash: restored.actualTreeHash,
      invalidatedDownstreamIds: Array.from(downstreamSet),
      preservedDoneIds: [...preservedDoneIds, stepId],
      session,
    });
  });

  // Surgical step rewrite: invalidates only dependent downstream steps, preserves independent done steps & reconstructs context
  app.post('/api/v2/sessions/:id/steps/:stepId/rewrite', async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as {
      instruction?: string;
      restoreCheckpoint?: boolean;
      recoveryPolicy?: RecoveryPolicyId;
    };

    const session = ctx.store.getSession(c.req.param('id'));
    if (!session) return c.json({ error: '会话不存在' }, 404);
    const stepId = c.req.param('stepId');
    if (session.activeBranchId || ctx.runManager.isRunning(session.id)) {
      return c.json({ error: 'Finish the active run or exploration branch before rewriting' }, 409);
    }
    let review;
    try {
      ctx.store.runtime.assertReconciled(session.id);
      review = inspectRecovery(ctx.store, session, { kind: 'step', id: stepId });
    } catch (error) {
      return c.json({ error: String(error) }, 409);
    }
    if (review.blockedInvocationIds.length) {
      return c.json({ error: 'needs_reconciliation', blockedInvocationIds: review.blockedInvocationIds }, 409);
    }
    const resolve = () => ctx.resolveModelClient(session.providerId, session.model);
    let modelClient!: ReturnType<typeof resolve>;
    const workspaceHistory = ctx.store.workspace.history(session.id);
    const preservedFilesByStep = new Map<string, string[]>();
    for (const h of workspaceHistory) {
      if (!h.evidence) continue;
      const list = preservedFilesByStep.get(h.stepId) ?? [];
      for (const f of h.evidence.writes) {
        if (!list.includes(f)) list.push(f);
      }
      preservedFilesByStep.set(h.stepId, list);
    }

    let prepared: {
      updatedSteps: typeof session.planSteps;
      invalidatedIds: string[];
      preservedDoneIds: string[];
      upstreamCheckpointId: string | null;
      rewritePrompt: string;
    };
    let release: () => void;
    try {
      release = ctx.runManager.reserveIdle(session.id);
    } catch (error) {
      return c.json({ error: String(error) }, 409);
    }
    try {
      const activeTurns = ctx.store.runtime.listTurnsBySession(session.id, 300);
      const hasWorkspaceHistory = workspaceHistory.length > 0;
      const rewriteOpId = newId('rew');
      if (hasWorkspaceHistory && body.restoreCheckpoint !== false) {
        try {
          const rw = await ctx.store.workspace.rewrite(
            session.id,
            rewriteOpId,
            session.workspaceDir,
            review.steps,
            stepId,
            body.instruction ?? '',
            false,
            () => {
              modelClient = resolve();
            },
          );
          session.lastWorkspaceManifest = rw.head;
          prepared = rw;
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          if (/conflict|uncertain|Missing/i.test(msg)) {
            return c.json({ error: `工作区存在未归因外部修改或冲突，已拒绝覆盖：${msg}` }, 409);
          }
          return c.json({ error: msg }, 400);
        }
      } else {
        try {
          modelClient = resolve();
          prepared = prepareSurgicalStepRewrite({
            steps: review.steps,
            targetStepId: stepId,
            instruction: body.instruction ?? '',
          });
        } catch (err) {
          return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
        }
      }

      // Optionally restore workspace to nearest stable upstream checkpoint when not using WorkspaceStore journal
      if (!hasWorkspaceHistory && body.restoreCheckpoint !== false && prepared.upstreamCheckpointId) {
        const ckpt = ctx.store.getCheckpoint(prepared.upstreamCheckpointId);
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
              return c.json({ error: `工作区存在外部修改冲突，已拒绝覆盖用户改动：${msg}` }, 409);
            }
            return c.json({ error: msg }, 400);
          }
        }
      }

      // Pluggable Selective Context Reconstruction (prunes invalidated turns, preserves prefix & sibling anchors)
      const recovery = reconstructContextForRecovery({
        policyId: body.recoveryPolicy ?? 'policy:selective-joint',
        turns: activeTurns,
        planSteps: session.planSteps,
        targetStepId: stepId,
        invalidatedStepIds: prepared.invalidatedIds,
        preservedStepIds: prepared.preservedDoneIds,
        preservedFilesByStep,
        instruction: body.instruction ?? '',
      });
      if (!hasWorkspaceHistory || body.restoreCheckpoint === false) {
        if (recovery.report.policyId === 'policy:selective-joint' && recovery.report.prunedTurns > 0) {
          ctx.store.runtime.markStepsSuperseded(session.id, prepared.invalidatedIds, rewriteOpId);
        }

        session.planSteps = prepared.updatedSteps.map((s, i) => ({ ...s, dependsOn: session.planSteps[i].dependsOn }));
        session.updatedAt = new Date().toISOString();
        ctx.store.saveSession(session);
      } else {
        Object.assign(session, ctx.store.getSession(session.id)!);
      }
      release();

      ctx.asyncCoordinator.resetWakeupCounter(session.id);

      try {
        ctx.runManager.startRun(session.id, async ({ signal, emit }) => {
          emit({ type: 'plan_update', steps: session.planSteps });
          emit({ type: 'recovery_applied', report: recovery.report });
          await runRealAgentTurn({
            interactive: true,
            session,
            userContent: prepared.rewritePrompt,
            priorMessagesOverride: activeTurns.length > 0 ? recovery.messages : undefined,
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

      return streamSSE(c, async (stream) => {
        let writeQueue = Promise.resolve();
        let resolveClosed!: () => void;
        const clientClosed = new Promise<void>((r) => {
          resolveClosed = r;
        });
        const sub = ctx.runManager.subscribe(
          session.id,
          (ev, idx) => {
            writeQueue = writeQueue
              .then(() => stream.writeSSE({ id: String(idx), event: ev.type, data: JSON.stringify(ev) }))
              .catch(() => {});
          },
          0,
        );
        stream.onAbort(() => {
          sub.unsubscribe();
          resolveClosed();
        });
        try {
          await Promise.race([sub.promise, clientClosed]);
        } finally {
          sub.unsubscribe();
          await writeQueue;
        }
      });
    } finally {
      release();
    }
  });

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

  // Inspect durable runtime runs, tool invocations, artifacts, and verification reports
  app.get('/api/v2/sessions/:id/runs', (c) => {
    const id = c.req.param('id');
    const session = ctx.store.getSession(id);
    if (!session) return c.json({ error: '会话不存在' }, 404);
    const runs = ctx.store.runtime.listRunsBySession(id, 30);
    const latestRun = runs[0];
    return c.json({
      runs,
      activeLease: ctx.store.runtime.getActiveLease(id) ?? null,
      recovery: ctx.store.getSetting('recovery:last:' + id, null),
      latestInvocations: latestRun ? ctx.store.runtime.listToolInvocationsByRun(latestRun.id) : [],
      latestVerifications: latestRun ? ctx.store.runtime.listVerificationsByRun(latestRun.id) : [],
      artifacts: ctx.store.runtime.listArtifactsBySession(id),
    });
  });

  // Antigravity-Style Async Tasks & Reactive Wakeup Management
  app.get('/api/v2/sessions/:id/async-tasks', (c) => {
    const id = c.req.param('id');
    const session = ctx.store.getSession(id);
    if (!session) return c.json({ error: '会话不存在' }, 404);
    return c.json({
      tasks: ctx.asyncCoordinator.listTasks(id),
      pendingInbox: ctx.store.async.listPendingInbox(id),
    });
  });

  app.post('/api/v2/sessions/:id/async-tasks/:taskId/kill', (c) => {
    const id = c.req.param('id');
    const taskId = c.req.param('taskId');
    try {
      const task = ctx.asyncCoordinator.killTask(id, taskId, '用户在工作台手动终止');
      return c.json({ ok: true, task, session: ctx.store.getSession(id) });
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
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
    const session = ctx.store.getSession(c.req.param('id'));
    if (!session) return c.json({ error: '会话不存在' }, 404);
    const { messageId } = (await c.req.json()) as { messageId: string };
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
}
