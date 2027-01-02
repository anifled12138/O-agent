import path from 'node:path';
import { projects, rememberProject } from '../project-references.js';
import { promises as fs } from 'node:fs';
import type { Hono } from 'hono';
import { DEFAULT_PERMISSION_PROFILE, isPermissionProfile, newId } from '@harness/protocol';
import { resolveCompressAt, type ContextCompactorService } from '@harness/runtime';
import { approvalContext, bindApprovalSettings } from '../approval.js';
import { estimateSessionContextTokens } from '../compaction.js';
import type { ChatSession } from '../store.js';
import { inspectRecovery } from '../recovery-evidence.js';
import type { BrowserSessions } from '../plugins/browser.js';
import type { ServerRouteContext } from './context.js';

export function registerSessionCrud(app: Hono, ctx: ServerRouteContext): void {
  function invalidProfile(value: unknown) {
    return { error: value === 'readonly' ? 'readonly 权限档位已移除，请使用 ask_every_time' : '无效的 permissionProfile' };
  }

  const vaultSetting = 'approval_protect_vault';
  const approvalSettings = () => ({
    // Default off so full_auto truly provides zero-interruption execution (Codex never / Claude Code bypassPermissions).
    protectVaultFiles: ctx.store.getSetting<boolean>(vaultSetting, false) === true,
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

  app.get('/api/v2/projects', c => c.json({ projects: projects(ctx.store, ctx.config.runtimeId) }));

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
      lazyWorkspace?: boolean;
      projectSessionId?: string;
    };
    if (body.permissionProfile !== undefined && !isPermissionProfile(body.permissionProfile))
      return c.json(invalidProfile(body.permissionProfile), 400);
    const id = newId('sess');
    const project = body.projectSessionId && ctx.store.getSession(body.projectSessionId);
    if (body.projectSessionId && !project) return c.json({ error: '找不到关联项目' }, 404);
    const executionNodeId = (project && project.executionNodeId) || body.executionNodeId?.trim() || ctx.config.runtimeId;
    const local = executionNodeId === ctx.config.runtimeId;
    const selected = (project && project.workspaceDir) || body.workspaceDir?.trim();
    const wsDir = local ? selected ? path.resolve(selected) : path.join(ctx.getDefaultWorkspacesRoot(), id)
      : selected || ctx.localNodes.get(executionNodeId)?.info.workspaceRoot;
    if (!wsDir) return c.json({ error: '目标设备离线，无法确定项目目录' }, 409);
    // Existing API clients can continue to place files immediately after creation.
    if (local && (selected || body.lazyWorkspace !== true)) await fs.mkdir(wsDir, { recursive: true });
    const now = new Date().toISOString();
    const defaultProv = ctx.store.listProviders()[0];
    const session: ChatSession = {
      id,
      title: body.title?.trim() || '新对话',
      providerId: body.providerId ?? defaultProv?.id ?? null,
      model: body.model ?? defaultProv?.model ?? null,
      executionNodeId,
      workspaceDir: wsDir,
      permissionProfile: body.permissionProfile ?? DEFAULT_PERMISSION_PROFILE,
      status: 'idle',
      planSteps: [],
      createdAt: now,
      updatedAt: now,
    };
    ctx.store.createSession(session);
    if (local && selected) rememberProject(ctx.store, session, wsDir);
    const saved = ctx.store.getSession(session.id);
    if (saved?.permissionProfile !== session.permissionProfile) return c.json({ error: '权限保存验证失败' }, 500);
    return c.json({ session: saved });
  });

  app.get('/api/v2/sessions/:id', (c) => {
    const session = ctx.store.getSession(c.req.param('id'));
    if (!session) return c.json({ error: '会话不存在' }, 404);
    const messages = ctx.store.listMessages(session.id);
    ctx.store.runtime.restoreMessageTools(session.id, messages);
    const prov = session.providerId ? ctx.store.getProvider(session.providerId) : ctx.store.listProviders()[0];
    const activeModelOpt = prov?.models.find((m) => m.id === (session.model || prov.model));
    const contextWindow = activeModelOpt?.contextWindow ?? prov?.contextWindow ?? 128000;
    const compactor = ctx.kernel.getService<ContextCompactorService>('context.compactor');
    const { estimatedTokens, activeMessages } = estimateSessionContextTokens(session, messages, compactor, ctx.store);
    let canCompact = !!compactor && !!activeMessages.length && !session.activeBranchId &&
      !ctx.runManager.isRunning(session.id) && !ctx.store.runtime.getActiveLease(session.id) &&
      !ctx.store.runtime.hasHiddenTurns(session.id) && !ctx.store.runtime.pendingEffects(session.id).length;
    try {
      ctx.store.workspace.assertNoRewrite(session.id);
      ctx.resolveModelClient(session.providerId, session.model);
    } catch { canCompact = false; }
    const latest = ctx.store.runtime.getLatestRun(session.id);
    const error = latest && 'error' in latest && typeof latest.error === 'string' ? latest.error : undefined;
    const lastPauseReason = latest && !['created', 'queued', 'running', 'verifying', 'completed'].includes(latest.status)
      ? latest.stopReason || error || latest.budgetExhaustionReason
      : undefined;
    const verifications = ctx.store.runtime.listLatestVerificationsByMessageId(session.id);
    return c.json({
      session,
      messages: messages.map((message) => {
        const verification = message.role === 'assistant' && verifications.get(message.id);
        return verification ? { ...message, verification } : message;
      }),
      isRunning: ctx.runManager.isRunning(session.id),
      lastPauseReason,
      pendingSteering: ctx.runManager.listUserPendingSteering(session.id),
      activeRunId: ctx.runManager.getActiveRunId(session.id) ?? null,
      pendingApprovals: ctx.approvalBroker.listBySession(session.id),
      pendingEffects: ctx.store.runtime
        .pendingEffects(session.id)
        .map(({ id, toolName, startedAt, argsDigest }) => ({ id, toolName, startedAt, argsDigest })),
      pendingQuestions: ctx.interactionBroker.listBySession(session.id),
      contextStats: {
        estimatedTokens,
        canCompact,
        compressAt: session.compressAt ?? resolveCompressAt(null, activeModelOpt?.compressAt),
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
      if (value !== null && (!Number.isInteger(value) || value < 10 || value > 99)) {
        return c.json({ error: 'compressAt 须为 10–99 的整数或 null' }, 400);
      }
      session.compressAt = value;
    }
    if (body.title !== undefined) session.title = body.title.trim() || session.title;
    if (body.providerId !== undefined) session.providerId = body.providerId;
    if (body.model !== undefined) session.model = body.model;
    if (body.executionNodeId !== undefined && body.executionNodeId.trim()) {
      const next = body.executionNodeId.trim();
      if (next !== session.executionNodeId && !body.workspaceDir?.trim()) {
        const root = next === ctx.config.runtimeId ? path.join(ctx.getDefaultWorkspacesRoot(), session.id)
          : ctx.localNodes.get(next)?.info.workspaceRoot;
        if (!root) return c.json({ error: '目标设备离线，无法确定项目目录' }, 409);
        session.workspaceDir = root;
      }
      session.executionNodeId = next;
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
      ctx.store.updateSessionSettings(session.id, {
        providerId: body.providerId, model: body.model,
        permissionProfile: body.permissionProfile, compressAt: body.compressAt,
      });
      if (body.title?.trim()) ctx.store.updateSessionTitle(session.id, session.title);
      if (body.workspaceDir?.trim() || body.executionNodeId?.trim()) {
        ctx.store.updateSessionWorkspace(session.id, {
          workspaceDir: session.workspaceDir,
          executionNodeId: body.executionNodeId?.trim() ? session.executionNodeId : undefined,
        });
      }
      const verified = ctx.store.getSession(session.id);
      if (
        !verified ||
        (body.permissionProfile !== undefined && verified.permissionProfile !== body.permissionProfile) ||
        (body.compressAt !== undefined && verified.compressAt !== body.compressAt)
      ) {
        throw new Error('会话设置回读不一致');
      }
      return verified;
    });
    if (body.workspaceDir?.trim() && saved.executionNodeId === ctx.config.runtimeId)
      rememberProject(ctx.store, saved, saved.workspaceDir);
    return c.json({ session: saved });
  });

  app.delete('/api/v2/sessions/:id', async (c) => {
    const id = c.req.param('id');
    await ctx.kernel.getService<BrowserSessions>('browser.sessions')?.close(id);
    ctx.runManager.stopRun(id);
    await ctx.runManager.subscribe(id, () => {}).promise;
    await ctx.asyncCoordinator.killSessionTasks(id);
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
}
