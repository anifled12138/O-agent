import type { Hono } from 'hono';
import { newId } from '@harness/protocol';
import { buildSessionHandoffDigest } from '../compaction.js';
import type { ChatSession } from '../store.js';
import type { ServerRouteContext } from './context.js';
import { registerSessionCrud } from './sessions-crud.js';
import { registerSessionDag } from './sessions-dag.js';
import { registerSessionChat, registerSessionControls } from './sessions-chat.js';
import { registerSessionSteps, registerSessionHistory } from './sessions-history.js';

export function registerSessionRoutes(app: Hono, ctx: ServerRouteContext): void {
  // The approval middleware must wrap every subsequent API route.
  registerSessionCrud(app, ctx);
  registerSessionDag(app, ctx);
  registerSessionChat(app, ctx);
  registerSessionSteps(app, ctx);
  registerSessionControls(app, ctx);
  registerSessionHistory(app, ctx);

  const { store } = ctx;
  const prefix = '会话交接\n';
  function readHandoff(source: ChatSession) {
    // Until the first run, the fork's only committed task state is its seed.
    if (source.compactedSummary?.startsWith(prefix) && !source.compactedUpToMessageId &&
        !store.runtime.getLatestRun(source.id)) {
      return JSON.parse(source.compactedSummary.slice(prefix.length)) as ReturnType<typeof buildSessionHandoffDigest>;
    }
    return buildSessionHandoffDigest(store, source.id);
  }

  app.get('/api/v2/sessions/:id/handoff', c => {
    const source = store.getSession(c.req.param('id'));
    if (!source) return c.json({ error: '会话不存在' }, 404);
    return c.json({ handoff: readHandoff(source) });
  });

  app.post('/api/v2/sessions/:id/handoff-fork', async c => {
    const raw = await c.req.text();
    let body: { title?: string };
    try {
      body = raw.trim() ? JSON.parse(raw) : {};
    } catch {
      return c.json({ error: '无效的 JSON' }, 400);
    }
    if (!body || typeof body !== 'object' || Array.isArray(body) ||
        (body.title !== undefined && typeof body.title !== 'string')) {
      return c.json({ error: '请提供有效的交接标题' }, 400);
    }
    const result = store.withSessionWrite(() => {
      const source = store.getSession(c.req.param('id'));
      if (!source) return;
      const handoff = readHandoff(source);
      const compactedSummary = prefix + JSON.stringify(handoff);
      const id = newId('sess');
      const title = body.title?.trim() || `${source.title} (交接)`;
      const now = new Date().toISOString();
      const { providerId, model, executionNodeId, workspaceDir, permissionProfile, compressAt } = source;
      // No cursor, branch, checkpoints or executable DAG belong to the new history.
      store.createSession({
        id, title, providerId, model, executionNodeId, workspaceDir, permissionProfile, compressAt,
        compactedSummary, status: 'idle', planSteps: [], createdAt: now, updatedAt: now,
      });
      const session = store.getSession(id);
      if (!session || session.compactedSummary !== compactedSummary || session.title !== title ||
          session.workspaceDir !== workspaceDir || session.permissionProfile !== permissionProfile ||
          session.messageCount !== 0 || session.compactedUpToMessageId || session.status !== 'idle') {
        throw new Error('交接会话回读不一致');
      }
      return { session, handoff };
    });
    if (!result) return c.json({ error: '会话不存在' }, 404);
    return c.json({ ok: true, ...result });
  });
}
