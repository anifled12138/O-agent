import { Hono, type Context } from 'hono';
import type { EvolutionInboxDecision, MemoryCard, MemoryCardKind, MemoryLifecycleStatus, MemoryScope } from '@harness/protocol';
import { MemoryInputError } from '@harness/wiki';
import { computeWorkspaceHash, resolveProjectIdentity } from '../plugins/project-identity.js';
import { pitfallId } from '../store-memory.js';
import { runSleepTimeDream, undoDreamDecision } from '../memory-dream.js';
import type { ServerRouteContext } from './context.js';
import { appendDailyMemory, listMemoryFiles, memorySlot, readMemoryFile, validateWorkspaceDir, writeMemoryFile } from '../memory-files.js';

class InputError extends Error {
  constructor(message: string, readonly status: 400 | 404 | 409 = 400) { super(message); }
}

async function body(c: Context) {
  const value: unknown = await c.req.json().catch(() => null);
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new InputError('需要 JSON 对象');
  return value as Record<string, unknown>;
}

function text(value: unknown, max: number, message?: string) {
  if (typeof value !== 'string' || !value.trim() || value.length > max) {
    throw new InputError(message ?? `文本不能为空或超过 ${max} 个字符`);
  }
  return value.trim();
}

function timestamp(value: unknown): string {
  const message = '时间戳格式无效';
  // Keep the existing 64-character route contract for temporal fields.
  const trimmed = text(value, 64, message);
  const iso = /^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:\d{2})?)?$/i;
  const parsed = Date.parse(trimmed);
  if (!iso.test(trimmed) || !Number.isFinite(parsed)) throw new InputError(message);
  // Date.parse can roll an impossible calendar day into the following month.
  if (trimmed.length === 'YYYY-MM-DD'.length && !new Date(parsed).toISOString().startsWith(trimmed))
    throw new InputError(message);
  return trimmed;
}

function statusOf(value: unknown): MemoryLifecycleStatus {
  if (value === 'active' || value === 'archived' || value === 'candidate') return value;
  throw new InputError('记忆状态无效');
}

function kindOf(value: unknown): MemoryCardKind {
  if (value === 'fact' || value === 'decision' || value === 'preference' || value === 'pitfall' || value === 'sop') return value;
  throw new InputError('记忆类型无效');
}

function fields(input: Record<string, unknown>, existing?: Pick<MemoryCard, 'validFrom' | 'validTo'>) {
  const { title, content, tags, evidenceFiles, enabled, pinned, status, kind, subject, predicate, summary,
    validFrom, validTo, recordedAt, invalidatedAt } = input;
  if (enabled !== undefined && typeof enabled !== 'boolean') throw new InputError('enabled 必须是布尔值');
  if (pinned !== undefined && typeof pinned !== 'boolean') throw new InputError('pinned 必须是布尔值');
  if (evidenceFiles !== undefined && (!Array.isArray(evidenceFiles) || evidenceFiles.length > 100))
    throw new InputError('证据文件最多 100 个');
  if (tags !== undefined && (!Array.isArray(tags) || tags.length > 50)) throw new InputError('标签最多 50 个');
  const draft = {
    ...(title !== undefined && { title: text(title, 200) }),
    ...(content !== undefined && { content: text(content, 16000) }),
    ...(evidenceFiles !== undefined && { evidenceFiles: evidenceFiles.map(file => text(file, 4096)) }),
    ...(tags !== undefined && { tags: tags.map(tag => text(tag, 128)) }),
    ...(enabled !== undefined && { enabled }),
    ...(pinned !== undefined && { pinned }),
    ...(status !== undefined && { status: statusOf(status) }),
    ...(kind !== undefined && { kind: kindOf(kind) }),
    ...(subject !== undefined && { subject: text(subject, 200) }),
    ...(predicate !== undefined && { predicate: text(predicate, 200) }),
    ...(summary !== undefined && { summary: text(summary, 1000) }),
    ...(validFrom !== undefined && { validFrom: timestamp(validFrom) }),
    ...(validTo !== undefined && { validTo: validTo === null ? undefined : timestamp(validTo) }),
    ...(recordedAt !== undefined && { recordedAt: timestamp(recordedAt) }),
    ...(invalidatedAt !== undefined && { invalidatedAt: invalidatedAt === null ? undefined : timestamp(invalidatedAt) }),
  };
  if (validFrom !== undefined || validTo !== undefined) {
    const from = draft.validFrom ?? existing?.validFrom;
    const to = validTo === undefined ? existing?.validTo : draft.validTo;
    if (from && to && Date.parse(to) < Date.parse(from)) throw new InputError('validTo 不能早于 validFrom');
  }
  return draft;
}

function scopeOf(value: unknown): MemoryScope {
  if (value === 'user' || value === 'project' || value === 'workspace' || value === 'session') return value;
  throw new InputError('记忆范围无效');
}

export function registerMemoryRoutes(app: Hono, ctx: ServerRouteContext): void {
  const routes = new Hono();
  const { store, crystallizer } = ctx;
  const memory = store.memory;

  routes.onError((error, c) => {
    if (error instanceof InputError) return c.json({ error: error.message }, error.status);
    if (error instanceof MemoryInputError) return c.json({ error: error.message }, 400);
    console.error('memory.operation_failed', error);
    return c.json({ error: '记忆操作未完成' }, 500);
  });

  function context(input: Record<string, unknown>) {
    const sessionId = input.sessionId === undefined ? undefined : text(input.sessionId, 200);
    const session = sessionId && store.getSession(sessionId);
    if (sessionId && !session) throw new InputError('会话不存在', 404);
    const dir = input.workspaceDir === undefined ? undefined : text(input.workspaceDir, 4096);
    const hash = input.workspaceHash === undefined ? undefined : text(input.workspaceHash, 16);
    if (hash && !/^[a-f0-9]{16}$/.test(hash)) throw new InputError('工作区标识无效');
    const hashes = new Set([hash, dir && computeWorkspaceHash(dir), session && computeWorkspaceHash(session.workspaceDir)]
      .filter((v): v is string => Boolean(v)));
    if (hashes.size > 1) throw new InputError('工作区不匹配');
    const workspaceHash = [...hashes][0] as string | undefined;
    const workspaceDir = session ? session.workspaceDir : dir;
    const identity = workspaceDir ? resolveProjectIdentity(workspaceDir) : undefined;
    const projectId = input.projectId === undefined ? identity?.projectId ?? workspaceHash : text(input.projectId, 200);
    const workspaceId = input.workspaceId === undefined ? identity?.workspaceId ?? workspaceHash : text(input.workspaceId, 200);
    if ((identity && (projectId !== identity.projectId || workspaceId !== identity.workspaceId)) ||
        (!identity && hash && workspaceId !== hash)) throw new InputError('项目或工作区标识不匹配');
    return { sessionId, workspaceHash, projectId, workspaceId };
  }

  function current(id: string) {
    const record = memory.get(id);
    if (!record) throw new InputError('记忆不存在', 404);
    return record;
  }

  function editable(id: string) {
    const record = current(id);
    if (id.startsWith('pitfall_'))
      throw new InputError('请在演化收件箱审核候选，或通过免疫卡接口修改避坑规则', 409);
    return record;
  }

  routes.get('/memory', c => {
    const query = c.req.query();
    const ctx = context(query);
    const scope = query.scope === undefined ? undefined : scopeOf(query.scope);
    const status = query.status === undefined ? undefined : statusOf(query.status);
    if (query.pinned !== undefined && !['true', 'false', '1', '0'].includes(query.pinned))
      throw new InputError('pinned 筛选无效');
    const pinned = query.pinned === undefined ? undefined : ['true', '1'].includes(query.pinned);
    if (query.includeLegacyNotes === '1' || (query.includeLegacyNotes === undefined && memory.hasNewLegacyNotes()))
      memory.migrateLegacyNotes(store.listNotes());
    const memories = memory.list(ctx.workspaceId ? ctx : undefined).filter(m =>
      (!scope || m.scope === scope) && (!status || m.status === status) &&
      (pinned === undefined || m.pinned === pinned) && (query.projectId === undefined || m.projectId === ctx.projectId));
    return c.json({ memories });
  });

  routes.post('/memory/migrate-legacy-notes', c => {
    const result = memory.migrateLegacyNotes(store.listNotes());
    return c.json({ ok: true, ...result });
  });

  routes.post('/memory', async c => {
    const input = await body(c);
    const scope = scopeOf(input.scope);
    const { sessionId, workspaceHash, projectId, workspaceId } = context(input);
    if (scope === 'session' && !sessionId) throw new InputError('缺少 sessionId');
    if (scope === 'project' && !projectId) throw new InputError('缺少项目');
    if (scope === 'workspace' && !workspaceId) throw new InputError('缺少工作区');
    const draft = fields(input);
    if (!draft.title || !draft.content) throw new InputError('缺少标题或内容');
    const { title, content } = draft;
    return memory.transaction(() => {
      const record = memory.create({
        ...draft, title, content, scope,
        ...(scope !== 'user' && { workspaceHash, projectId, workspaceId }),
        sessionId: scope === 'session' ? sessionId : null,
      });
      const conflicts = memory.findConflicts(scope, record.projectId, record.workspaceId,
        record.subject, record.predicate, record.id);
      return c.json({ memory: record, ...(conflicts.length > 0 && { conflicts }) }, 201);
    });
  });

  routes.get('/memory/privacy', c => c.json({ settings: memory.getPrivacySettings() }));
  routes.put('/memory/privacy', async c => c.json({ settings: memory.updatePrivacySettings(await body(c)) }));
  routes.post('/memory/revoke-session/:sessionId', c => {
    // Provenance survives removal of the original chat session.
    const counts = memory.revokeSessionDerived(text(c.req.param('sessionId'), 200));
    return c.json({ ok: true, ...counts });
  });
  routes.get('/memory/export', c => {
    const ctx = context(c.req.query());
    c.header('Cache-Control', 'no-store');
    return c.json(memory.markdownSnapshot(ctx.workspaceId || ctx.projectId || ctx.sessionId ? ctx : undefined));
  });

  routes.post('/memory/consolidate', async c => {
    return c.json(memory.consolidate(context(await body(c))));
  });
  routes.post('/memory/dream', async c => {
    const input = await body(c);
    const loc = fileLocation(input);
    if (!loc.workspaceDir) throw new InputError('需要工作区');
    context(input);
    return c.json(await runSleepTimeDream({ store, ...loc }));
  });
  routes.post('/memory/dream/:id/undo', async c => {
    const { workspaceDir } = fileLocation(await body(c));
    if (!workspaceDir) throw new InputError('需要工作区');
    return c.json(await undoDreamDecision(store, workspaceDir, c.req.param('id')));
  });
  routes.post('/memory/git-drift', async c => {
    const input = await body(c);
    const { projectId } = context(input);
    if (!projectId) throw new InputError('缺少项目');
    if (!Array.isArray(input.changedFiles)) throw new InputError('changedFiles 必须是文件路径数组');
    const flagged = memory.flagGitDrift(projectId, input.changedFiles.map(file => text(file, 4096)));
    return c.json({ flagged });
  });
  routes.post('/memory/recall', async c => {
    const input = await body(c);
    return c.json(memory.recall(input, context(input)));
  });
  function fileLocation(input: Record<string, unknown>) {
    const { workspaceDir, date } = input;
    if (workspaceDir !== undefined && (typeof workspaceDir !== 'string' || !workspaceDir.trim()))
      throw new InputError('工作区无效');
    if (workspaceDir) validateWorkspaceDir(workspaceDir);
    if (date !== undefined && typeof date !== 'string') throw new InputError('日期无效');
    return { dataDir: ctx.config.dataDir, workspaceDir, date };
  }

  routes.get('/memory/files', c => {
    c.header('Cache-Control', 'no-store');
    return c.json(listMemoryFiles(fileLocation(c.req.query())));
  });
  routes.get('/memory/files/:slot', c => {
    c.header('Cache-Control', 'no-store');
    return c.json(readMemoryFile(fileLocation(c.req.query()), memorySlot(c.req.param('slot'))));
  });
  routes.put('/memory/files/:slot', async c => {
    const input = await body(c);
    if (typeof input.content !== 'string') throw new InputError('需要文本内容');
    return c.json({ ok: true, ...writeMemoryFile(fileLocation(input), memorySlot(c.req.param('slot')), input.content) });
  });
  routes.post('/memory/flush', async c => {
    const input = await body(c);
    const { summary, keyFacts = [] } = input;
    if (typeof summary !== 'string' || !summary.trim() || !Array.isArray(keyFacts) ||
        keyFacts.some(f => typeof f !== 'string')) throw new InputError('需要摘要和有效的要点列表');
    const loc = fileLocation(input);
    const { sessionId, projectId } = context({ sessionId: input.sessionId, workspaceDir: loc.workspaceDir });
    const facts = [sessionId && '会话：' + sessionId, projectId && '项目：' + projectId, ...keyFacts].filter(Boolean);
    const { filePath, bytes, updatedAt } = appendDailyMemory({ dataDir: ctx.config.dataDir }, summary, facts);
    return c.json({ ok: true, filePath, bytes, updatedAt });
  });
  routes.get('/memory/:id', c => c.json({ memory: current(c.req.param('id')) }));
  routes.patch('/memory/:id', async c => {
    const input = await body(c);
    const record = editable(c.req.param('id'));
    if (input.supersede !== undefined) {
      const replacement = input.supersede === true ? input : input.supersede;
      if (!replacement || typeof replacement !== 'object' || Array.isArray(replacement))
        throw new InputError('supersede 需要新记忆');
      const draft = fields(replacement as Record<string, unknown>);
      if (!draft.content || (draft.status && draft.status !== 'active') || draft.invalidatedAt)
        throw new InputError('替代记忆必须提供正文并处于生效态');
      const saved = memory.supersede(record.id, {
        scope: record.scope, kind: record.kind, predicate: record.predicate,
        subject: record.subject === record.title ? draft.title ?? record.title : record.subject,
        tags: record.tags, pinned: record.pinned, ...draft, title: draft.title ?? record.title, content: draft.content,
      });
      return c.json({ memory: saved });
    }
    const changes = fields(input, record);
    if (!Object.keys(changes).length) throw new InputError('缺少可编辑字段');
    return c.json({ memory: memory.edit(record, changes) });
  });
  routes.get('/memory/:id/history', c => c.json({ history: memory.history(current(c.req.param('id')).id) }));
  routes.post('/memory/:id/restore/:version', c => {
    const record = editable(c.req.param('id'));
    const rawVersion = c.req.param('version');
    const version = Number(rawVersion);
    if (!/^\d+$/.test(rawVersion) || !Number.isSafeInteger(version) || version < 1)
      throw new InputError('版本号无效', 400);
    const prior = memory.history(record.id).find(m => m.version === version);
    if (!prior) throw new InputError('版本不存在', 404);
    return c.json({ memory: memory.edit(record, { title: prior.title, content: prior.content,
      tags: prior.tags, enabled: prior.enabled }) });
  });
  routes.post('/memory/:id/feedback', async c => {
    if ((await body(c)).outcome !== 'counterexample') throw new InputError('反馈类型无效');
    return c.json({ memory: memory.counterexample(current(c.req.param('id'))) });
  });
  routes.delete('/memory/:id', c => {
    const id = current(c.req.param('id')).id;
    if (c.req.query('hard') === '1') memory.hardDelete(id);
    else memory.delete(id);
    if (memory.get(id) || memory.history(id).length) throw new Error('删除记忆校验失败');
    return c.json({ ok: true });
  });

  routes.get('/evolution/inbox', c => {
    const { workspaceHash, projectId, sessionId } = context(c.req.query());
    const status = c.req.query('status') ?? 'pending';
    if (!['pending', 'dismissed', 'accepted', 'all'].includes(status)) throw new InputError('审核状态无效');
    const filter = status === 'all' ? undefined : status;
    const items = memory.inbox(workspaceHash ?? projectId, filter).filter(item =>
      item.payload.type !== 'conflict' || !sessionId || !item.payload.sessionId || item.payload.sessionId === sessionId);
    if (workspaceHash && projectId && workspaceHash !== projectId)
      items.push(...memory.inbox(projectId, filter).filter(item =>
        item.kind === 'immunity_card' || (item.payload.type === 'conflict' && item.payload.scope === 'project')));
    return c.json({ items });
  });

  routes.post('/evolution/inbox/:id/decision', async c => {
    const input = await body(c);
    if (input.action !== 'accept' && input.action !== 'dismiss') throw new InputError('审核操作无效');
    const decision: EvolutionInboxDecision = {
      action: input.action,
      editedTitle: input.editedTitle === undefined ? undefined : text(input.editedTitle, 200),
      editedContent: input.editedContent === undefined ? undefined : text(input.editedContent, 16000),
    };
    const item = memory.item(c.req.param('id'));
    if (!item) throw new InputError('候选不存在', 404);
    if (item.status !== 'pending') throw new InputError('候选已处理', 409);
    const accept = decision.action === 'accept';
    if (item.kind === 'memory' && item.payload.type === 'conflict') {
      // Acknowledgement is not permission to publish a SOP or change either card.
      return memory.transaction(() => c.json({ item: memory.resolve(item, accept ? 'accepted' : 'dismissed') }));
    }
    const title = accept ? decision.editedTitle ?? item.title : item.title;
    const content = accept ? decision.editedContent ?? String(item.payload.content) : String(item.payload.content);
    if (item.payload.candidateId === item.id) {
      if (accept) {
        const session = item.sourceSessionId && store.getSession(item.sourceSessionId);
        if (!session || session.executionNodeId !== ctx.config.runtimeId ||
            computeWorkspaceHash(session.workspaceDir) !== item.workspaceHash)
          throw new InputError('来源工作区已变化或不在本节点', 409);
        try {
          await crystallizer.materializeCandidate(item.id, session.workspaceDir, decision.editedTitle, decision.editedContent);
        } catch (error) {
          throw new InputError(error instanceof Error ? error.message : '写入失败', 409);
        }
      } else crystallizer.dismissCandidate(item.id);
      return c.json({ item: memory.item(item.id) });
    }
    return memory.transaction(() => {
      const payload = { ...item.payload, content };
      if (item.kind === 'immunity_card') {
        const card = store.evolution.getImmunityCard(item.id);
        if (!card || card.status !== 'candidate') throw new InputError('免疫卡状态已变化', 409);
        card.status = accept ? 'active' : 'deprecated';
        card.recommendedFix = content;
        card.avoidAction = title;
        card.updatedAt = new Date().toISOString();
        card.expiresAt = new Date(Date.now() + 30 * 86_400_000).toISOString();
        if (accept) card.confidence = Math.max(card.confidence, 0.8);
        store.evolution.saveImmunityCard(card);
        const saved = store.evolution.getImmunityCard(card.id);
        if (saved?.status !== card.status || saved.recommendedFix !== content || saved.avoidAction !== title)
          throw new Error('免疫卡更新失败');
        const pitfall = memory.get(pitfallId(card.id));
        if (pitfall?.status !== (accept ? 'active' : 'archived')) throw new Error('避坑记忆同步失败');
        Object.assign(payload, { memoryId: pitfall.id });
      } else if (accept) {
        // Use the scope captured during review, even if HEAD or the source session has since changed.
        const tags = Array.isArray(item.payload.tags) ? item.payload.tags.map(String) : [];
        const saved = memory.create({
          scope: item.payload.scope === 'workspace' ? 'workspace' : 'project', kind: 'sop',
          workspaceHash: item.workspaceHash, sessionId: null,
          projectId: String(item.payload.projectId ?? item.workspaceHash),
          workspaceId: String(item.payload.workspaceId ?? item.workspaceHash),
          sourceSessionId: item.sourceSessionId, sourceRunId: item.sourceRunId,
          sourceCommit: typeof item.payload.sourceCommit === 'string' ? item.payload.sourceCommit : undefined,
          title: text(title, 200), content: text(content, 16000), tags, enabled: true }, item);
        Object.assign(payload, { memoryId: saved.id });
      }
      return c.json({ item: memory.resolve({ ...item, title, payload }, accept ? 'accepted' : 'dismissed') });
    });
  });
  app.route('/api/v2', routes);
}
