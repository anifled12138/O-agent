import { newId, type ModelUsage, type TurnRecord } from '@harness/protocol';
import type { CompletionRequest, CompletionResponse, ModelClient } from '@harness/provider';
import { responseUsage } from '../request-budget.js';
import { classifyToolFailure } from '../failure-verifier.js';
import type { assemblePrompt } from './prompt-assembler.js';
import type { RunAgentParams, StepContext } from './types.js';

export interface StreamedTurn {
  text: string;
  reasoning: string;
  response?: CompletionResponse;
}

/** A stopped stream retains its visible deltas but never authorizes a partial tool batch. */
export async function consumeStream(
  client: ModelClient, request: CompletionRequest, emit?: RunAgentParams['emit'],
): Promise<StreamedTurn> {
  let text = '';
  let reasoning = '';
  let closed = false;
  const onTextDelta = (delta: string) => {
    if (closed || request.signal?.aborted) return;
    text += delta;
    emit?.({ type: 'text_delta', delta });
  };
  const onReasoningDelta = (delta: string) => {
    if (closed || request.signal?.aborted) return;
    reasoning += delta;
    emit?.({ type: 'reasoning_delta', delta });
  };
  let response: CompletionResponse;
  try {
    request.signal?.throwIfAborted();
    // Provider adapters assemble tool-call fragments, including provider-specific metadata.
    const signal = request.signal;
    let abort: (() => void) | undefined;
    const cancellation = signal && new Promise<never>((_, reject) => {
      abort = () => reject(signal.reason);
      signal.addEventListener('abort', abort, { once: true });
    });
    try {
      const completion = client.streamComplete
        ? client.streamComplete(request, { onTextDelta, onReasoningDelta })
        : client.complete(request);
      response = await (cancellation ? Promise.race([completion, cancellation]) : completion);
    } finally {
      if (abort) signal?.removeEventListener('abort', abort);
    }
  } catch (error) {
    closed = true;
    if (!request.signal?.aborted) {
      if (text || reasoning) emit?.({ type: 'stream_rewind', text: text.length, reasoning: reasoning.length });
      throw error;
    }
    return { text, reasoning };
  }
  if (!reasoning && response.reasoning) onReasoningDelta(response.reasoning);
  if (!text && response.content) onTextDelta(response.content);
  closed = true;
  if (String(response.finishReason) === 'context_overflow' && (text || reasoning))
    emit?.({ type: 'stream_rewind', text: text.length, reasoning: reasoning.length });
  return request.signal?.aborted ? { text, reasoning } : { text, reasoning, response };
}

export class RetryableRequest extends Error {
  constructor(
    readonly overflow: boolean,
    message: string,
    cause: unknown,
    readonly usage?: ModelUsage,
    readonly retryExhausted = false,
  ) {
    super(message, { cause });
  }
}

export function incompleteTools(response: CompletionResponse) {
  return response.toolCalls.some(call => response.finishReason === 'length' || '_parseError' in call.arguments);
}

export async function consumeModelTurn(
  ctx: StepContext, prompt: Awaited<ReturnType<typeof assemblePrompt>>,
) {
  const { params, runRecord: { id: runId }, stepIndex, branchId, currentStepId, budgetTracker } = ctx;
  const { requestMessages, tools, inputEstimate, allowance } = prompt;
  const request = {
    messages: requestMessages, tools, promptCacheKey: prompt.promptCacheKey,
    ...(prompt.omitOutputLimit ? {} : { maxTokens: allowance.maxTokens }),
    effort: allowance.decision?.effort, signal: params.signal,
  };
  // Only retry the transport. Never replay persistence, hooks or a committed tool dispatch.
  const { text, reasoning, response: received } = await consumeStream(params.modelClient, request, params.emit).catch(error => {
    params.signal?.throwIfAborted();
    const status = error?.status ?? error?.statusCode ?? error?.response?.status;
    const detail = [status && 'HTTP ' + status, error?.code, error?.cause?.code, String(error)].filter(Boolean).join(' ');
    const kind = classifyToolFailure(detail);
    const overflow = kind === 'context_overflow' || error?.isContextOverflow === true;
    if (status === 400 && !overflow) throw error;
    if (!overflow && kind !== 'transient_network' && kind !== 'timeout') throw error;
    throw new RetryableRequest(overflow, detail, error, undefined, error?.retryExhausted === true);
  });
  if (!received) {
    if (text || reasoning) params.persistence?.appendTurn({
      id: newId('turn'), runId, sessionId: params.sessionId, stepIndex, stepId: currentStepId, branchId,
      role: 'assistant', content: text, reasoning: reasoning || undefined, createdAt: new Date().toISOString(),
    });
    return { text, reasoning, response: undefined };
  }

  if (received.usage) prompt.calibration.observe(prompt.units, received.usage);
  if (String(received.finishReason) === 'context_overflow') {
    throw new RetryableRequest(true, 'context_overflow', undefined, received.usage);
  }
  const response = { ...received, usage: responseUsage(received, inputEstimate) };
  budgetTracker.recordModelRequest(response.usage);
  budgetTracker.usage.reasoningDecision = allowance.decision;
  if (response.usage.promptTokens > 0) {
    params.emit?.({
      type: 'context_usage',
      runId,
      promptTokens: response.usage.promptTokens,
      contextWindow: params.modelClient.config.contextWindow,
    });
  }
  params.kernel.events.append({
    taskId: params.sessionId, kind: 'turn.model.response',
    payload: { runId, branchId, stepIndex, stepId: currentStepId,
      finishReason: response.finishReason, toolCount: response.toolCalls.length, usage: response.usage,
      reasoningDecision: allowance.decision },
  });
  await params.hooks?.emit('afterModelResponse', {
    runId,
    sessionId: params.sessionId,
    workspaceDir: params.workspaceDir,
    stepIndex, stepId: currentStepId, branchId,
    content: response.content,
    toolCalls: response.toolCalls,
    finishReason: response.finishReason,
  });

  const assistantTurn: TurnRecord = {
    id: newId('turn'),
    runId,
    sessionId: params.sessionId,
    stepIndex,
    stepId: currentStepId,
    branchId,
    role: 'assistant',
    content: response.content,
    reasoning: response.reasoning,
    toolCalls: !incompleteTools(response) && response.toolCalls.length > 0 ? response.toolCalls : undefined,
    usage: response.usage,
    finishReason: response.finishReason,
    createdAt: new Date().toISOString(),
  };
  return { text, reasoning, response, assistantTurn };
}
