import type { CapabilityContract, ChatMessage, ModelUsage } from '@harness/protocol';
import { parseJsonArgs } from './tool-arguments.js';
import { applyGeneration } from '../policy.js';
import { postCompletion } from './optional-fields.js';
import { errorDetail, events, StreamInterruptedError } from './sse.js';
import type { CompletionRequest, CompletionResponse, ProviderConfig, StreamCallbacks } from './types.js';

export { parseJsonArgs };

function normalizeOpenAITools(tools?: CapabilityContract[]) {
  if (!tools || tools.length === 0) return undefined;
  return tools.map((cap) => ({
    type: 'function',
    function: {
      name: cap.name,
      description: cap.description,
      parameters: cap.inputSchema,
    },
  }));
}

function toOpenAIMessages(messages: ChatMessage[], supportsVision: boolean) {
  let lastUserIndex = -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].role === 'user') {
      lastUserIndex = i;
      break;
    }
  }
  return messages.map((m, idx) => {
    if (m.role === 'tool') {
      return {
        role: 'tool',
        tool_call_id: m.toolCallId ?? 'call_unknown',
        content: m.content,
      };
    }
    if (m.role === 'assistant' && m.toolCalls && m.toolCalls.length > 0) {
      // Only attach reasoning_content for tool-call turns within the active user turn.
      // Prior user turns' thinking chains are not required and inflate context across turns.
      const keepReasoning = Boolean(m.reasoning) && idx > lastUserIndex;
      return {
        role: 'assistant',
        content: m.content || null,
        ...(keepReasoning ? { reasoning_content: m.reasoning } : {}),
        tool_calls: m.toolCalls.map((tc) => ({
          id: tc.id,
          type: 'function',
          function: {
            name: tc.name,
            arguments: JSON.stringify(tc.arguments),
          },
        })),
      };
    }
    const imageAtts = (m.attachments ?? []).filter((a) => a.kind === 'image' && a.dataUrl);
    if (m.role === 'user' && imageAtts.length > 0) {
      if (!supportsVision) return { role: 'user', content: imageFallback(m.content, imageAtts) };
      return {
        role: 'user',
        content: [
          { type: 'text', text: m.content || '请查看附带的图片。' },
          ...imageAtts.map((img) => ({
            type: 'image_url',
            image_url: { url: img.dataUrl! },
          })),
        ],
      };
    }
    return { role: m.role, content: m.content };
  });
}

interface OpenAIUsage {
  prompt_tokens?: number;
  completion_tokens?: number;
  total_tokens?: number;
  prompt_cache_hit_tokens?: number;
  prompt_tokens_details?: { cached_tokens?: number };
}

export function openAIUsage(raw: OpenAIUsage = {}, previous?: ModelUsage): ModelUsage {
  const promptTokens = raw.prompt_tokens ?? previous?.promptTokens ?? 0;
  const completionTokens = raw.completion_tokens ?? previous?.completionTokens ?? 0;
  return {
    promptTokens, completionTokens,
    cachedPromptTokens: raw.prompt_cache_hit_tokens ?? raw.prompt_tokens_details?.cached_tokens
      ?? previous?.cachedPromptTokens ?? 0,
    totalTokens: raw.total_tokens ?? promptTokens + completionTokens,
  };
}

export function imageFallback(text: string, images: { name: string }[]) {
  return [text, ...images.map(img => `[Image omitted: ${img.name} (vision unavailable)]`)].filter(Boolean).join('\n');
}

interface ChatMessageDelta {
  content?: string | null;
  reasoning_content?: string | null;
  reasoning?: string | null;
  tool_calls?: Array<{
    index?: number;
    id?: string;
    function?: { name?: string; arguments?: string };
  }>;
}

interface ChatChunk {
  model?: string;
  error?: unknown;
  usage?: OpenAIUsage;
  choices?: Array<{
    finish_reason?: string | null;
    delta?: ChatMessageDelta;
    message?: ChatMessageDelta;
  }>;
}

export function sendOpenAI(config: ProviderConfig, url: string, body: Record<string, unknown>, signal?: AbortSignal, purpose?: CompletionRequest['purpose']) {
  return postCompletion(config, url, body, {
    'Content-Type': 'application/json',
    ...(config.apiKey ? { Authorization: 'Bearer ' + config.apiKey } : {}),
  }, signal, purpose);
}

export async function completeChat(
  config: ProviderConfig,
  request: CompletionRequest,
  callbacks?: StreamCallbacks,
): Promise<CompletionResponse> {
  const started = performance.now();
  const base = config.baseUrl.replace(/\/+$/, '');
  const url = base.endsWith('/chat/completions') ? base : `${base}/chat/completions`;
  const body: Record<string, unknown> = {
    model: config.model,
    // prompt_cache_key is an OpenAI-native field rejected by strict OpenAI-compatible gateways.
    ...(config.kind === 'openai' && request.promptCacheKey ? { prompt_cache_key: request.promptCacheKey } : {}),
    messages: toOpenAIMessages(request.messages, Boolean(config.supportsVision)),
    temperature: request.temperature ?? config.temperature ?? 0.2,
    tools: normalizeOpenAITools(request.tools),
    ...(callbacks && { stream: true, stream_options: { include_usage: true } }),
  };
  applyGeneration(body, config, request.maxTokens, request.effort, request.purpose);
  const res = await sendOpenAI(config, url, body, request.signal, request.purpose);
  let content = '', reasoning = '', model = config.model;
  let finish = '';
  let usage = openAIUsage();
  const calls = new Map<number, { id: string; name: string; args: string }>();

  function consume(chunk: ChatChunk, streamed: boolean) {
    if (chunk.error) throw new Error('OpenAI error: ' + errorDetail(chunk.error, config.apiKey));
    if (chunk.model) model = chunk.model;
    if (chunk.usage) usage = openAIUsage(chunk.usage, usage);
    const choice = chunk.choices?.[0];
    const reason = choice?.finish_reason;
    if (reason && finish !== 'length') finish = reason;
    const delta = streamed ? choice?.delta : choice?.message;
    const thought = delta?.reasoning_content || delta?.reasoning;
    if (thought) {
      reasoning += thought;
      callbacks?.onReasoningDelta?.(thought);
    }
    if (delta?.content) {
      content += delta.content;
      callbacks?.onTextDelta?.(delta.content);
    }
    delta?.tool_calls?.forEach((tc, position) => {
      const idx = tc.index ?? position;
      const call = calls.get(idx) ?? { id: `call_${idx}`, name: '', args: '' };
      if (tc.id) call.id = tc.id;
      call.name += tc.function?.name ?? '';
      call.args += tc.function?.arguments ?? '';
      calls.set(idx, call);
    });
  }

  if (res.headers.get('content-type')?.includes('text/event-stream')) {
    for await (const chunk of events<ChatChunk>(res, 'OpenAI', request.signal, config.apiKey)) {
      if (chunk === '[DONE]') break;
      consume(chunk, true);
    }
    if (!finish) throw new StreamInterruptedError('OpenAI', 'missing finish_reason');
  } else {
    // Compatible proxies may answer a streaming request with a single JSON message.
    consume(await res.json() as ChatChunk, false);
  }
  request.signal?.throwIfAborted();
  if (!finish) throw new Error('Incomplete OpenAI completion: missing finish_reason');
  // A filtered or vendor-specific terminal frame cannot authorize tool execution.
  const complete = finish === 'stop' || finish === 'tool_calls';
  const toolCalls = !complete ? [] : [...calls.entries()]
    .sort(([a], [b]) => a - b)
    .map(([, call]) => {
      if (!call.name) throw new Error('Incomplete OpenAI tool call');
      return { id: call.id, name: call.name, arguments: parseJsonArgs(call.args) };
    });
  if (finish === 'tool_calls' && !toolCalls.length) throw new Error('Missing OpenAI tool calls');
  if (complete && !content && !toolCalls.length) throw new Error('Empty OpenAI completion');
  return {
    content, reasoning: reasoning || undefined, toolCalls, model, usage,
    finishReason: !complete ? 'length' : toolCalls.length ? 'tool_calls' : 'stop',
    ...(!complete && finish !== 'length' && { providerFinishReason: finish }),
    latencyMs: Math.round(performance.now() - started),
  };
}
