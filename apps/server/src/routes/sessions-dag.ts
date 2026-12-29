import type { Hono } from 'hono';
import { computeStepInvalidationClosure } from '../step-graph.js';
import type { ServerRouteContext } from './context.js';

export function registerSessionDag(app: Hono, { store, runManager }: ServerRouteContext) {
  const path = '/api/v2/sessions/:id/dag';
  app.get(path, c => store.withSessionWrite(() => {
    const session = store.getSession(c.req.param('id'));
    if (!session) return c.json({ error: '会话不存在' }, 404);
    return c.json(store.dag.graph(session));
  }));

  // Retry schedules work for the next DAG turn. Neither action dispatches tools or rolls back files.
  for (const action of ['retry', 'skip'] as const) {
    app.post(`${path}/nodes/:nodeId/${action}`, async c => {
      const sessionId = c.req.param('id');
      const id = c.req.param('nodeId');
      let reason: string | undefined;
      if (action === 'skip') {
        const body = await c.req.text();
        try {
          const data: unknown = body.trim() ? JSON.parse(body) : {};
          if (!data || typeof data !== 'object' || Array.isArray(data) ||
              ('reason' in data && typeof data.reason !== 'string'))
            return c.json({ error: '请提供文本格式的跳过原因' }, 400);
          if ('reason' in data && typeof data.reason === 'string') reason = data.reason.trim();
        } catch (error) {
          if (error instanceof SyntaxError) return c.json({ error: '无效的 JSON' }, 400);
          throw error;
        }
      }

      let release: () => void;
      try {
        release = runManager.reserveIdle(sessionId);
      } catch (error) {
        return c.json({ error: String(error) }, 409);
      }
      try {
        return store.withSessionWrite(() => {
          const session = store.getSession(sessionId);
          if (!session) return c.json({ error: '会话不存在' }, 404);
          const { nodes } = store.dag.graph(session);
          const target = nodes.find(node => node.id === id);
          if (!target) return c.json({ error: '节点不存在' }, 404);
          if (session.activeBranchId || store.runtime.getActiveLease(sessionId) ||
              store.runtime.pendingEffects(sessionId).length || nodes.some(node => node.status === 'running') ||
              ['running', 'verifying', 'waiting_approval', 'waiting_user', 'needs_reconciliation'].includes(session.status))
            return c.json({ error: '请先结束当前运行、分支或待核实的操作' }, 409);
          if (action === 'skip' && (target.status === 'done' || target.status === 'skipped'))
            return c.json({ error: '节点已完成或已跳过' }, 409);

          const change = action === 'retry'
            ? { status: 'pending' as const,
                invalidated: new Set(computeStepInvalidationClosure(session.planSteps, id).invalidatedIds) }
            : { status: 'skipped' as const, summary: reason || '用户手动跳过' };
          const saved = store.dag.apply(session, id, change);
          return c.json(store.dag.graph(saved.session, saved.nodes));
        });
      } finally {
        release();
      }
    });
  }
}
