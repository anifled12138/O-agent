import { newId, type TurnRecord } from '@harness/protocol';
import type { CompletionRequest, CompletionResponse, ModelClient } from '@harness/provider';
import { estimateTextTokens } from '../context-manager.js';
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
  const onTextDelta = (delta: string) => {
    text += delta;
    emit?.({ type: 'text_delta', delta });
  };
  const onReasoningDelta = (delta: string) => {
    reasoning += delta;
    emit?.({ type: 'reasoning_delta', delta });
  };
  let response: CompletionResponse;
  try {
    request.signal?.throwIfAborted();
    // Provider adapters assemble tool-call fragments, including provider-specific metadata.
    response = client.streamComplete
      ? await client.streamComplete(request, { onTextDelta, onReasoningDelta })
      : await client.complete(request);
  } catch (error) {
    if (!request.signal?.aborted || (error !== request.signal.reason &&
        !(error instanceof Error && error.name === 'AbortError'))) throw error;
    return { text, reasoning };
  }
  if (!reasoning && response.reasoning) onReasoningDelta(response.reasoning);
  if (!text && response.content) onTextDelta(response.content);
  return request.signal?.aborted ? { text, reasoning } : { text, reasoning, response };
}

export async function consumeModelTurn(
  ctx: StepContext, prompt: Awaited<ReturnType<typeof assemblePrompt>>,
) {
  const { params, runRecord: { id: runId }, stepIndex, branchId, currentStepId, budgetTracker } = ctx;
  const { requestMessages, tools, inputEstimate, allowance } = prompt;
  const { text, reasoning, response } = await consumeStream(params.modelClient, {
    messages: requestMessages, tools, maxTokens: allowance.maxTokens,
    effort: allowance.decision?.effort, signal: params.signal,
  }, params.emit);
  if (!response) {
    if (text || reasoning) params.persistence?.appendTurn({
      id: newId('turn'), runId, sessionId: params.sessionId, stepIndex, stepId: currentStepId, branchId,
      role: 'assistant', content: text, reasoning: reasoning || undefined, createdAt: new Date().toISOString(),
    });
    return { text, reasoning, response: undefined };
  }

  if (budgetTracker.budget.maxTotalTokens && !response.usage.totalTokens) {
    const completion = estimateTextTokens(response.content + (response.reasoning ?? '') + JSON.stringify(response.toolCalls));
    response.usage = { promptTokens: inputEstimate, completionTokens: completion,
      totalTokens: inputEstimate + completion, cachedPromptTokens: 0 };
  }
  budgetTracker.recordModelRequest(response.usage);
  budgetTracker.usage.reasoningDecision = allowance.decision;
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
    toolCalls: response.toolCalls.length > 0 ? response.toolCalls : undefined,
    usage: response.usage,
    finishReason: response.finishReason,
    createdAt: new Date().toISOString(),
  };
  params.persistence?.appendTurn(assistantTurn);
  return { text, reasoning, response, assistantTurn };
}
