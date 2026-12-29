import type { CapabilityContract, ChatMessage, ModelUsage } from '@harness/protocol';
import { applyGeneration } from '../policy.js';
import { fetchWithRetry } from './retry-policy.js';
import { errorDetail, events } from './sse.js';
import type { CompletionRequest, CompletionResponse, ProviderConfig, StreamCallbacks } from './types.js';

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
  return messages.map((m) => {
    if (m.role === 'tool') {
      return {
        role: 'tool',
        tool_call_id: m.toolCallId ?? 'call_unknown',
        content: m.content,
      };
    }
    if (m.role === 'assistant' && m.toolCalls && m.toolCalls.length > 0) {
      return {
        role: 'assistant',
        content: m.content || null,
        ...(m.reasoning ? { reasoning_content: m.reasoning } : {}),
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

export function parseJsonArgs(raw: string): Record<string, unknown> {
  if (!raw || !raw.trim()) return {};
  try {
    const parsed = JSON.parse(raw);
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : { value: parsed };
  } catch (err) {
    return {
      _parseError: err instanceof Error ? err.message : 'Invalid JSON arguments',
      _raw: raw.slice(0, 2000),
    };
  }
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

export async function sendOpenAI(config: ProviderConfig, url: string, body: object, signal?: AbortSignal) {
  return fetchWithRetry(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(config.apiKey ? { Authorization: `Bearer ${config.apiKey}` } : {}),
    },
    body: JSON.stringify(body),
  }, signal);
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
    messages: toOpenAIMessages(request.messages, Boolean(config.supportsVision)),
    temperature: request.temperature ?? config.temperature ?? 0.2,
    tools: normalizeOpenAITools(request.tools),
    ...(callbacks && { stream: true, stream_options: { include_usage: true } }),
  };
  applyGeneration(body, config, request.maxTokens, request.effort);
  const res = await sendOpenAI(config, url, body, request.signal);
  let content = '', reasoning = '', model = config.model;
  let finish = '';
  let usage = openAIUsage();
  const calls = new Map<number, { id: string; name: string; args: string }>();

  function consume(chunk: ChatChunk, streamed: boolean) {
    if (chunk.error) throw new Error('OpenAI error: ' + errorDetail(chunk.error));
    if (chunk.model) model = chunk.model;
    if (chunk.usage) usage = openAIUsage(chunk.usage, usage);
    const choice = chunk.choices?.[0];
    if (!streamed && !choice?.message) throw new Error('Incomplete OpenAI completion');
    const reason = choice?.finish_reason;
    if (reason) {
      if (!['stop', 'length', 'tool_calls'].includes(reason)) throw new Error('Incomplete OpenAI completion: ' + reason);
      if (finish !== 'length') finish = reason;
    }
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
    let done = false;
    for await (const chunk of events<ChatChunk>(res, 'OpenAI', request.signal)) {
      if (chunk === '[DONE]') { done = true; break; }
      consume(chunk, true);
    }
    if (!done && !finish) throw new Error('Interrupted OpenAI stream');
  } else {
    // Compatible proxies may answer a streaming request with a single JSON message.
    consume(await res.json() as ChatChunk, false);
  }
  request.signal?.throwIfAborted();
  const toolCalls = finish === 'length' ? [] : [...calls.entries()]
    .sort(([a], [b]) => a - b)
    .map(([, call]) => {
      if (!call.name) throw new Error('Incomplete OpenAI tool call');
      return { id: call.id, name: call.name, arguments: parseJsonArgs(call.args) };
    });
  if (finish === 'tool_calls' && !toolCalls.length) throw new Error('Missing OpenAI tool calls');
  if (finish !== 'length' && !content && !toolCalls.length) throw new Error('Empty OpenAI completion');
  return {
    content, reasoning: reasoning || undefined, toolCalls, model, usage,
    finishReason: finish === 'length' ? 'length' : toolCalls.length ? 'tool_calls' : 'stop',
    latencyMs: Math.round(performance.now() - started),
  };
}
