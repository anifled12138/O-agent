import { Hono, type Context } from 'hono';
import type { EvolutionInboxDecision, MemoryScope } from '@harness/protocol';
import { computeWorkspaceHash } from '../plugins/failure-immunity.js';
import type { ServerRouteContext } from './context.js';

class InputError extends Error {
  constructor(message: string, readonly status: 400 | 404 | 409 = 400) { super(message); }
}

async function body(c: Context) {
  const value: unknown = await c.req.json().catch(() => null);
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new InputError('需要 JSON 对象');
  return value as Record<string, unknown>;
}

function text(value: unknown, max: number) {
  if (typeof value !== 'string' || !value.trim() || value.length > max) {
    throw new InputError(`文本不能为空或超过 ${max} 个字符`);
  }
  return value.trim();
}

function fields(input: Record<string, unknown>) {
  const { title, content, tags, enabled } = input;
  if (enabled !== undefined && typeof enabled !== 'boolean') throw new InputError('enabled 必须是布尔值');
  if (tags !== undefined && (!Array.isArray(tags) || tags.length > 50)) throw new InputError('标签最多 50 个');
  return {
    ...(title !== undefined && { title: text(title, 200) }),
    ...(content !== undefined && { content: text(content, 16000) }),
    ...(tags !== undefined && { tags: tags.map(tag => text(tag, 128)) }),
    ...(enabled !== undefined && { enabled }),
  };
}

function scopeOf(value: unknown): MemoryScope {
  if (value === 'user' || value === 'project' || value === 'session') return value;
  throw new InputError('记忆范围无效');
}

export function registerMemoryRoutes(app: Hono, ctx: ServerRouteContext): void {
  const routes = new Hono();
  const { store, crystallizer } = ctx;
  const memory = store.memory;

  routes.onError((error, c) => {
    if (error instanceof InputError) return c.json({ error: error.message }, error.status);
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
    return { sessionId, workspaceHash: [...hashes][0] as string | undefined };
  }

  function current(id: string) {
    const record = memory.get(id);
    if (!record) throw new InputError('记忆不存在', 404);
    return record;
  }

  routes.get('/memory', c => {
    const query = c.req.query();
    const { workspaceHash, sessionId } = context(query);
    const scope = query.scope === undefined ? undefined : scopeOf(query.scope);
    const memories = memory.list(workspaceHash, sessionId).filter(m => !scope || m.scope === scope);
    return c.json({ memories });
  });

  routes.post('/memory', async c => {
    const input = await body(c);
    const scope = scopeOf(input.scope);
    const { sessionId, workspaceHash } = context(input);
    if (scope === 'session' && !sessionId) throw new InputError('缺少 sessionId');
    if (scope === 'project' && !workspaceHash) throw new InputError('缺少工作区');
    const draft = fields(input);
    if (!draft.title || !draft.content) throw new InputError('缺少标题或内容');
    const record = memory.create({
      scope, workspaceHash: scope === 'user' ? null : workspaceHash, sessionId: scope === 'session' ? sessionId : null,
      title: draft.title, content: draft.content, tags: draft.tags ?? [], enabled: draft.enabled ?? true,
    });
    return c.json({ memory: record }, 201);
  });

  routes.get('/memory/:id', c => c.json({ memory: current(c.req.param('id')) }));
  routes.patch('/memory/:id', async c => {
    const changes = fields(await body(c));
    if (!Object.keys(changes).length) throw new InputError('缺少可编辑字段');
    return c.json({ memory: memory.edit(current(c.req.param('id')), changes) });
  });
  routes.get('/memory/:id/history', c => c.json({ history: memory.history(current(c.req.param('id')).id) }));
  routes.post('/memory/:id/restore/:version', c => {
    const record = current(c.req.param('id'));
    const prior = memory.history(record.id).find(m => m.version === Number(c.req.param('version')));
    if (!prior) throw new InputError('版本不存在', 404);
    return c.json({ memory: memory.edit(record, { title: prior.title, content: prior.content,
      tags: prior.tags, enabled: prior.enabled }) });
  });
  routes.post('/memory/:id/feedback', async c => {
    if ((await body(c)).outcome !== 'counterexample') throw new InputError('反馈类型无效');
    return c.json({ memory: memory.counterexample(current(c.req.param('id'))) });
  });
  routes.delete('/memory/:id', c => {
    memory.delete(current(c.req.param('id')).id);
    return c.json({ ok: true });
  });

  routes.get('/evolution/inbox', c => {
    const { workspaceHash } = context(c.req.query());
    const status = c.req.query('status') ?? 'pending';
    if (!['pending', 'dismissed', 'accepted', 'all'].includes(status)) throw new InputError('审核状态无效');
    return c.json({ items: memory.inbox(workspaceHash, status === 'all' ? undefined : status) });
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
        if (store.evolution.getImmunityCard(card.id)?.status !== card.status) throw new Error('免疫卡更新失败');
      } else if (accept) {
        // Global notes have no workspace key. Reviewed SOPs belong to project memory only.
        const tags = Array.isArray(item.payload.tags) ? item.payload.tags.map(String) : [];
        const saved = memory.create({ scope: 'project', workspaceHash: item.workspaceHash, sessionId: null,
          title: text(title, 200), content: text(content, 16000), tags, enabled: true }, item);
        Object.assign(payload, { memoryId: saved.id });
      }
      return c.json({ item: memory.resolve({ ...item, title, payload }, accept ? 'accepted' : 'dismissed') });
    });
  });
  app.route('/api/v2', routes);
}
