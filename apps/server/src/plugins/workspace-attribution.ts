import {
  newId,
  type ChatMessage,
  type ContextRecoveryReport,
  type RecoveryPolicyId,
  type TurnRecord,
} from '@harness/protocol';
import type { KernelPlugin } from '@harness/kernel';
import {
  estimateChatMessagesTokens,
  hydrateTurnsToMessages,
  type RuntimeHookRegistry,
} from '@harness/runtime';
import type { HarnessStore, PlanStep } from '../store.js';

const FILE_EVIDENCE_TOOLS = new Set(['read_file', 'write_file', 'edit_file', 'fs_write', 'apply_patch']);
const COMMAND_EVIDENCE_TOOLS = new Set(['run_command','run_async_command','run_preset']);

/**
 * Reconciles legitimate manual user edits made BETWEEN turns so WorkspaceStore stays
 * aligned when a new user turn begins, while still detecting unrecorded external edits
 * made right before a rollback/rewrite (preserving HTTP 409 conflict protection!).
 */
export async function syncExternalUserEditsBeforeTurn(
  store: HarnessStore,
  sessionId: string,
  workspaceDir: string,
): Promise<boolean> {
  const history = store.workspace.history(sessionId);
  if (history.length === 0) return false;
  const last = history[history.length - 1];
  if (last.state !== 'recorded' || !last.after) return false;

  const live = await store.workspace.cas.capture(workspaceDir, true);
  if (live.captureStatus !== 'complete') return false;
  if (live.workspaceTreeHash === last.after.workspaceTreeHash) return false;

  const syncId = newId('usersync');
  store.workspace.begin(sessionId, syncId, 'user_external_sync', last.after, workspaceDir);
  store.workspace.finish(sessionId, syncId, live, []);
  return true;
}

const sessionLocks = new Map<string, Promise<void>>();

export const withSessionLock = async <T>(sessionId: string, fn: () => Promise<T>): Promise<T> => {
  const prev = sessionLocks.get(sessionId) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((r) => {
    release = r;
  });
  const tail = prev.then(() => gate);
  sessionLocks.set(sessionId, tail);
  await prev;
  try {
    return await fn();
  } finally {
    release();
    if (sessionLocks.get(sessionId) === tail) {
      sessionLocks.delete(sessionId);
    }
  }
};
/**
 * Pluggable `core:workspace-attribution` Kernel + Runtime Hook Plugin.
 * Wraps local file & terminal tool calls via `aroundToolExecution` middleware so every
 * normal Agent turn automatically builds real file-level read/write evidence in `WorkspaceStore`
 * without coupling `packages/runtime` to SQLite or `WorkspaceStore`.
 */
export function createWorkspaceAttributionPlugin(params: {
  store: HarnessStore;
  hooks: RuntimeHookRegistry;
  runtimeId: string;
}): KernelPlugin {
  const { store, hooks, runtimeId } = params;
  return {
    id: 'core:workspace-attribution',
    name: '工作区真实读写归因与联合恢复',
    setup(_kernel, scope) {
      hooks.register({
        id: 'plugin:workspace-attribution',
        priority: 30,
        failClosed: false,
        aroundToolExecution: async (ctx, next) => {
          if (!ctx.isWorkspaceLocal) {
            return next();
          }
          const toolName = ctx.toolCall.name;
          const stepId = ctx.stepId || `turn_${ctx.runId}`;

          const invocation = ctx.invocationId ?? `${ctx.runId}:${ctx.stepIndex}:${ctx.toolCall.id}`;
          if (FILE_EVIDENCE_TOOLS.has(toolName)) {
            // Track 2 already takes this non-reentrant session lock when its patch hook is mounted.
            if (toolName === 'apply_patch' && hooks.listIds().includes('file-evidence:apply_patch')) {
              return next();
            }
            return withSessionLock(ctx.sessionId, async () => {
              // Reconcile benign background-server or external edits before tracking so live tools never brick.
              await syncExternalUserEditsBeforeTurn(store, ctx.sessionId, ctx.workspaceDir).catch(() => false);
              let executed = false;
              let hasToolResult = false;
              let toolResult: Awaited<ReturnType<typeof next>> | undefined;
              let toolError: unknown;
              let hasToolError = false;
              try {
                return await store.workspace.trackFile(
                  { sessionId: ctx.sessionId, toolCallId: invocation, workspaceDir: ctx.workspaceDir },
                  stepId,
                  async (record) => {
                    if (!ctx.access) throw new Error('Missing file access recorder');
                    ctx.access.onAccess = record;
                    executed = true;
                    try {
                      toolResult = await next();
                      hasToolResult = true;
                      return toolResult;
                    } catch (err) {
                      toolError = err;
                      hasToolError = true;
                      throw err;
                    }
                  },
                  ctx.recordChanges, ctx.hookSignal,
                );
              } catch (error) {
                if (hasToolError) throw toolError;
                if (hasToolResult) {
                  // The file tool succeeded; background/external file churn must never fail a completed tool call.
                  console.warn('Workspace file post-attribution degraded', invocation, error);
                  return toolResult!;
                }
                if (executed) throw error;
                // Observational attribution must never block a live file read/write when workspace has locked/partial files.
                console.warn('Workspace file attribution degraded', invocation, error);
                return next();
              }
            });
          }

          if (COMMAND_EVIDENCE_TOOLS.has(toolName)) {
            return withSessionLock(ctx.sessionId, async () => {
              await syncExternalUserEditsBeforeTurn(store, ctx.sessionId, ctx.workspaceDir).catch(() => false);
              let tracking = false;
              try {
                const before = await store.workspace.cas.capture(ctx.workspaceDir);
                ctx.hookSignal?.throwIfAborted();
                if (before.captureStatus === 'complete') {
                  store.workspace.begin(ctx.sessionId, invocation, stepId, before, ctx.workspaceDir);
                  tracking = true;
                }
              } catch (error) {
                console.warn('Workspace command preimage degraded', invocation, error);
              }
              try {
                return await next();
              } finally {
                if (tracking) {
                  try {
                    const after = await store.workspace.cas.capture(ctx.workspaceDir);
                    const evidence = store.workspace.finish(ctx.sessionId, invocation, after, [], 'unknown');
                    ctx.recordChanges?.(evidence.effects);
                  } catch (error) {
                    console.warn('Workspace command postimage degraded', invocation, error);
                  }
                }
              }
            });
          }

          return next();
        },
      }, scope);
    },
  };
}

/**
 * Resolves the active PlanStep ID for a session:
 * prefers the current `in_progress` step, or falls back to the first `pending` step if any.
 */
export function resolveActivePlanStepId(steps: PlanStep[], fallback: string): string {
  const active = steps.find((s) => s.status === 'in_progress');
  if (active) return active.id;
  return fallback;
}

/**
 * Pluggable Selective Context Reconstruction for Interleaved DAG Recovery.
 * Supports ablation switching across:
 * - `policy:full-restart`: drops all prior turns
 * - `policy:checkpoint-only`: preserves all prior turns verbatim (file-only rollback baseline)
 * - `policy:selective-joint` (default): preserves stable prefix before earliest invalidated turn,
 *   folds interleaved independent completed steps into compact verified anchors with real files,
 *   prunes invalidated dirty turns, retains later user steering constraints, and carries over
 *   a concise anti-constraint explaining why the target step failed.
 */
export function reconstructContextForRecovery(params: {
  policyId?: RecoveryPolicyId;
  turns: TurnRecord[];
  planSteps: PlanStep[];
  targetStepId: string;
  invalidatedStepIds: string[];
  preservedStepIds: string[];
  preservedFilesByStep: Map<string, string[]>;
  instruction: string;
}): {
  messages: ChatMessage[];
  report: ContextRecoveryReport;
} {
  const policyId: RecoveryPolicyId = params.policyId ?? 'policy:selective-joint';
  const beforeMessages = hydrateTurnsToMessages(params.turns);
  const beforeEstimatedTokens = estimateChatMessagesTokens(beforeMessages);
  const preservedFiles = Array.from(
    new Set(
      params.preservedStepIds.flatMap((sid) => params.preservedFilesByStep.get(sid) ?? []),
    ),
  ).sort();

  if (policyId === 'policy:full-restart') {
    return {
      messages: [],
      report: {
        policyId,
        targetStepId: params.targetStepId,
        invalidatedStepIds: params.invalidatedStepIds,
        preservedStepIds: params.preservedStepIds,
        preservedFiles,
        originalTurnCount: params.turns.length,
        retainedPrefixTurns: 0,
        prunedTurns: params.turns.length,
        foldedPreservedTurns: 0,
        beforeEstimatedTokens,
        afterEstimatedTokens: 0,
        savedTokens: beforeEstimatedTokens,
      },
    };
  }

  if (policyId === 'policy:checkpoint-only') {
    return {
      messages: beforeMessages,
      report: {
        policyId,
        targetStepId: params.targetStepId,
        invalidatedStepIds: params.invalidatedStepIds,
        preservedStepIds: params.preservedStepIds,
        preservedFiles,
        originalTurnCount: params.turns.length,
        retainedPrefixTurns: params.turns.length,
        prunedTurns: 0,
        foldedPreservedTurns: 0,
        beforeEstimatedTokens,
        afterEstimatedTokens: beforeEstimatedTokens,
        savedTokens: 0,
      },
    };
  }

  // Default: `policy:selective-joint`
  const invalidatedSet = new Set(params.invalidatedStepIds);
  const preservedSet = new Set(params.preservedStepIds);

  // 1. Find earliest turn belonging to any invalidated step to anchor the stable prefix
  const firstInvalidIdx = params.turns.findIndex((t) => Boolean(t.stepId && invalidatedSet.has(t.stepId)));
  const prefixEnd = firstInvalidIdx >= 0 ? firstInvalidIdx : params.turns.length;
  const prefixTurns = params.turns.slice(0, prefixEnd);
  const tailTurns = params.turns.slice(prefixEnd);

  const reconstructed: ChatMessage[] = hydrateTurnsToMessages(prefixTurns);

  let prunedTurns = 0;
  let foldedPreservedTurns = 0;
  const failureSnippets: string[] = [];
  const retainedSteering: TurnRecord[] = [];
  const seenPreservedInTail = new Set<string>();

  for (const t of tailTurns) {
    if (t.role === 'steering') {
      retainedSteering.push(t);
      continue;
    }
    if (t.stepId && invalidatedSet.has(t.stepId)) {
      prunedTurns++;
      if (t.role === 'tool' && t.content.includes('"error"')) {
        failureSnippets.push(`${t.toolName ?? 'tool'}: ${t.content.slice(0, 140)}`);
      }
      continue;
    }
    if (t.stepId && preservedSet.has(t.stepId)) {
      foldedPreservedTurns++;
      seenPreservedInTail.add(t.stepId);
      continue;
    }
    // Keep non-invalidated unattributed user messages if any
    if (t.role === 'user') {
      reconstructed.push({ role: 'user', content: t.content });
    } else {
      prunedTurns++;
    }
  }

  // 2. Inject compact verified anchors for preserved independent steps (fixes interleaved DAG amnesia!)
  const stepById = new Map(params.planSteps.map((s) => [s.id, s]));
  const preservedAnchors: string[] = [];
  for (const sid of params.preservedStepIds) {
    // Include every preserved step that occurred after prefixEnd OR has real preserved files
    const files = params.preservedFilesByStep.get(sid) ?? [];
    if (!seenPreservedInTail.has(sid) && files.length === 0) continue;
    const step = stepById.get(sid);
    const title = step?.title ?? sid;
    const fileNote = files.length > 0 ? `；保留文件：${files.join(', ')}` : '';
    const sumNote = step?.summary ? `；摘要：${step.summary}` : '';
    preservedAnchors.push(`- [${sid}] ${title}${fileNote}${sumNote}`);
  }

  const targetStep = stepById.get(params.targetStepId);
  const antiConstraintParts: string[] = [];
  if (targetStep?.failureReason) {
    antiConstraintParts.push(`原步骤失败原因：${targetStep.failureReason}`);
  }
  if (failureSnippets.length > 0) {
    antiConstraintParts.push(`已剪除的失败工具记录：${failureSnippets.slice(-3).join(' | ')}`);
  }
  if (params.instruction.trim()) {
    antiConstraintParts.push(`修订约束：${params.instruction.trim()}`);
  }

  const anchorBlocks: string[] = [];
  if (preservedAnchors.length > 0) {
    anchorBlocks.push(
      `[选择性恢复 / 已保留独立步骤成果（硬盘文件完好，禁止重复执行或破坏）]\n${preservedAnchors.join('\n')}`,
    );
  }
  if (antiConstraintParts.length > 0) {
    anchorBlocks.push(
      `[失败反约束 / 已剪除失败分支 [${params.invalidatedStepIds.join(', ')}] 的脏上下文]\n${antiConstraintParts.join('\n')}`,
    );
  }
  if (anchorBlocks.length > 0) {
    reconstructed.push({ role: 'user', content: anchorBlocks.join('\n\n') });
  }

  for (const st of retainedSteering) {
    reconstructed.push({
      role: 'user',
      content: `[用户在执行期间补充的新约束/引导]\n${st.content}`,
    });
  }

  const afterEstimatedTokens = estimateChatMessagesTokens(reconstructed);
  return {
    messages: reconstructed,
    report: {
      policyId,
      targetStepId: params.targetStepId,
      invalidatedStepIds: params.invalidatedStepIds,
      preservedStepIds: params.preservedStepIds,
      preservedFiles,
      originalTurnCount: params.turns.length,
      retainedPrefixTurns: prefixTurns.length,
      prunedTurns,
      foldedPreservedTurns,
      beforeEstimatedTokens,
      afterEstimatedTokens,
      savedTokens: Math.max(0, beforeEstimatedTokens - afterEstimatedTokens),
    },
  };
}
