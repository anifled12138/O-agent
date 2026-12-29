import type { Hono } from 'hono';
import { newId } from '@harness/protocol';
import type { Role, SubagentOrchestratorService } from '@harness/agents';
import type { ServerRouteContext } from './context.js';
import type { SubagentExecutor } from '../plugins/async-tasks.js';
import type { CustomSubagentDispatcher } from '../agent-runner.js';

export function registerAgentRoutes(app: Hono, ctx: ServerRouteContext): void {
  const { kernel, store, approvalBroker, asyncCoordinator } = ctx;
  const dao = store.agents;
  kernel.provideService(kernel.rootScope, 'agents.host', {
    approvalBroker, resolveModelClient: ctx.resolveModelClient, buildRemoteToolExecutor: ctx.buildRemoteToolExecutor,
  });
  asyncCoordinator.setSubagentExecutor(args => kernel.services.require<SubagentExecutor>('agents.background')(args));

  const roles = '/api/v2/agents/roles';
  const tasks = '/api/v2/sessions/:id/subagents';
  app.get(roles, c => c.json({ roles: dao.listRoles() }));
  app.get(roles + '/:id', c => {
    const role = dao.getRole(c.req.param('id')!);
    return role ? c.json({ role }) : c.json({ error: '角色不存在' }, 404);
  });
  app.post(roles, async c => {
    try {
      const body = await c.req.json<Partial<Role>>();
      const id = body.id ?? newId('role');
      if (typeof id !== 'string') throw new Error('角色 ID 无效');
      if (dao.getRole(id)) return c.json({ error: '角色已存在' }, 409);
      return c.json({ role: dao.saveRole({ ...body, id }) }, 201);
    } catch (e) { return c.json({ error: String(e) }, 400); }
  });
  app.on(['PUT', 'PATCH'], roles + '/:id', async c => {
    const id = c.req.param('id')!;
    if (!dao.getRole(id)) return c.json({ error: '角色不存在' }, 404);
    try {
      return c.json({ role: dao.saveRole({ ...await c.req.json<Partial<Role>>(), id }) });
    } catch (e) { return c.json({ error: String(e) }, 400); }
  });
  app.delete(roles + '/:id', c => {
    try {
      return dao.deleteRole(c.req.param('id')!) ? c.json({ ok: true }) : c.json({ error: '角色不存在' }, 404);
    } catch (e) { return c.json({ error: String(e) }, 400); }
  });
  app.get(tasks, c => {
    const id = c.req.param('id');
    return store.getSession(id) ? c.json({ tasks: dao.listTasks(id) }) : c.json({ error: '会话不存在' }, 404);
  });
  app.post(tasks + '/:taskId/cancel', c => {
    const id = c.req.param('id')!;
    const taskId = c.req.param('taskId')!;
    if (!store.getSession(id)) return c.json({ error: '会话不存在' }, 404);
    const runner = kernel.getService<SubagentOrchestratorService>('agents.runner');
    const cancelled = runner?.cancelTask?.(id, taskId);
    const task = dao.listTasks(id).find(t => t.id === taskId);
    if (!task) return c.json({ error: '子任务不存在' }, 404);
    if (!cancelled || task.status !== 'cancelled' || !task.endedAt)
      return c.json({ error: '子任务无法取消', status: task.status }, 409);
    return c.json({ ok: true, status: task.status });
  });
  app.post(tasks, async c => {
    const session = store.getSession(c.req.param('id'));
    if (!session) return c.json({ error: '会话不存在' }, 404);
    const dispatch = kernel.getService<CustomSubagentDispatcher>('agents.runner');
    if (!dispatch) return c.json({ error: '子代理未启用' }, 409);
    try {
      const args = await c.req.json<Record<string, unknown>>();
      const result = await dispatch({ session, args, kernel, signal: c.req.raw.signal,
        modelClient: ctx.resolveModelClient(session.providerId, session.model),
        remoteToolExecutor: ctx.buildRemoteToolExecutor(session) });
      return c.json(result.output as Record<string, unknown>, args.async === true ? 202 : 200);
    } catch (e) { return c.json({ error: String(e) }, 400); }
  });
}
