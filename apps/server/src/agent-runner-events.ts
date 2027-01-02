import { newId, type CapabilityContract, type ContextRecoveryReport, type RunArtifactRecord,
  type RunRecord, type RunStatus, type SteeringMessage, type ToolInvocationRecord,
  type VerificationReport } from '@harness/protocol';
import type { RuntimeEvent } from '@harness/runtime';
import type { PendingApproval } from './approval.js';
import type { PendingQuestion } from './interaction.js';
import type { AgentTurnParams } from './agent-runner.js';
import type { ChatSession, HarnessStore, PlanStep, StoredMessage, ToolCallTrace } from './store.js';
import type { AsyncTaskRecord } from './store-async.js';

export type StreamEvent =
  | Extract<RuntimeEvent, { type: 'tool_output_delta' }>
  | { type: 'user_message'; message: StoredMessage; steering?: boolean }
  | { type: 'checkpoint'; checkpointId: string }
  | { type: 'run_status'; runId: string; status: RunStatus; reason?: string }
  | { type: 'run_guidance'; runId: string; stepIndex: number; reason: string; message: string }
  | { type: 'steering_queue_updated'; pending: SteeringMessage[] }
  | { type: 'steering_injected'; runId: string; messages: SteeringMessage[] }
  | { type: 'context_compacted'; beforeTokens: number; afterTokens: number; summary: string }
  | { type: 'context_usage'; promptTokens: number; contextWindow: number }
  | { type: 'reasoning_delta'; delta: string }
  | { type: 'text_delta'; delta: string }
  | { type: 'stream_rewind'; text: number; reasoning: number }
  | { type: 'plan_update'; steps: PlanStep[] }
  | { type: 'approval_required'; approval: PendingApproval }
  | { type: 'approval_resolved'; approvalId: string; decision: string; permissionProfile?: ChatSession['permissionProfile'] }
  | { type: 'question_required'; question: PendingQuestion }
  | { type: 'question_resolved'; questionId: string; answer: string }
  | { type: 'tool_start'; tool: ToolCallTrace }
  | { type: 'tool_result'; tool: ToolCallTrace }
  | { type: 'artifact_created'; artifact: RunArtifactRecord }
  | { type: 'verification_completed'; report: VerificationReport }
  | { type: 'recovery_applied'; report: ContextRecoveryReport }
  | { type: 'async_task_started'; task: AsyncTaskRecord }
  | { type: 'async_task_completed'; task: AsyncTaskRecord }
  | { type: 'wakeup_triggered'; sessionId: string; summary: string }
  | { type: 'capability_created'; capability: CapabilityContract }
  | { type: 'done'; message: StoredMessage; runStatus?: RunStatus; runId?: string; runtimeStrategyId?: string }
  | { type: 'error'; error: string };

export interface AgentTurnOutput extends StoredMessage {
  runtimeStrategyId?: string;
  run?: RunRecord;
  verification?: VerificationReport;
}

export function mapRunStatusToSessionStatus(status: RunStatus): ChatSession['status'] {
  switch (status) {
    case 'completed':
    case 'cancelled':
      return 'idle';
    case 'budget_exhausted':
      return 'budget_exhausted';
    case 'needs_reconciliation':
      return 'needs_reconciliation';
    case 'interrupted':
      return 'interrupted';
    case 'waiting_approval':
      return 'waiting_approval';
    case 'waiting_user':
      return 'waiting_user';
    case 'verifying':
      return 'verifying';
    case 'running':
    case 'created':
    case 'queued':
    case 'paused':
      return 'running';
    case 'failed':
      return 'error';
  }
}

/** Publish the answer and its run link together, including interrupted streams. */
export function saveAssistantMessage(store: HarnessStore, message: StoredMessage, run?: RunRecord) {
  if (run) store.runtime.placeMessageTools(message, run.id);
  const saved = store.withSessionWrite(() => {
    store.saveMessage(message);
    const persisted = store.listMessages(message.sessionId).at(-1);
    if (persisted?.id !== message.id || persisted.content !== message.content ||
        persisted.reasoning !== (message.reasoning || undefined) || persisted.toolCalls.length !== message.toolCalls.length) {
      throw new Error('Assistant message persistence failed');
    }
    if (run) {
      store.runtime.saveRun({ ...run, finalMessageId: message.id });
      const linked = store.runtime.getRun(run.id);
      if (linked?.finalMessageId !== message.id || linked.status !== run.status) {
        throw new Error('Final message link persistence failed');
      }
    }
    return persisted;
  });
  if (run) run.finalMessageId = saved.id;
  return { ...saved, steeringCuts: message.steeringCuts };
}

export function projectRuntimeEvents({ session, store, emit, signal }: AgentTurnParams) {
  const traceByCallId = new Map<string, ToolCallTrace>();
  const allToolTraces: ToolCallTrace[] = [];
  let partialText = '', partialReasoning = '';

  function startTrace(invocation: ToolInvocationRecord) {
    let args: Record<string, unknown>;
    try {
      args = JSON.parse(invocation.argsJson) as Record<string, unknown>;
    } catch {
      // The audit record may contain only the first 4000 characters.
      args = {};
    }
    const trace: ToolCallTrace = {
      id: invocation.toolCallId, name: invocation.toolName, args, status: 'running',
      startedAt: invocation.startedAt,
      position: { text: partialText.length, reasoning: partialReasoning.length },
    };
    traceByCallId.set(trace.id, trace);
    allToolTraces.push(trace);
    emit({ type: 'tool_start', tool: trace });
    return trace;
  }

  function onEvent(ev: RuntimeEvent) {
    if (ev.type === 'run_status') {
      session.status = mapRunStatusToSessionStatus(ev.status);
      session.updatedAt = new Date().toISOString();
      store.saveRunSession(session);
      emit(ev);
    } else if (ev.type === 'context_compacted') {
      emit({
        type: 'context_compacted',
        beforeTokens: ev.beforeTokens,
        afterTokens: ev.afterTokens,
        summary: ev.summary,
      });
    } else if (ev.type === 'context_usage') {
      emit({
        type: 'context_usage',
        promptTokens: ev.promptTokens,
        contextWindow: ev.contextWindow,
      });
    } else if (ev.type === 'stream_rewind') {
      partialText = partialText.slice(0, Math.max(0, partialText.length - ev.text));
      partialReasoning = partialReasoning.slice(0, Math.max(0, partialReasoning.length - ev.reasoning));
      emit(ev);
    } else if (ev.type === 'reasoning_delta' || ev.type === 'text_delta') {
      if (ev.type === 'text_delta') partialText += ev.delta;
      else partialReasoning += ev.delta;
      emit(ev);
    } else if (ev.type === 'tool_start') {
      startTrace(ev.invocation);
    } else if (ev.type === 'tool_result') {
      const trace = traceByCallId.get(ev.invocation.toolCallId) ?? startTrace(ev.invocation);
      trace.status = ev.invocation.status === 'done' ? 'done' : 'error';
      trace.summary = ev.invocation.summary;
      trace.output = ev.output;
      trace.error = ev.invocation.error;
      trace.durationMs = ev.invocation.durationMs;
      emit({ type: 'tool_result', tool: trace });
    } else if (ev.type !== 'run_finished') {
      emit(ev);
    }
  }

  function onError(err: unknown, runId: string, runtimeStrategyId: string, checkpointId?: string): AgentTurnOutput {
    const errMsg = err instanceof Error ? err.message : String(err);
    session.status = signal.aborted ? 'idle' : 'error';
    session.updatedAt = new Date().toISOString();
    store.saveRunSession(session);
    if (signal.aborted && (allToolTraces.length || partialText.trim() || partialReasoning.trim())) {
      const partialMsg: StoredMessage = {
        id: newId('msg'),
        sessionId: session.id,
        role: 'assistant',
        content: (partialText.trim() ? partialText + '\n\n' : '') + '_（已由用户手动停止生成）_',
        reasoning: partialReasoning || undefined,
        toolCalls: allToolTraces,
        checkpointId,
        createdAt: new Date().toISOString(),
      };
      const cancelled = store.runtime.getRun(runId);
      const saved = saveAssistantMessage(store, partialMsg, cancelled?.status === 'cancelled' ? cancelled : undefined);
      emit({ type: 'done', message: saved, runStatus: 'cancelled', runId, runtimeStrategyId });
      return { ...saved, run: cancelled, runtimeStrategyId };
    } else {
      emit({ type: 'error', error: errMsg });
    }
    throw err;
  }

  function finalTraces(content: string, reasoning?: string) {
    // The runner may insert paragraph breaks, trim, or discard a failed generation.
    // Only reuse streaming offsets verbatim when the original prefixes survived.
    if (content.startsWith(partialText) && (reasoning ?? '').startsWith(partialReasoning)) return allToolTraces;
    return allToolTraces.map(({ position, ...trace }) => trace);
  }
  return { onEvent, onError, finalTraces };
}
