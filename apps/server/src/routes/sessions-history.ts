import type { Hono } from 'hono';
import { newId, type RecoveryPolicyId } from '@harness/protocol';
import { restoreWorkspaceSnapshot } from '@harness/dag';
import {
  computeStepInvalidationClosure,
  prepareSurgicalStepRewrite,
} from '../step-graph.js';
import { runRealAgentTurn } from '../agent-runner.js';
import { inspectRecovery } from '../recovery-evidence.js';
import { reconstructContextForRecovery } from '../plugins/workspace-attribution.js';
import type { ServerRouteContext } from './context.js';
import { streamSession } from './sessions-stream.js';
import { registerSessionSnapshots } from './sessions-snapshots.js';

// Rows are ordered newest first. SQLite LIMIT -1 disables the legacy store defaults.
function pageBefore<T extends { id: string }>(rows: T[], query: Record<string, string>) {
  const { beforeId, limit } = query;
  const start = beforeId === undefined ? 0 : rows.findIndex(r => r.id === beforeId) + 1;
  const size = limit === undefined ? rows.length : Number(limit);
  if ((beforeId !== undefined && !start) ||
      (limit !== undefined && (!Number.isSafeInteger(size) || size < 1))) return;
  const items = rows.slice(start, start + size);
  return { items, nextBeforeId: start + items.length < rows.length ? items.at(-1)?.id : undefined };
}
export function registerSessionSteps(app: Hono, ctx: ServerRouteContext): void {
  // Surgical step rollback to committed step checkpoint (preserving independent steps!)
  app.post('/api/v2/sessions/:id/steps/:stepId/rollback', async (c) => {
    const session = ctx.store.getSession(c.req.param('id'));
    if (!session) return c.json({ error: '会话不存在' }, 404);
    const stepId = c.req.param('stepId');
    if (session.executionNodeId !== ctx.config.runtimeId) return c.json({ error: '请在原设备回滚' }, 409);
    const target = session.planSteps.find((s) => s.id === stepId);
    if (!target) return c.json({ error: '步骤不存在' }, 404);
    if (!target.checkpointId) {
      return c.json({ error: '该步骤尚未生成检查点，无法直接恢复' }, 400);
    }

    const ckpt = ctx.store.getCheckpoint(target.checkpointId);
    if (!ckpt) return c.json({ error: '对应的检查点快照不存在' }, 404);

    if (session.activeBranchId || ctx.runManager.isRunning(session.id)) {
      return c.json({ error: 'Finish the active run or exploration branch before rollback' }, 409);
    }
    let review;
    try {
      ctx.store.runtime.assertReconciled(session.id);
      review = inspectRecovery(ctx.store, session, { kind: 'step', id: stepId });
    } catch (error) {
      return c.json({ error: String(error) }, 409);
    }
    if (review.blockedInvocationIds.length) {
      return c.json({ error: 'needs_reconciliation', blockedInvocationIds: review.blockedInvocationIds }, 409);
    }
    const { invalidatedIds, preservedDoneIds } = computeStepInvalidationClosure(review.steps, stepId);
    if (ctx.store.workspace.history(session.id).length) {
      try {
        const op = newId('rollback');
        const result = await ctx.runManager.withIdleSession(session.id, () =>
          ctx.store.workspace.rewrite(session.id, op, session.workspaceDir, review.steps, stepId, '', true),
        );
        Object.assign(session, ctx.store.getSession(session.id)!);
        return c.json({
          ok: true,
          verified: true,
          workspaceTreeHash: result.head.workspaceTreeHash,
          invalidatedDownstreamIds: result.invalidatedIds,
          preservedDoneIds: result.preservedDoneIds,
          session,
        });
      } catch (err) {
        return c.json({ error: err instanceof Error ? err.message : String(err) }, 409);
      }
    }
    if (preservedDoneIds.length) {
      return c.json({ error: 'Missing file evidence for retained steps' }, 409);
    }
    let restored;
    try {
      restored = await restoreWorkspaceSnapshot(
        session.workspaceDir,
        ckpt.snapshot,
        ckpt.workspaceTreeHash,
        session.lastWorkspaceManifest,
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (/conflict|postimage|Incomplete/i.test(msg)) {
        return c.json({ error: `工作区存在外部修改冲突，已拒绝回滚以保护用户改动：${msg}` }, 409);
      }
      return c.json({ error: msg }, 400);
    }

    const downstreamSet = new Set(invalidatedIds.filter((id) => id !== stepId));
    session.planSteps = session.planSteps.map((s) =>
      downstreamSet.has(s.id)
        ? { ...s, status: 'pending', summary: undefined, checkpointId: undefined, updatedAt: new Date().toISOString() }
        : s,
    );
    session.updatedAt = new Date().toISOString();
    ctx.store.updateSessionPlanSteps(session.id, session.planSteps);

    return c.json({
      ok: true,
      verified: restored.verified,
      workspaceTreeHash: restored.actualTreeHash,
      invalidatedDownstreamIds: Array.from(downstreamSet),
      preservedDoneIds: [...preservedDoneIds, stepId],
      session,
    });
  });

  // Surgical step rewrite: invalidates only dependent downstream steps, preserves independent done steps & reconstructs context
  app.post('/api/v2/sessions/:id/steps/:stepId/rewrite', async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as {
      instruction?: string;
      restoreCheckpoint?: boolean;
      recoveryPolicy?: RecoveryPolicyId;
    };

    const session = ctx.store.getSession(c.req.param('id'));
    if (!session) return c.json({ error: '会话不存在' }, 404);
    const stepId = c.req.param('stepId');
    if (session.executionNodeId !== ctx.config.runtimeId) return c.json({ error: '请在原设备改写' }, 409);
    if (!session.planSteps.some(step => step.id === stepId)) return c.json({ error: 'Missing plan step' }, 404);
    if (session.activeBranchId || ctx.runManager.isRunning(session.id)) {
      return c.json({ error: 'Finish the active run or exploration branch before rewriting' }, 409);
    }
    let review;
    try {
      ctx.store.runtime.assertReconciled(session.id);
      review = inspectRecovery(ctx.store, session, { kind: 'step', id: stepId });
    } catch (error) {
      return c.json({ error: String(error) }, 409);
    }
    if (review.blockedInvocationIds.length) {
      return c.json({ error: 'needs_reconciliation', blockedInvocationIds: review.blockedInvocationIds }, 409);
    }
    const resolve = () => ctx.resolveModelClient(session.providerId, session.model);
    let modelClient!: ReturnType<typeof resolve>;
    const workspaceHistory = ctx.store.workspace.history(session.id);
    const preservedFilesByStep = new Map<string, string[]>();
    for (const h of workspaceHistory) {
      if (!h.evidence) continue;
      const list = preservedFilesByStep.get(h.stepId) ?? [];
      for (const f of h.evidence.writes) {
        if (!list.includes(f)) list.push(f);
      }
      preservedFilesByStep.set(h.stepId, list);
    }

    let prepared: {
      updatedSteps: typeof session.planSteps;
      invalidatedIds: string[];
      preservedDoneIds: string[];
      upstreamCheckpointId: string | null;
      rewritePrompt: string;
    };
    let release: () => void;
    try {
      release = ctx.runManager.reserveIdle(session.id);
    } catch (error) {
      return c.json({ error: String(error) }, 409);
    }
    try {
      const activeTurns = ctx.store.runtime.listTurnsBySession(session.id, -1);
      const hasWorkspaceHistory = workspaceHistory.length > 0;
      const rewriteOpId = newId('rew');
      if (hasWorkspaceHistory && body.restoreCheckpoint !== false) {
        try {
          const rw = await ctx.store.workspace.rewrite(
            session.id,
            rewriteOpId,
            session.workspaceDir,
            review.steps,
            stepId,
            body.instruction ?? '',
            false,
            () => {
              modelClient = resolve();
            },
          );
          session.lastWorkspaceManifest = rw.head;
          prepared = rw;
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          if (/conflict|uncertain|Missing/i.test(msg)) {
            return c.json({ error: `工作区存在未归因外部修改或冲突，已拒绝覆盖：${msg}` }, 409);
          }
          return c.json({ error: msg }, 400);
        }
      } else {
        try {
          modelClient = resolve();
          prepared = prepareSurgicalStepRewrite({
            steps: review.steps,
            targetStepId: stepId,
            instruction: body.instruction ?? '',
          });
        } catch (err) {
          return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
        }
      }

      // Optionally restore workspace to nearest stable upstream checkpoint when not using WorkspaceStore journal
      if (!hasWorkspaceHistory && body.restoreCheckpoint !== false && prepared.upstreamCheckpointId) {
        const ckpt = ctx.store.getCheckpoint(prepared.upstreamCheckpointId);
        if (ckpt) {
          try {
            await restoreWorkspaceSnapshot(
              session.workspaceDir,
              ckpt.snapshot,
              ckpt.workspaceTreeHash,
              session.lastWorkspaceManifest,
            );
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            if (/conflict|postimage|Incomplete/i.test(msg)) {
              return c.json({ error: `工作区存在外部修改冲突，已拒绝覆盖用户改动：${msg}` }, 409);
            }
            return c.json({ error: msg }, 400);
          }
        }
      }

      // Pluggable Selective Context Reconstruction (prunes invalidated turns, preserves prefix & sibling anchors)
      const recovery = reconstructContextForRecovery({
        policyId: body.recoveryPolicy ?? 'policy:selective-joint',
        turns: activeTurns,
        planSteps: session.planSteps,
        targetStepId: stepId,
        invalidatedStepIds: prepared.invalidatedIds,
        preservedStepIds: prepared.preservedDoneIds,
        preservedFilesByStep,
        instruction: body.instruction ?? '',
      });
      if (!hasWorkspaceHistory || body.restoreCheckpoint === false) {
        if (recovery.report.policyId === 'policy:selective-joint' && recovery.report.prunedTurns > 0) {
          ctx.store.runtime.markStepsSuperseded(session.id, prepared.invalidatedIds, rewriteOpId);
        }

        session.planSteps = prepared.updatedSteps.map((s, i) => ({ ...s, dependsOn: session.planSteps[i].dependsOn }));
        session.updatedAt = new Date().toISOString();
        ctx.store.updateSessionPlanSteps(session.id, session.planSteps);
      } else {
        Object.assign(session, ctx.store.getSession(session.id)!);
      }
      release();

      try {
        ctx.runManager.startRun(session.id, async ({ signal, emit, runId }) => {
          emit({ type: 'plan_update', steps: session.planSteps });
          emit({ type: 'recovery_applied', report: recovery.report });
          await runRealAgentTurn({
            runId,
            interactive: true,
            session,
            userContent: prepared.rewritePrompt,
            priorMessagesOverride: activeTurns.length > 0 ? recovery.messages : undefined,
            modelClient,
            kernel: ctx.kernel,
            bootstrap: ctx.bootstrap,
            toolManager: ctx.toolManager,
            branchManager: ctx.branchManager,
            scheduler: ctx.scheduler,
            remoteToolExecutor: ctx.buildRemoteToolExecutor(session),
            approvalBroker: ctx.approvalBroker,
            interactionBroker: ctx.interactionBroker,
            globalDataDir: ctx.config.dataDir,
            steeringQueue: ctx.runManager.steeringQueue,
            hooks: ctx.runtimeHooks,
            store: ctx.store,
            signal,
            emit,
          });
        });
      } catch (err) {
        return c.json({ error: err instanceof Error ? err.message : String(err) }, 409);
      }

      return streamSession(c, ctx, session.id);
    } finally {
      release();
    }
  });
}

export function registerSessionHistory(app: Hono, ctx: ServerRouteContext): void {
  // Inspect durable runtime runs, tool invocations, artifacts, and verification reports
  app.get('/api/v2/sessions/:id/runs', (c) => {
    const id = c.req.param('id');
    const session = ctx.store.getSession(id);
    if (!session) return c.json({ error: '会话不存在' }, 404);
    const page = pageBefore(ctx.store.runtime.listRunsBySession(id, -1), c.req.query());
    if (!page) return c.json({ error: 'Invalid limit or beforeId' }, 400);
    const runs = page.items;
    const latestRun = runs[0];
    return c.json({
      runs, nextBeforeId: page.nextBeforeId,
      activeLease: ctx.store.runtime.getActiveLease(id) ?? null,
      recovery: ctx.store.getSetting('recovery:last:' + id, null),
      latestInvocations: latestRun ? ctx.store.runtime.listToolInvocationsByRun(latestRun.id) : [],
      latestVerifications: latestRun ? ctx.store.runtime.listVerificationsByRun(latestRun.id) : [],
      artifacts: ctx.store.runtime.listArtifactsBySession(id),
    });
  });

  for (const resource of ['invocations', 'verifications'] as const) {
    app.get('/api/v2/sessions/:id/runs/:runId/' + resource, c => {
      const run = ctx.store.runtime.getRun(c.req.param('runId')!);
      if (!run || run.sessionId !== c.req.param('id')) return c.json({ error: 'Run not found' }, 404);
      const rows = resource === 'invocations' ? ctx.store.runtime.listToolInvocationsByRun(run.id)
        : ctx.store.runtime.listVerificationsByRun(run.id);
      const page = pageBefore<{ id: string }>(rows.reverse(), c.req.query());
      if (!page) return c.json({ error: 'Invalid limit or beforeId' }, 400);
      return c.json({ [resource]: page.items, nextBeforeId: page.nextBeforeId });
    });
  }
  // Antigravity-Style Async Tasks & Reactive Wakeup Management
  app.get('/api/v2/sessions/:id/async-tasks', (c) => {
    const id = c.req.param('id');
    const session = ctx.store.getSession(id);
    if (!session) return c.json({ error: '会话不存在' }, 404);
    return c.json({
      tasks: ctx.asyncCoordinator.listTasks(id),
      pendingInbox: ctx.store.async.listPendingInbox(id),
    });
  });

  app.post('/api/v2/sessions/:id/async-tasks/:taskId/kill', async (c) => {
    const id = c.req.param('id');
    const taskId = c.req.param('taskId');
    try {
      const task = await ctx.asyncCoordinator.killTask(id, taskId, '用户在工作台手动终止');
      return c.json({ ok: true, task, session: ctx.store.getSession(id) });
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
    }
  });

  registerSessionSnapshots(app, ctx);
}
