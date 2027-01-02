import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { DEFAULT_PERMISSION_PROFILE, newId, type RunBudget, type RunStatus } from '@harness/protocol';
import { HarnessServerApp } from '../app.js';
import { evaluateToolApproval, type PendingApproval } from '../approval.js';
import { runRealAgentTurn, type StreamEvent } from '../agent-runner.js';
import type { ChatSession } from '../store.js';
import { errorMessage, positive, readStdin, writeJson, type Args } from './args.js';

export function exitCodeForRunStatus(status?: RunStatus): number {
  if (status === 'completed') return 0;
  if (status === 'budget_exhausted') return 2;
  if (status === 'waiting_approval' || status === 'waiting_user') return 3;
  return 1;
}

// Expose the same effort-aware model selection and validation used by the HTTP routes.
export class CliApp extends HarnessServerApp {
  client(session: ChatSession, effort?: string) {
    return this.resolveModelClient(session.providerId, session.model, effort);
  }
}

function parseBudget({ flags }: Args) {
  const budget: Partial<RunBudget> = {};
  for (const [flag, field] of [
    ['max-steps', 'maxSteps'], ['max-tokens', 'maxTotalTokens'],
    ['max-model-requests', 'maxModelRequests'], ['max-wall-ms', 'maxWallClockMs'],
  ] as const) {
    const value = flags[flag];
    if (value !== undefined) budget[field] = positive(value, flag);
  }
  return budget;
}

export async function openSession(app: CliApp, args: Args, title: string) {
  const { flags, positionals, command } = args;
  const resume = command === 'resume' ? positionals[0] : flags.resume;
  if (command === 'resume' && !resume?.trim()) throw Error('Expected resume <sessionId>');
  const id = resume ?? flags.session;
  const prior = id ? app.store.getSession(id) : undefined;
  if (id && !prior) throw Error('Unknown session ' + id);
  if (id && app.store.runtime.getActiveLease(id)) throw Error('Session is busy ' + id);
  const providerId = flags.provider ?? prior?.providerId ?? app.store.listProviders()[0]?.id;
  const provider = providerId ? app.store.getProvider(providerId) : undefined;
  if (providerId && !provider) throw Error('Unknown provider ' + providerId);
  const model = flags.model ?? (prior?.providerId === providerId ? prior?.model : undefined) ?? provider?.model;
  const workspaceDir = path.resolve(flags.workspace ?? prior?.workspaceDir ?? process.cwd());
  if (prior && path.relative(prior.workspaceDir, workspaceDir)) {
    throw Error('Cannot change the workspace of a persisted session');
  }
  const now = new Date().toISOString();
  const session: ChatSession = {
    id: newId('sess'), title: '[CLI] ' + title.slice(0, 28), executionNodeId: app.config.runtimeId,
    workspaceDir, permissionProfile: DEFAULT_PERMISSION_PROFILE, status: 'idle', planSteps: [],
    createdAt: now, updatedAt: now, ...prior, providerId: providerId ?? null, model: model ?? null,
  };
  const modelClient = app.client(session, flags.effort);
  const budget = parseBudget(args);
  await mkdir(workspaceDir, { recursive: true });
  if (!prior || prior.providerId !== session.providerId || prior.model !== session.model) {
    app.store.withSessionWrite(() => {
      app.store.createSession(session);
      const saved = app.store.getSession(session.id);
      if (!saved || saved.workspaceDir !== session.workspaceDir || saved.providerId !== session.providerId ||
          saved.model !== session.model) throw Error('Session readback failed');
    });
  }
  return { app, args, session, budget, modelClient, resume };
}

export type Conversation = Awaited<ReturnType<typeof openSession>>;

export async function turn(
  { app, args, session, budget, modelClient, resume }: Conversation,
  prompt: string,
  ask?: (approval: PendingApproval) => Promise<boolean>,
) {
  const started = performance.now();
  const abort = new AbortController();
  const interrupt = () => abort.abort();
  process.once('SIGINT', interrupt);
  process.once('SIGTERM', interrupt);
  let approvalError: unknown;
  let completed: Extract<StreamEvent, { type: 'run_status' }> | undefined;
  let sentDone = false;
  function emit(event: StreamEvent) {
    if (event.type === 'approval_required') {
      const { id, toolName, args: input } = event.approval;
      const resolve = (allow: boolean) => app.approvalBroker.resolve(id, allow ? 'allow' : 'deny', session.id);
      if (ask) {
        void ask(event.approval).then(resolve, error => {
          approvalError = error;
          resolve(false);
          abort.abort();
        });
      } else {
        resolve(Boolean(args.flags['allow-all']) && evaluateToolApproval('full_auto', toolName, input).decision === 'allow');
      }
    }
    if (args.jsonl) {
      // The runtime can reach completed before the final message transaction commits.
      // Hold that transition until the runner verifies its message and run link.
      if (event.type === 'run_status' && event.status === 'completed') completed = event;
      else if (event.type === 'done') {
        if (completed && event.runStatus === 'completed') writeJson(completed, true);
        writeJson({ ...event, sessionId: session.id, status: event.runStatus }, true);
        sentDone = true;
      } else if (event.type !== 'error') writeJson(event, true); // main formats thrown errors once
    } else if (!args.json) {
      if (event.type === 'text_delta') process.stdout.write(event.delta);
      if (ask && event.type === 'tool_start') console.log('\n[call] ' + event.tool.name);
      if (event.type === 'tool_result') {
        const tool = event.tool;
        const detail = (tool.summary ?? tool.error ?? tool.status).replace(/\s+/g, ' ').slice(0, 160);
        (ask ? process.stdout : process.stderr).write('\n[tool] ' + tool.name + ': ' + detail + '\n');
      }
    }
  }

  try {
    const msg = await runRealAgentTurn({
      session, userContent: prompt, taskMode: resume ? 'continue' : undefined, modelClient,
      kernel: app.kernel, bootstrap: app.bootstrap, toolManager: app.toolManager,
      branchManager: app.branchManager, scheduler: app.scheduler, approvalBroker: app.approvalBroker,
      interactionBroker: app.interactionBroker, interactionEnabled: false, interactive: Boolean(ask),
      subagentEnabled: app.pluginCenter.isEnabled('core:subagent'),
      bootstrapEnabled: app.pluginCenter.isEnabled('core:bootstrap'),
      uiArtifactsEnabled: app.pluginCenter.isEnabled('core:ui-artifacts'),
      globalDataDir: app.config.dataDir, hooks: app.runtimeHooks, steeringQueue: app.runManager.steeringQueue,
      budget, store: app.store, signal: abort.signal, emit,
    });
    if (approvalError) throw approvalError;
    const durationMs = Math.round(performance.now() - started);
    const status = msg.run?.status ?? 'failed';
    if (args.json) {
      writeJson({
        ok: status === 'completed', status, stopReason: msg.run?.stopReason,
        budgetExhaustionReason: msg.run?.budgetExhaustionReason, runId: msg.run?.id,
        sessionId: session.id, durationMs, usage: msg.usage, toolCalls: msg.toolCalls.length,
        verification: msg.verification, content: msg.content,
      });
    } else if (!args.jsonl) {
      if (ask) console.log(status === 'completed' ? '' : '\n[' + status + '] ' + (msg.run?.stopReason ?? ''));
      else console.log('\n\n--- Finished [' + status + '] in ' + durationMs + 'ms (' + msg.toolCalls.length + ' tool calls) ---');
    }
    return exitCodeForRunStatus(status);
  } catch (error) {
    if (approvalError) throw approvalError;
    if (!abort.signal.aborted) throw error;
    if (args.json || (args.jsonl && !sentDone)) {
      writeJson({ type: 'error', ok: false, status: 'cancelled', sessionId: session.id, error: errorMessage(error) }, args.jsonl);
    } else console.error('[cancelled]', errorMessage(error));
    return exitCodeForRunStatus('cancelled');
  } finally {
    process.off('SIGINT', interrupt);
    process.off('SIGTERM', interrupt);
  }
}

export async function run(app: CliApp, args: Args) {
  const context = await readStdin();
  const task = args.flags.prompt?.trim() ||
    (!context.trim() && (args.command === 'resume' || args.flags.resume) ? '继续' : undefined);
  const prompt = task && context.trim() ? task + '\n\n--- stdin ---\n' + context : task || context;
  if (!prompt.trim()) throw Error('Provide --prompt "<task>" or pipe a task on stdin');
  return turn(await openSession(app, args, prompt), prompt);
}
