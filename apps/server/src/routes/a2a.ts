import path from 'node:path';
import { mkdirSync } from 'node:fs';
import { type Context, Hono } from 'hono';
import { streamSSE } from 'hono/streaming';
import { agentCard, boundary, containsCredential, promptText, taskEvents, taskState, terminal, wireTask, type TaskEvent } from '@harness/a2a';
import { computeDigest, newId, type RunRecord } from '@harness/protocol';
import { normalizeRunBudget } from '@harness/runtime';
import { runRealAgentTurn } from '../agent-runner.js';
import { delegatedPromptClient } from '../agent-runner-prompt.js';
import type { PeerBridge } from '../plugins/extensions/track6-a2a.js';
import type { Task } from '../store-a2a.js';
import type { ChatSession } from '../store.js';
import type { ServerRouteContext } from './context.js';

export function hasBearer(c: Context, ctx: ServerRouteContext) {
  const match = /^Bearer\s+(\S+)$/i.exec(c.req.header('authorization') ?? '');
  return !!ctx.config.authToken && !!match && ctx.isValidAuthToken(match[1]);
}

class RpcError extends Error {
  constructor(readonly code: number, message: string, readonly data?: object) { super(message); }
}

type InboundTask = Task & { replies?: Record<string, string> };

function checkedText(ctx: ServerRouteContext, content: string) {
  let text: string;
  try { text = promptText(content); }
  catch { throw new RpcError(-32602, 'Invalid prompt'); }
  if (ctx.config.authToken && containsCredential(text, ctx.config.authToken)) throw new RpcError(-32602, 'Invalid input');
  return text;
}

function finalize(ctx: ServerRouteContext, task: Task, run?: RunRecord) {
  const state = run && terminal(taskState(run.status)) ? taskState(run.status) : 'failed';
  const output = state === 'completed' && run?.finalMessageId
    ? ctx.store.listMessages(task.sessionId!).find(m => m.id === run.finalMessageId && m.role === 'assistant') : undefined;
  const verified = output?.content && !(ctx.config.authToken && containsCredential(output.content, ctx.config.authToken));
  return ctx.store.a2a.saveTask({ ...task, runId: run?.id ?? task.runId,
    state: state === 'completed' && !verified ? 'failed' : state, outputSummary: verified ? output?.content : undefined,
    error: state === 'failed' ? [run?.status ?? 'interrupted', run?.budgetExhaustionReason].filter(Boolean).join(': ')
      : state === 'completed' && !verified ? 'Missing final message' : undefined });
}

export function inbound(ctx: ServerRouteContext, id: string) {
  const task = typeof id === 'string' && ctx.store.a2a.task(id);
  if (!task || task.direction !== 'inbound' || !task.sessionId) throw new RpcError(-32001, 'Task not found');
  if (terminal(task.state) || ctx.runManager.isRunning(task.sessionId)) return task;
  // After a restart the runtime has already reconciled orphaned runs.
  return finalize(ctx, task, task.runId ? ctx.store.runtime.getRun(task.runId) : undefined);
}

function reserve(ctx: ServerRouteContext, prompt: string, messageId: string, taskId?: string) {
  const db = ctx.store.a2a;
  const byId = taskId ? db.task(taskId) : undefined;
  const byKey = db.byMessage(messageId);
  if (byId && byKey && byId.id !== byKey.id) throw new RpcError(-32602, 'Conflicting identifiers');
  const previous = byId || byKey;
  if (previous) {
    if (previous.direction !== 'inbound' || previous.prompt !== prompt)
      throw new RpcError(-32602, 'Conflicting submission');
    return { first: previous };
  }
  const configured = process.env.HARNESS_A2A_MAX_CONCURRENT_SESSIONS;
  if (configured !== undefined) {
    const capacity = Number(configured);
    if (!Number.isSafeInteger(capacity) || capacity < 1) throw new RpcError(-32000, 'Invalid A2A concurrency setting');
    if (ctx.runManager.getActiveSessionIds().length >= capacity) throw new RpcError(-32000, 'Busy');
  }
  const now = new Date().toISOString();
  const id = newId('sess');
  const provider = ctx.store.listProviders()[0];
  const session: ChatSession = {
    id, title: 'A2A ' + prompt.slice(0, 48), model: provider?.model ?? null,
    providerId: provider?.id ?? null, workspaceDir: path.join(ctx.getDefaultWorkspacesRoot(), id),
    executionNodeId: ctx.config.runtimeId, permissionProfile: 'workspace_auto', status: 'idle',
    planSteps: [], createdAt: now, updatedAt: now,
  };
  ctx.store.saveSession(session);
  const first = db.saveTask({ id: taskId ?? newId('task'), messageId, sessionId: id, direction: 'inbound',
    prompt, state: 'submitted', createdAt: now, updatedAt: now });
  mkdirSync(session.workspaceDir, { recursive: true });
  return { first, session };
}

export function submit(ctx: ServerRouteContext, content: string, messageId = newId('msg'), taskId?: string) {
  const prompt = checkedText(ctx, content);
  const db = ctx.store.a2a;
  // Serialize both unique-key lookups with task/session creation. Never hold the lock during a run.
  db.db.exec('BEGIN IMMEDIATE');
  let reservation;
  try {
    reservation = reserve(ctx, prompt, messageId, taskId);
    db.db.exec('COMMIT');
  } catch (error) {
    db.db.exec('ROLLBACK');
    throw error;
  }
  const { first, session } = reservation;
  if (!session) return inbound(ctx, first.id);
  let task = first;
  ctx.runManager.startRun(session.id, async ({ signal, emit, runId }) => {
    try {
      const result = await runRealAgentTurn({
        runId,
        session, userContent: prompt, interactive: false, budget: normalizeRunBudget(),
        modelClient: delegatedPromptClient(ctx.resolveModelClient(session.providerId, session.model), prompt),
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
            // Only the live broker knows when an answer can actually be accepted.
            if (!boundary(state))
              task = db.saveTask({ ...task, runId: event.runId, state, outputSummary: undefined });
          } else if (event.type === 'approval_required' || event.type === 'question_required') {
            const question = event.type === 'question_required' ? event.question.question
              : 'Approve ' + event.approval.toolName + '? Reply allow or deny.';
            task = db.saveTask({ ...task, state: 'input-required', outputSummary:
              ctx.config.authToken && containsCredential(question, ctx.config.authToken) ? 'Input required' : question });
          } else if (event.type === 'question_resolved' || event.type === 'approval_resolved') {
            task = db.saveTask({ ...db.task(task.id)!, state: 'working', outputSummary: undefined });
          }
        },
      });
      task = finalize(ctx, task, result.run && ctx.store.runtime.getRun(result.run.id));
    } catch {
      const run = task.runId ? ctx.store.runtime.getRun(task.runId) : undefined;
      if (run && terminal(taskState(run.status))) finalize(ctx, task, run);
      else db.saveTask({ ...task, state: 'failed',
        error: signal.aborted ? 'Cancellation unconfirmed' : 'Agent execution failed', outputSummary: undefined });
      // RunManager logs executor errors. Never forward private model or tool diagnostics.
      throw new Error(signal.aborted ? 'A2A execution interrupted' : 'A2A execution failed');
    }
  });
  return first;
}

export async function cancel(ctx: ServerRouteContext, id: string) {
  const task = inbound(ctx, id);
  if (terminal(task.state) || !ctx.runManager.stopRun(task.sessionId!))
    throw new RpcError(-32002, 'Task not cancelable', { reason: 'task_not_cancelable', taskId: id, state: task.state });
  const sub = ctx.runManager.subscribe(task.sessionId!, () => undefined);
  sub.unsubscribe();
  await sub.promise;
  const saved = inbound(ctx, id);
  if (saved.state !== 'canceled' || !saved.runId || ctx.store.runtime.getRun(saved.runId)?.status !== 'cancelled')
    throw new RpcError(-32002, 'Cancellation unconfirmed', {
      reason: terminal(saved.state) && saved.state !== 'canceled' ? 'task_not_cancelable' : 'cancellation_unconfirmed',
      taskId: id, state: saved.state,
    });
  return saved;
}

function resume(ctx: ServerRouteContext, taskId: string, contextId: unknown, messageId: string, answer: string) {
  const task: InboundTask = inbound(ctx, taskId);
  const session = task.sessionId!;
  if (contextId !== undefined && contextId !== session) throw new RpcError(-32602, 'Invalid task context');
  const key = computeDigest(messageId);
  const digest = computeDigest(answer);
  if (task.replies?.[key] === digest) return task;
  if (task.replies?.[key] || ctx.store.a2a.byMessage(messageId)) throw new RpcError(-32602, 'Conflicting messageId');
  if (task.state !== 'input-required') throw new RpcError(-32602, 'Task is not awaiting input');
  const [question] = ctx.interactionBroker.listBySession(session);
  const [approval] = ctx.approvalBroker.listBySession(session);
  const accepted = question
    ? (question.allowCustom || question.options.includes(answer)) && ctx.interactionBroker.answer(question.id, answer, session)
    : approval && (answer === 'allow' || answer === 'deny') && ctx.approvalBroker.resolve(approval.id, answer, session);
  if (!accepted) throw new RpcError(-32602, 'Task is not awaiting this answer');
  const next: InboundTask = { ...task, state: 'working', outputSummary: undefined,
    replies: { ...task.replies, [key]: digest } };
  return ctx.store.a2a.saveTask(next);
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
    const id = typeof req?.id === 'string' || Number.isFinite(req?.id) ? req.id : null;
    if (ctx.config.authToken && containsCredential(req ?? null, ctx.config.authToken))
      return c.json({ jsonrpc: '2.0', id: null, error: { code: -32602, message: 'Invalid input' } });
    const success = (result: unknown) => ({ jsonrpc: '2.0', id, result });
    try {
      if (req === undefined) throw new RpcError(-32700, 'Parse error');
      if (req?.jsonrpc !== '2.0' || !['string', 'number'].includes(typeof id) || typeof req.method !== 'string')
        throw new RpcError(-32600, 'Invalid request');
      const params = req.params;
      const method = req.method;
      const validId = (value: unknown): value is string => typeof value === 'string' && !!value.trim();
      if (['tasks/get', 'tasks/cancel', 'tasks/resubscribe'].includes(method) && !validId(params?.id))
        throw new RpcError(-32602, 'Expected task ID');
      if (method === 'tasks/get') return c.json(success(wireTask(inbound(ctx, params.id))));
      if (method === 'tasks/cancel') return c.json(success(wireTask(await cancel(ctx, params.id))));
      let task: Task;
      if (method === 'tasks/resubscribe') task = inbound(ctx, params.id);
      else if (method === 'message/send' || method === 'message/stream' ||
          method === 'tasks/send' || method === 'tasks/sendSubscribe') {
        const legacy = method.startsWith('tasks/');
        if (!params || (params.id !== undefined && !validId(params.id)) ||
            (params.idempotencyKey !== undefined && !validId(params.idempotencyKey)) ||
            (params.configuration !== undefined && (!params.configuration || typeof params.configuration !== 'object' ||
              Array.isArray(params.configuration) || (params.configuration.blocking !== undefined &&
                typeof params.configuration.blocking !== 'boolean'))))
          throw new RpcError(-32602, 'Invalid parameters');
        const msg = params.message;
        if (msg?.role !== 'user' || ((!legacy || msg.messageId !== undefined) && !validId(msg.messageId)) ||
            (msg.taskId !== undefined && (legacy || !validId(msg.taskId))) ||
            !Array.isArray(msg.parts) || !msg.parts.every((p: { kind?: string; type?: string; text?: string }) =>
              (p?.kind ?? (legacy ? p?.type : undefined)) === 'text' && typeof p.text === 'string'))
          throw new RpcError(-32602, 'Expected user message with text parts');
        const prompt = checkedText(ctx, msg.parts.map((p: { text: string }) => p.text).join('\n'));
        const key = params.idempotencyKey === undefined ? msg.messageId
          : 'a2a-key:' + computeDigest(params.idempotencyKey);
        task = msg.taskId === undefined ? submit(ctx, prompt, key, legacy ? params.id : undefined)
          : resume(ctx, msg.taskId, msg.contextId, msg.messageId, prompt);
        if (method === 'message/send' || method === 'tasks/send') {
          if (params.configuration?.blocking) task = await waitTask(ctx, task, c.req.raw.signal);
          return c.json(success(wireTask(task)));
        }
      } else throw new RpcError(-32601, 'Method not found');

      return streamSSE(c, async stream => {
        const abort = new AbortController();
        stream.onAbort(() => abort.abort());
        const send = (value: unknown) => stream.writeSSE({ data: JSON.stringify(success(value)) });
        const status = async (current: Task) => {
          for (const event of taskEvents(current)) await send(event);
        };
        const initial = send(wireTask(task)).then(() => status(task));
        let writes = initial;
        const done = waitTask(ctx, task, abort.signal, next => writes = writes.then(() => status(next)));
        const heartbeat = setInterval(() => {
          if (!stream.aborted) void stream.write(': keep-alive\n\n');
        }, 15000);
        try {
          await Promise.all([initial, done]);
        } catch {
          if (!stream.aborted) await stream.writeSSE({ data: JSON.stringify({ jsonrpc: '2.0', id,
            error: { code: -32603, message: 'Task stream failed' } }) });
        } finally {
          clearInterval(heartbeat);
          abort.abort();
        }
      });
    } catch (e) {
      const error = e instanceof RpcError ? e : new RpcError(-32603, 'Internal error');
      return c.json({ jsonrpc: '2.0', id, error: { code: error.code, message: error.message, data: error.data } });
    }
  });

  app.get('/api/v2/a2a/peers', c => c.json({ peers: bridge().listPeers() }));
  app.post('/api/v2/a2a/peers', async c => {
    const { agentCardUrl, authToken, enabled } = await c.req.json();
    return c.json({ peer: await bridge().add(agentCardUrl, authToken, enabled) });
  });
  app.get('/api/v2/a2a/peers/:id/health', async c => {
    const health = await bridge().health(c.req.param('id'));
    return c.json({ health });
  });
  app.put('/api/v2/a2a/peers/:id/token', async c => {
    const { authToken, token } = await c.req.json();
    return c.json({ peer: await bridge().rotateToken(c.req.param('id'), authToken ?? token) });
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
  function delegate(c: Context, stream: boolean, run: (progress?: (task: Task, event?: TaskEvent) => void) => Promise<Task>) {
    if (!stream) return run().then(task => c.json({ task }));
    return streamSSE(c, async s => {
      let queue = Promise.resolve();
      try {
        await run((task, event) => {
          // Legacy consumers read the task summary, newer ones also receive the wire event.
          const frame = event ?? { kind: 'status-update', taskId: task.remoteId, contextId: 'remoteContextId' in task ? task.remoteContextId : task.remoteId,
            status: { state: task.state },
            final: boundary(task.state) };
          if (!s.aborted) queue = queue.then(() => s.writeSSE({ data: JSON.stringify({ ...task, ...frame }) }));
        });
        await queue;
      } catch {
        if (!s.aborted) await s.writeSSE({ event: 'error', data: JSON.stringify({ error: 'Delegation failed' }) });
      }
    });
  }
  app.post('/api/v2/a2a/tasks', async c => {
    const { peerId, prompt, stream } = await c.req.json();
    const client = bridge();
    const text = checkedText(ctx, prompt);
    if (!client.listPeers().some(p => p.id === peerId && p.enabled && p.status === 'connected'))
      return c.json({ error: 'Peer unavailable' }, 400);
    return delegate(c, stream, progress => client.delegateTask(peerId, text, undefined, progress));
  });
  app.post('/api/v2/a2a/tasks/:id/continue', async c => {
    const id = c.req.param('id');
    const task = db.task(id);
    if (!task) return c.json({ error: 'Unknown task' }, 404);
    if (task.direction !== 'outbound' || task.state !== 'input-required')
      return c.json({ error: 'Task is not awaiting input' }, 409);
    const { answer, input, stream } = await c.req.json();
    const text = checkedText(ctx, answer ?? input);
    return delegate(c, stream, progress => bridge().continueTask(id, text, progress));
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
