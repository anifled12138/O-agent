import { applyGeneration } from '../policy.js';
import { imageFallback, openAIUsage, sendOpenAI } from './openai-chat.js';
import { events, errorDetail } from './sse.js';
import type { CompletionRequest, CompletionResponse, ProviderConfig, StreamCallbacks } from './types.js';

function responseInput(config: ProviderConfig, request: CompletionRequest) {
  const input: object[] = [];
  for (const m of request.messages) {
    if (m.role === 'tool') {
      input.push({ type: 'function_call_output', call_id: m.toolCallId, output: m.content });
      continue;
    }
    if (m.role === 'assistant' && m.toolCalls?.length) {
      if (m.content) input.push({ role: m.role, content: m.content });
      for (const call of m.toolCalls) {
        input.push({ type: 'function_call', call_id: call.id, name: call.name, arguments: JSON.stringify(call.arguments) });
      }
      continue;
    }
    const images = m.role === 'user' ? m.attachments?.filter(a => a.kind === 'image' && a.dataUrl) : undefined;
    if (images?.length && config.supportsVision) {
      input.push({ role: m.role, content: [
        ...(m.content ? [{ type: 'input_text', text: m.content }] : []),
        ...images.map(a => ({ type: 'input_image', image_url: a.dataUrl })),
      ] });
    } else {
      input.push({ role: m.role, content: images?.length ? imageFallback(m.content, images) : m.content });
    }
  }
  return input;
}

interface OutputItem {
  type: string;
  id?: string;
  status?: string;
  call_id?: string;
  name?: string;
  arguments?: string;
  content?: Array<{ type: string; text?: string }>;
  summary?: Array<{ text?: string }>;
}

interface ResponseData {
  status?: string;
  model?: string;
  error?: unknown;
  incomplete_details?: { reason?: string };
  output?: OutputItem[];
  usage?: {
    input_tokens?: number;
    input_tokens_details?: { cached_tokens?: number };
    output_tokens?: number;
    total_tokens?: number;
  };
}

interface ResponseEvent {
  type: string;
  response?: ResponseData;
  item?: OutputItem;
  item_id?: string;
  output_index?: number;
  delta?: string;
  arguments?: string;
  message?: string;
}

function checkStatus(data: ResponseData) {
  const status = data.status ?? (data.incomplete_details ? 'incomplete' : 'completed');
  if (status !== 'completed' || data.error || data.incomplete_details) {
    const detail = data.error ?? data.incomplete_details?.reason ?? status;
    throw new Error(`OpenAI response ${status}: ${errorDetail(detail)}`);
  }
}

function parseCall(item: OutputItem) {
  if (!item.call_id || !item.name || !item.arguments?.trim()) throw new Error('Incomplete OpenAI function_call');
  let args: unknown;
  try {
    args = JSON.parse(item.arguments);
  } catch (cause) {
    throw new Error('Invalid OpenAI function_call arguments', { cause });
  }
  if (!args || typeof args !== 'object' || Array.isArray(args)) throw new Error('Expected an arguments object');
  return { id: item.call_id, name: item.name, arguments: args as Record<string, unknown> };
}

export async function completeResponses(
  config: ProviderConfig,
  request: CompletionRequest,
  callbacks?: StreamCallbacks,
): Promise<CompletionResponse> {
  const started = performance.now();
  const generation: Record<string, unknown> = { temperature: request.temperature ?? config.temperature };
  applyGeneration(generation, config, request.maxTokens, request.effort);
  const body = {
    model: config.model,
    input: responseInput(config, request),
    tools: request.tools?.map(t => ({
      type: 'function', name: t.name, description: t.description, parameters: t.inputSchema, strict: false,
    })),
    stream: Boolean(callbacks),
    temperature: generation.temperature,
    max_output_tokens: generation.max_completion_tokens ?? generation.max_tokens,
    reasoning: generation.reasoning_effort ? { effort: generation.reasoning_effort, summary: 'auto' } : undefined,
  };
  const res = await sendOpenAI(config, config.baseUrl.replace(/\/+$/, ''), body, request.signal);
  let content = '', reasoning = '';
  const calls = new Map<number, OutputItem>();
  const indices = new Map<string, number>();

  function append(text: string, thought: boolean) {
    if (!text) return;
    if (thought) {
      reasoning += text;
      callbacks?.onReasoningDelta?.(text);
    } else {
      content += text;
      callbacks?.onTextDelta?.(text);
    }
  }

  function record(item: OutputItem, index: number) {
    if (item.status === 'incomplete' || item.status === 'failed') throw new Error('Incomplete OpenAI output item');
    if (item.type !== 'function_call') return;
    if (item.id) indices.set(item.id, index);
    const previous = calls.get(index);
    calls.set(index, { ...previous, ...item, arguments: item.arguments || previous?.arguments || '' });
  }

  async function consume(): Promise<ResponseData> {
    if (!res.headers.get('content-type')?.includes('text/event-stream')) return await res.json() as ResponseData;
    for await (const event of events<ResponseEvent>(res, 'OpenAI Responses', request.signal)) {
      if (event === '[DONE]') break;
      const index = event.output_index ?? indices.get(event.item_id ?? event.item?.id ?? '') ?? 0;
      switch (event.type) {
        case 'response.output_text.delta':
          append(event.delta ?? '', false);
          break;
        case 'response.reasoning_summary_text.delta':
        case 'response.reasoning_text.delta':
          append(event.delta ?? '', true);
          break;
        case 'response.output_item.added':
        case 'response.output_item.done':
          if (event.item) record(event.item, index);
          break;
        case 'response.function_call_arguments.delta':
        case 'response.function_call_arguments.done': {
          const call = calls.get(index);
          if (!call || (event.item_id && call.id && call.id !== event.item_id)) {
            throw new Error('Missing OpenAI function_call item');
          }
          call.arguments = event.arguments ?? ((call.arguments ?? '') + (event.delta ?? ''));
          break;
        }
        case 'response.failed':
        case 'response.incomplete':
        case 'response.cancelled':
          throw new Error(`${event.type}: ${errorDetail(event.response?.error ??
            event.response?.incomplete_details?.reason ?? event.message ?? event.type)}`);
        case 'response.completed':
          if (!event.response) throw new Error('Missing completed OpenAI response');
          return event.response;
      }
    }
    throw new Error('Interrupted OpenAI Responses stream');
  }

  const data = await consume();
  request.signal?.throwIfAborted();
  checkStatus(data);
  // Completed snapshots include the deltas already delivered. Fill only missing output.
  let fullText = '', fullReasoning = '';
  for (const [index, item] of (data.output ?? []).entries()) {
    record(item, indices.get(item.id ?? '') ?? index);
    if (item.type === 'message') {
      for (const part of item.content ?? []) if (part.type === 'output_text') fullText += part.text ?? '';
    }
    if (item.type === 'reasoning') for (const part of item.summary ?? []) fullReasoning += part.text ?? '';
  }
  if (fullText && !fullText.startsWith(content)) throw new Error('OpenAI output conflicts with streamed text');
  if (fullReasoning && !fullReasoning.startsWith(reasoning)) throw new Error('OpenAI reasoning conflicts with stream');
  append(fullText.slice(content.length), false);
  append(fullReasoning.slice(reasoning.length), true);
  request.signal?.throwIfAborted();
  const toolCalls = [...calls.entries()].sort(([a], [b]) => a - b).map(([, item]) => parseCall(item));
  if (!content && !toolCalls.length) throw new Error('Empty OpenAI response');
  return {
    content, reasoning: reasoning || undefined, toolCalls,
    finishReason: toolCalls.length ? 'tool_calls' : 'stop',
    model: data.model ?? config.model,
    latencyMs: Math.round(performance.now() - started),
    usage: openAIUsage({
      prompt_tokens: data.usage?.input_tokens,
      prompt_tokens_details: data.usage?.input_tokens_details,
      completion_tokens: data.usage?.output_tokens,
      total_tokens: data.usage?.total_tokens,
    }),
  };
}
