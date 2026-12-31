import type { Hono } from 'hono';
import { evaluateCandidateExperience } from '@harness/eval';
import { applyCounterfactualVerdict } from '@harness/wiki';
import type { ImmunityCard } from '../store-evolution.js';
import { pitfallId } from '../store-memory.js';
import { newId } from '@harness/protocol';
import type { ExperienceNote } from '../store.js';
import { computeWorkspaceHash, resolveProjectIdentity } from '../plugins/project-identity.js';
import type { ServerRouteContext } from './context.js';

/**
 * Evolution, MVCC branch staging, presets, crystallizer, immunity cards, and wiki notes routes (Track 5 territory).
 */
export function registerEvolutionRoutes(app: Hono, ctx: ServerRouteContext): void {
  const evolution = ctx.store.evolution;
  evolution.bindMemory(ctx.store.memory);
  app.get('/api/v2/evolution/activity', c => {
    c.header('Cache-Control', 'no-store');
    return c.json(evolution.activity(c.req.query('workspaceHash')));
  });
  app.post('/api/v2/evolution/reconcile', async c => {
    const text = await c.req.text();
    let body;
    try { body = text ? JSON.parse(text) : {}; }
    catch { return c.json({ error: 'Invalid JSON' }, 400); }
    const workspace = body?.workspaceHash ?? c.req.query('workspaceHash');
    if (!body || typeof body !== 'object' || Array.isArray(body) ||
        (workspace !== undefined && (typeof workspace !== 'string' || !workspace.trim())))
      return c.json({ error: 'Invalid workspace' }, 400);
    return c.json(evolution.reconcilePendingInbox(workspace));
  });
  app.post('/api/v2/evolution/decisions/:id/undo', c => {
    try {
      return c.json(evolution.undoDecision(c.req.param('id')));
    } catch (error) {
      return c.json({ error: String(error) }, 409);
    }
  });

  // Exploration Branches (MVCC Branch Staging + Squash Merge / Atomic Abort)
  app.get('/api/v2/sessions/:id/branches', (c) => {
    const id = c.req.param('id');
    const session = ctx.store.getSession(id);
    if (!session) return c.json({ error: '会话不存在' }, 404);
    return c.json({
      activeBranchId: session.activeBranchId ?? null,
      branches: ctx.branchManager.listBranches(id),
    });
  });

  app.get('/api/v2/sessions/:id/branches/:branchId/preview', async (c) => {
    c.header('Cache-Control', 'no-store');
    const preview = await ctx.branchManager.previewBranch(c.req.param('id'), c.req.param('branchId'));
    return preview ? c.json(preview) : c.json({ error: '探索分支不存在' }, 404);
  });

  app.post('/api/v2/sessions/:id/branches/:branchId/checkpoints/:checkpointId/restore', async (c) => {
    const { id, branchId, checkpointId } = c.req.param();
    const body = await c.req.json().catch(() => null);
    if (!body?.revision) return c.json({ error: '请先预览分支' }, 400);
    try {
      const result = await ctx.runManager.withIdleSession(id, () =>
        ctx.branchManager.restoreBranchCheckpoint(id, branchId, checkpointId, body.revision));
      return c.json({ ok: true, ...result });
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 409);
    }
  });

  function readBranchState(id: string, branchId: string, status: 'active' | 'committed' | 'aborted') {
    const session = ctx.store.getSession(id);
    const branch = ctx.store.evolution.getBranch(branchId);
    if (!session || branch?.sessionId !== id || branch.status !== status ||
        (session.activeBranchId ?? null) !== (status === 'active' ? branchId : null)) {
      throw new Error('分支状态回读不一致，请刷新');
    }
    return session;
  }

  // Older clients submit an empty body. A malformed confirmation must never
  // silently discard a supplied revision and fall back to an unguarded write.
  function confirmation(text: string): { summary?: string; reason?: string; revision?: string } {
    const body = JSON.parse(text || '{}');
    if (!body || typeof body !== 'object' || Array.isArray(body) ||
        ['summary', 'reason', 'revision'].some(key => key in body && typeof body[key] !== 'string')) {
      throw new Error('分支确认参数无效');
    }
    return body;
  }

  app.post('/api/v2/sessions/:id/branches', async (c) => {
    const id = c.req.param('id');
    const body = (await c.req.json().catch(() => ({}))) as { title?: string };
    try {
      const branch = await ctx.runManager.withIdleSession(id, () => ctx.branchManager.openBranch(id, body.title));
      return c.json({ ok: true, branch, session: readBranchState(id, branch.id, 'active') });
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
    }
  });

  app.post('/api/v2/sessions/:id/branches/:branchId/commit', async (c) => {
    const id = c.req.param('id');
    const branchId = c.req.param('branchId');
    try {
      const body = confirmation(await c.req.text());
      const res = await ctx.runManager.withIdleSession(id, () =>
        ctx.branchManager.commitBranch(id, branchId, body.summary, body.revision),
      );
      return c.json({ ok: true, ...res, session: readBranchState(id, branchId, 'committed') });
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
    }
  });

  app.post('/api/v2/sessions/:id/branches/:branchId/abort', async (c) => {
    const id = c.req.param('id');
    const branchId = c.req.param('branchId');
    try {
      const body = confirmation(await c.req.text());
      const res = await ctx.runManager.withIdleSession(id, () =>
        ctx.branchManager.abortBranch(id, branchId, body.reason, body.revision,
          () => ctx.asyncCoordinator.killBranchTasks(id, branchId)));
      return c.json({ ok: true, ...res, session: readBranchState(id, branchId, 'aborted') });
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
    }
  });

  // Deterministic Workspace Preset Scripts & Trace-Driven ROI Crystallizer
  app.get('/api/v2/sessions/:id/presets', async (c) => {
    const session = ctx.store.getSession(c.req.param('id'));
    if (!session) return c.json({ error: '会话不存在' }, 404);
    const wsPresets = await ctx.crystallizer.listPresets(session.workspaceDir);
    const bundlePresets = ctx.pluginBundleManager.listActiveBundlePresets();
    const merged = [...wsPresets];
    for (const bp of bundlePresets) {
      if (!merged.some((p) => p.name === bp.name)) merged.push(bp);
    }
    return c.json({ presets: merged });
  });

  app.post('/api/v2/sessions/:id/presets/:name/run', async (c) => {
    const id = c.req.param('id');
    const name = decodeURIComponent(c.req.param('name'));
    const session = ctx.store.getSession(id);
    if (!session) return c.json({ error: '会话不存在' }, 404);
    const body = (await c.req.json().catch(() => ({}))) as { async?: boolean };
    try {
      ctx.store.runtime.assertReconciled(id);
      ctx.store.workspace.assertNoRewrite(id);
      const out = await ctx.crystallizer.runPreset({
        sessionId: id,
        workspaceDir: session.workspaceDir,
        name,
        asyncOverride: body.async,
        signal: c.req.raw.signal,
      });
      if (out.result.status === 'failed') {
        return c.json({ error: '预设执行失败', ...out, session: ctx.store.getSession(id) }, 422);
      }
      return c.json({ ok: !out.result.backgrounded, ...out, session: ctx.store.getSession(id) });
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
    }
  });

  app.get('/api/v2/crystallizer/candidates', (c) => {
    const wsDir = c.req.query('workspaceDir');
    const status = c.req.query('status') as 'proposed' | 'materialized' | 'dismissed' | undefined;
    const workspaceHash = wsDir ? computeWorkspaceHash(wsDir) : undefined;
    return c.json({
      candidates: ctx.store.evolution.listCrystallizationCandidates({ workspaceHash, status }),
    });
  });

  app.post('/api/v2/crystallizer/scan', async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as {
      workspaceDir?: string;
      sessionId?: string;
      minOccurrences?: number;
    };
    const wsDir =
      body.workspaceDir ||
      (body.sessionId ? ctx.store.getSession(body.sessionId)?.workspaceDir : undefined);
    if (!wsDir) return c.json({ error: '缺少 workspaceDir 或 sessionId' }, 400);
    const candidates = await ctx.crystallizer.scanWorkspaceTraces(wsDir, body.minOccurrences ?? 3);
    return c.json({ ok: true, candidates });
  });

  app.post('/api/v2/crystallizer/candidates/:id/materialize', async (c) => {
    const id = c.req.param('id');
    const body = (await c.req.json().catch(() => ({}))) as {
      workspaceDir?: string;
      sessionId?: string;
      name?: string;
    };
    const wsDir =
      body.workspaceDir ||
      (body.sessionId ? ctx.store.getSession(body.sessionId)?.workspaceDir : undefined);
    if (!wsDir) return c.json({ error: '缺少 workspaceDir 或 sessionId' }, 400);
    try {
      const res = await ctx.crystallizer.materializeCandidate(id, wsDir, body.name);
      return c.json({ ok: true, ...res });
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
    }
  });

  app.post('/api/v2/crystallizer/candidates/:id/dismiss', (c) => {
    try {
      const candidate = ctx.crystallizer.dismissCandidate(c.req.param('id'));
      return c.json({ ok: true, candidate });
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
    }
  });

  // Zero-Resident-Token Failure Immunity Cards Management
  app.get('/api/v2/immunity', (c) => {
    const wsDir = c.req.query('workspaceDir');
    const status = c.req.query('status') as 'candidate' | 'active' | 'deprecated' | undefined;
    const workspaceHash = wsDir ? resolveProjectIdentity(wsDir).projectId : undefined;
    return c.json({
      cards: ctx.store.evolution.listImmunityCards({ workspaceHash, status }),
    });
  });

  function setCardStatus(card: ImmunityCard, status: ImmunityCard['status']) {
    card.status = status;
    if (status === 'active') {
      card.confidence = Math.max(card.confidence, 0.8);
      card.expiresAt = new Date(Date.now() + 30 * 86_400_000).toISOString();
    }
  }

  app.post('/api/v2/immunity/:id/counterfactual', async c => {
    const body: unknown = await c.req.json().catch(() => null);
    return ctx.store.memory.transaction(() => {
      const card = evolution.getImmunityCard(c.req.param('id'));
      if (!card) return c.json({ error: '免疫卡片不存在' }, 404);
      if (ctx.store.memory.item(card.id)?.status === 'pending') {
        return c.json({ error: '请在演化收件箱审核或编辑候选' }, 409);
      }
      if (!body || typeof body !== 'object' || Array.isArray(body) ||
          !('pairs' in body) || !Array.isArray(body.pairs)) {
        return c.json({ error: '请提供包含 pairs 数组的 JSON 对象' }, 400);
      }
      let report;
      try {
        report = evaluateCandidateExperience(card.id, body.pairs);
      } catch {
        return c.json({ error: '反事实评估数据无效或包含敏感信息' }, 400);
      }
      // Deprecated cards require explicit restoration, like archived wiki memories.
      const status = applyCounterfactualVerdict(
        card.status === 'deprecated' ? 'archived' : card.status, report.decision);
      setCardStatus(card, status === 'archived' ? 'deprecated' : status);
      card.updatedAt = new Date().toISOString();
      // Flush pending index changes before the SQLite upsert can enqueue the same ID again.
      const memoryId = pitfallId(card.id);
      ctx.store.memory.get(memoryId);
      evolution.saveImmunityCard(card);
      const saved = evolution.getImmunityCard(card.id);
      if (ctx.store.memory.get(memoryId)?.status !== status ||
          saved?.status !== card.status || saved.confidence !== card.confidence ||
          saved.expiresAt !== card.expiresAt || saved.updatedAt !== card.updatedAt) {
        throw new Error('反事实评估后免疫卡片回读不一致');
      }
      return c.json({ ok: true, report, card: saved });
    });
  });

  app.patch('/api/v2/immunity/:id', async (c) => {
    const body = (await c.req.json()) as {
      status?: 'candidate' | 'active' | 'deprecated';
      recommendedFix?: string;
      avoidAction?: string;
    };
    const card = ctx.store.evolution.getImmunityCard(c.req.param('id'));
    if (!card) return c.json({ error: '免疫卡片不存在' }, 404);
    if (ctx.store.memory.item(card.id)?.status === 'pending') {
      return c.json({ error: '请在演化收件箱审核或编辑候选' }, 409);
    }
    if (body.status && ['candidate', 'active', 'deprecated'].includes(body.status)) {
      setCardStatus(card, body.status);
    }
    if (body.recommendedFix !== undefined) card.recommendedFix = body.recommendedFix.trim();
    if (body.avoidAction !== undefined) card.avoidAction = body.avoidAction.trim();
    card.updatedAt = new Date().toISOString();
    ctx.store.evolution.saveImmunityCard(card);
    const saved = ctx.store.evolution.getImmunityCard(card.id);
    if (saved?.status !== card.status) throw new Error('更新免疫卡失败');
    return c.json({ ok: true, card: saved });
  });

  app.delete('/api/v2/immunity/:id', (c) => {
    const id = c.req.param('id');
    ctx.store.memory.transaction(() => {
      const item = ctx.store.memory.item(id);
      if (item?.status === 'pending') ctx.store.memory.resolve(item, 'dismissed');
      ctx.store.evolution.deleteImmunityCard(id);
      if (ctx.store.evolution.getImmunityCard(id)) throw new Error('删除免疫卡失败');
    });
    return c.json({ ok: true });
  });

  // 10. Experience Notes (Human-readable Memory / Wiki)
  app.get('/api/v2/notes', (c) => {
    return c.json({ notes: ctx.store.listNotes() });
  });

  app.post('/api/v2/notes', async (c) => {
    const body = (await c.req.json()) as Partial<ExperienceNote>;
    if (!body.title?.trim() || !body.content?.trim()) {
      return c.json({ error: '标题和内容不能为空' }, 400);
    }
    const now = new Date().toISOString();
    const constraints = body.envConstraints ?? {};
    const validList = (v: unknown) =>
      v === undefined ||
      (Array.isArray(v) && v.length <= 50 && v.every((x) => typeof x === 'string' && x.trim() && x.length < 128));
    if (
      !validList(body.tags) ||
      !validList(constraints.os) ||
      !validList(constraints.requiredCapabilities) ||
      !validList(constraints.runtimeKind) ||
      constraints.runtimeKind?.some((k) => !['local', 'cloud'].includes(k))
    ) {
      return c.json({ error: '标签和环境条件无效' }, 400);
    }
    const note: ExperienceNote = {
      envConstraints: constraints,
      id: body.id ?? newId('note'),
      title: body.title.trim(),
      tags: body.tags ?? [],
      content: body.content.trim(),
      sourceSessionId: body.sourceSessionId,
      enabled: body.enabled ?? true,
      createdAt: now,
      updatedAt: now,
    };
    ctx.store.saveNote(note);
    return c.json({ note: ctx.store.listNotes().find((n) => n.id === note.id) });
  });

  app.post('/api/v2/sessions/:id/summarize-note', async (c) => {
    const session = ctx.store.getSession(c.req.param('id'));
    if (!session) return c.json({ error: '会话不存在' }, 404);
    const msgs = ctx.store.listMessages(session.id);
    if (msgs.length === 0) return c.json({ error: '会话暂无消息可总结' }, 400);

    let modelClient;
    try {
      modelClient = ctx.resolveModelClient(session.providerId, session.model);
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
    }

    const transcript = msgs
      .map((m) => `${m.role === 'user' ? '用户' : '助手'}: ${m.content}`)
      .join('\n\n');

    const completion = await modelClient.complete({
      messages: [
        {
          role: 'system',
          content: '请从以下对话中提炼一条可复用的操作经验笔记（Markdown格式，包含关键步骤与避坑点，200字以内）。',
        },
        { role: 'user', content: transcript },
      ],
    });

    const now = new Date().toISOString();
    const note: ExperienceNote = {
      id: newId('note'),
      title: `${session.title} / 经验总结`,
      tags: ['自动总结'],
      content: completion.content.trim(),
      sourceSessionId: session.id,
      enabled: false,
      createdAt: now,
      updatedAt: now,
    };
    ctx.store.saveNote(note);
    return c.json({ note: ctx.store.listNotes().find((n) => n.id === note.id) });
  });

  app.get('/api/v2/notes/:id/history', (c) => c.json({ history: ctx.store.noteHistory(c.req.param('id')) }));

  app.post('/api/v2/notes/:id/restore/:version', (c) => {
    const id = c.req.param('id');
    const prior = ctx.store.noteHistory(id).find((n) => n.version === Number(c.req.param('version')));
    if (!prior) return c.json({ error: '找不到历史版本' }, 404);
    ctx.store.saveNote({ ...prior, updatedAt: new Date().toISOString() });
    return c.json({ note: ctx.store.listNotes().find((n) => n.id === id) });
  });

  app.delete('/api/v2/notes/:id', (c) => {
    ctx.store.deleteNote(c.req.param('id'));
    return c.json({ ok: true });
  });
}
