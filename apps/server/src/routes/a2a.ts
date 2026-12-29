import path from 'node:path';
import { mkdirSync } from 'node:fs';
import { type Context, Hono } from 'hono';
import { streamSSE } from 'hono/streaming';
import { agentCard, boundary, promptText, taskState, terminal, wireTask } from '@harness/a2a';
import { newId, type RunRecord } from '@harness/protocol';
import { normalizeRunBudget } from '@harness/runtime';
import { runRealAgentTurn } from '../agent-runner.js';
import type { PeerBridge } from '../plugins/extensions/track6-a2a.js';
import type { Task } from '../store-a2a.js';
import type { ChatSession } from '../store.js';
import type { ServerRouteContext } from './context.js';

export function hasBearer(c: Context, ctx: ServerRouteContext) {
  const match = /^Bearer\s+(\S+)$/i.exec(c.req.header('authorization') ?? '');
  return !!ctx.config.authToken && !!match && ctx.isValidAuthToken(match[1]);
}

class RpcError extends Error {
  constructor(readonly code: number, message: string) { super(message); }
}

function finalize(ctx: ServerRouteContext, task: Task, run?: RunRecord) {
  const state = run && terminal(taskState(run.status)) ? taskState(run.status) : 'failed';
  const output = state === 'completed' && run?.finalMessageId
    ? ctx.store.listMessages(task.sessionId!).find(m => m.id === run.finalMessageId && m.role === 'assistant') : undefined;
  return ctx.store.a2a.saveTask({ ...task, runId: run?.id ?? task.runId,
    state: state === 'completed' && !output ? 'failed' : state, outputSummary: output?.content,
    error: state === 'failed' ? [run?.status ?? 'interrupted', run?.budgetExhaustionReason].filter(Boolean).join(': ')
      : state === 'completed' && !output ? 'Missing final message' : undefined });
}

export function inbound(ctx: ServerRouteContext, id: string) {
  const task = typeof id === 'string' && ctx.store.a2a.task(id);
  if (!task || task.direction !== 'inbound' || !task.sessionId) throw new RpcError(-32001, 'Task not found');
  if (terminal(task.state) || ctx.runManager.isRunning(task.sessionId)) return task;
  // After a restart the runtime has already reconciled orphaned runs.
  return finalize(ctx, task, task.runId ? ctx.store.runtime.getRun(task.runId) : undefined);
}

export function submit(ctx: ServerRouteContext, content: string, messageId = newId('msg')) {
  const prompt = promptText(content);
  const db = ctx.store.a2a;
  const previous = db.byMessage(messageId);
  if (previous) {
    if (previous.prompt !== prompt) throw new RpcError(-32602, 'Conflicting messageId');
    return inbound(ctx, previous.id);
  }
  if (ctx.runManager.getActiveSessionIds().length >= 16) throw new RpcError(-32000, 'Busy');
  const now = new Date().toISOString();
  const id = newId('sess');
  const provider = ctx.store.listProviders()[0];
  const session: ChatSession = {
    id, title: 'A2A ' + prompt.slice(0, 48), model: provider?.model ?? null,
    providerId: provider?.id ?? null, workspaceDir: path.join(ctx.getDefaultWorkspacesRoot(), id),
    executionNodeId: ctx.config.runtimeId, permissionProfile: 'workspace_auto', status: 'idle',
    planSteps: [], createdAt: now, updatedAt: now,
  };
  mkdirSync(session.workspaceDir, { recursive: true });
  ctx.store.saveSession(session);
  const first = db.saveTask({ id: newId('task'), messageId, sessionId: id, direction: 'inbound',
    prompt, state: 'submitted', createdAt: now, updatedAt: now });
  let task = first;
  ctx.runManager.startRun(id, async ({ signal, emit }) => {
    try {
      const result = await runRealAgentTurn({
        session, userContent: prompt, interactive: false, budget: normalizeRunBudget(),
        modelClient: ctx.resolveModelClient(session.providerId, session.model),
        kernel: ctx.kernel, store: ctx.store, bootstrap: ctx.bootstrap, toolManager: ctx.toolManager,
        scheduler: ctx.scheduler, branchManager: ctx.branchManager, globalDataDir: ctx.config.dataDir,
        approvalBroker: ctx.approvalBroker, interactionBroker: ctx.interactionBroker,
        interactionEnabled: ctx.pluginCenter.isEnabled('core:interaction'),
        bootstrapEnabled: ctx.pluginCenter.isEnabled('core:bootstrap'),
        subagentEnabled: ctx.pluginCenter.isEnabled('core:subagent'),
        uiArtifactsEnabled: ctx.pluginCenter.isEnabled('core:ui-artifacts'),
        steeringQueue: ctx.runManager.steeringQueue, hooks: ctx.runtimeHooks, signal,
        emit(event) {
          emit(event);
          if (event.type === 'run_status') {
            const state = taskState(event.status);
            // The policy gate enters waiting_approval even for automatic decisions.
            if (!terminal(state) && event.status !== 'waiting_approval')
              task = db.saveTask({ ...task, runId: event.runId, state, outputSummary: undefined });
          } else if (event.type === 'approval_required' || event.type === 'question_required') {
            task = db.saveTask({ ...task, state: 'input-required', outputSummary:
              event.type === 'question_required' ? event.question.question : 'Approval required in O-Agent' });
          } else if (event.type === 'question_resolved' || event.type === 'approval_resolved') {
            task = db.saveTask({ ...task, state: 'working', outputSummary: undefined });
          }
        },
      });
      task = finalize(ctx, task, result.run && ctx.store.runtime.getRun(result.run.id));
    } catch (error) {
      const run = task.runId ? ctx.store.runtime.getRun(task.runId) : undefined;
      if (run && terminal(taskState(run.status))) finalize(ctx, task, run);
      else db.saveTask({ ...task, state: signal.aborted ? 'canceled' : 'failed',
        error: signal.aborted ? undefined : 'Agent execution failed', outputSummary: undefined });
      throw error;
    }
  });
  return first;
}

export async function cancel(ctx: ServerRouteContext, id: string) {
  const task = inbound(ctx, id);
  if (terminal(task.state) || !ctx.runManager.stopRun(task.sessionId!))
    throw new RpcError(-32002, 'Task not cancelable');
  const sub = ctx.runManager.subscribe(task.sessionId!, () => undefined);
  sub.unsubscribe();
  await sub.promise;
  return inbound(ctx, id);
}

async function waitTask(ctx: ServerRouteContext, initial: Task, signal: AbortSignal,
  progress?: (task: Task) => Promise<void>) {
  if (boundary(initial.state)) return initial;
  const queue: Task[] = [];
  let wake: (() => void) | undefined;
  const enqueue = (task: Task) => {
    queue.push(task);
    wake?.();
  };
  const abort = () => wake?.();
  signal.addEventListener('abort', abort);
  const unsubscribe = ctx.store.a2a.subscribe(initial.id, enqueue);
  try {
    let last = initial;
    enqueue(inbound(ctx, initial.id));
    while (!boundary(last.state) && !signal.aborted) {
      if (!queue.length) await new Promise<void>(resolve => { wake = resolve; });
      const task = queue.shift();
      if (!task) continue;
      if (task.state !== last.state) await progress?.(task);
      last = task;
    }
    return last;
  } finally {
    unsubscribe();
    signal.removeEventListener('abort', abort);
  }
}

export function registerA2ARoutes(root: Hono, ctx: ServerRouteContext): void {
  const app = new Hono();
  app.onError((err, c) => c.json({ error: err instanceof RpcError ? err.message : 'A2A request failed' }, 400));
  const db = ctx.store.a2a;
  const bridge = () => {
    const service = ctx.kernel.getService<PeerBridge>('a2a.client');
    if (!service) throw new Error('A2A client disabled');
    return service;
  };
  app.get('/.well-known/agent-card.json', c => {
    if (!ctx.config.authToken) return c.json({ error: 'A2A requires server authentication' }, 503);
    return c.json(agentCard(process.env.O_AGENT_PUBLIC_URL || c.req.url));
  });
  app.use('/api/v2/a2a/*', async (c, next) => {
    if (!hasBearer(c, ctx)) return c.json({ error: 'Bearer required' }, 401);
    await next();
  });
  app.post('/api/v2/a2a/rpc', async c => {
    const req = await c.req.json().catch(() => undefined);
    const id = req?.id ?? null;
    const success = (result: unknown) => ({ jsonrpc: '2.0', id, result });
    try {
      if (req === undefined) throw new RpcError(-32700, 'Parse error');
      if (req?.jsonrpc !== '2.0' || !['string', 'number'].includes(typeof id) || typeof req.method !== 'string')
        throw new RpcError(-32600, 'Invalid request');
      const params = req.params ?? {};
      const method = req.method;
      if (method === 'tasks/get') return c.json(success(wireTask(inbound(ctx, params.id))));
      if (method === 'tasks/cancel') return c.json(success(wireTask(await cancel(ctx, params.id))));
      let task: Task;
      if (method === 'tasks/resubscribe') task = inbound(ctx, params.id);
      else if (method === 'message/send' || method === 'message/stream') {
        const msg = params.message;
        if (msg?.role !== 'user' || typeof msg.messageId !== 'string' || !msg.messageId || msg.messageId.length > 256 ||
            !Array.isArray(msg.parts) || !msg.parts.every((p: { kind: string; text: string }) => p?.kind === 'text' && typeof p.text === 'string'))
          throw new RpcError(-32602, 'Expected user message with text parts');
        const prompt = promptText(msg.parts.map((p: { text: string }) => p.text).join('\n'));
        if (msg.taskId) {
          task = inbound(ctx, msg.taskId);
          const sessionId = task.sessionId!;
          const q = ctx.interactionBroker.listBySession(sessionId)[0];
          if (!q || (msg.contextId && msg.contextId !== sessionId) ||
              (!q.allowCustom && !q.options.includes(prompt)) || !ctx.interactionBroker.answer(q.id, prompt, sessionId))
            throw new RpcError(-32602, 'Task is not awaiting this answer');
          task = db.saveTask({ ...task, state: 'working', outputSummary: undefined });
        } else task = submit(ctx, prompt, msg.messageId);
        if (method === 'message/send') {
          if (params.configuration?.blocking) task = await waitTask(ctx, task, c.req.raw.signal);
          return c.json(success(wireTask(task)));
        }
      } else throw new RpcError(-32601, 'Method not found');

      return streamSSE(c, async stream => {
        const abort = new AbortController();
        stream.onAbort(() => abort.abort());
        const send = (value: unknown) => stream.writeSSE({ data: JSON.stringify(success(value)) });
        const status = async (current: Task) => {
          const { id: taskId, contextId, status, artifacts } = wireTask(current);
          for (const artifact of artifacts)
            await send({ kind: 'artifact-update', taskId, contextId, artifact, append: false, lastChunk: true });
          await send({ kind: 'status-update', taskId, contextId, status, final: boundary(current.state) });
        };
        const initial = send(wireTask(task));
        let writes = initial;
        const done = waitTask(ctx, task, abort.signal, next => writes = writes.then(() => status(next)));
        const heartbeat = setInterval(() => {
          if (!stream.aborted) void stream.write(': keep-alive\n\n');
        }, 15000);
        try {
          await initial;
          if (boundary(task.state)) await status(task);
          await done;
        } finally {
          clearInterval(heartbeat);
          abort.abort();
        }
      });
    } catch (e) {
      const error = e instanceof RpcError ? e : new RpcError(-32602, 'Invalid parameters');
      return c.json({ jsonrpc: '2.0', id, error: { code: error.code, message: error.message } });
    }
  });

  app.get('/api/v2/a2a/peers', c => c.json({ peers: bridge().listPeers() }));
  app.post('/api/v2/a2a/peers', async c => {
    const { agentCardUrl, authToken, enabled } = await c.req.json();
    return c.json({ peer: await bridge().add(agentCardUrl, authToken, enabled) });
  });
  app.post('/api/v2/a2a/peers/:id/toggle', async c => {
    const { enabled } = await c.req.json();
    if (typeof enabled !== 'boolean') return c.json({ error: 'Invalid enabled' }, 400);
    return c.json({ peer: await bridge().change(c.req.param('id'), enabled) });
  });
  app.delete('/api/v2/a2a/peers/:id', async c => {
    await bridge().change(c.req.param('id'));
    return c.body(null, 204);
  });
  app.get('/api/v2/a2a/tasks', c => c.json({ tasks: db.listTasks().map(t =>
    t.direction === 'inbound' ? inbound(ctx, t.id) : t) }));
  app.post('/api/v2/a2a/tasks', async c => {
    const { peerId, prompt, stream } = await c.req.json();
    const client = bridge();
    promptText(prompt);
    if (!client.listPeers().some(p => p.id === peerId && p.enabled && p.status === 'connected'))
      return c.json({ error: 'Peer unavailable' }, 400);
    if (!stream) return c.json({ task: await client.delegateTask(peerId, prompt) });
    return streamSSE(c, async s => {
      let queue = Promise.resolve();
      await client.delegateTask(peerId, prompt, undefined, task => {
        if (!s.aborted) queue = queue.then(() => s.writeSSE({ data: JSON.stringify(task) }));
      });
      await queue;
    });
  });
  for (const action of ['get', 'cancel'] as const) {
    app.on(action === 'get' ? 'GET' : 'POST', '/api/v2/a2a/tasks/:id' + (action === 'get' ? '' : '/cancel'), async c => {
      const task = db.task(c.req.param('id')!);
      if (!task) return c.json({ error: 'Unknown task' }, 404);
      return c.json({ task: task.direction === 'outbound' ? await bridge().control(task, action === 'get' ? 'tasks/get' : 'tasks/cancel')
        : action === 'get' ? inbound(ctx, task.id) : await cancel(ctx, task.id) });
    });
  }
  root.route('/', app);
}
