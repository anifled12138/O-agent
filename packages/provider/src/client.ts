import { BlockList } from 'node:net';
import { nativeCompletion } from './native.js';
import { catalog, applyGeneration, type ModelPolicy, type ModelLimits, positive } from './policy.js';
import type { CapabilityContract, ChatMessage, ModelUsage, ToolCallRequest } from '@harness/protocol';

export type ProviderKind =
  | 'deepseek'
  | 'openai'
  | 'anthropic'
  | 'ollama'
  | 'gemini'
  | 'openai-compatible'
  | 'mock';

export interface ModelOption extends ModelPolicy {
  /** Exact API model ID sent to the upstream endpoint (can be renamed anytime) */
  id: string;
  /** Optional custom display alias shown in the UI */
  displayName?: string;
  /** Whether this model is shown in the chat model selector */
  enabled: boolean;
  /** Context window size in tokens */
  contextWindow: number;
  /** Whether this model supports image/vision input */
  supportsVision: boolean;
  /** Whether this model emits reasoning/thinking traces */
  supportsReasoning?: boolean;
  /** Tracks whether this model came from remote /models, was manually added, or disappeared upstream */
  origin?: 'remote' | 'custom';
  /** True if previously pulled from remote /models but absent in the latest fetch */
  missingUpstream?: boolean;
}

export function inferModelDefaults(modelId: string): Omit<ModelOption, 'id' | 'enabled'> {
  const lower = modelId.toLowerCase();
  if (lower.includes('claude')) {
    return {
      contextWindow: 200000,
      supportsVision: true,
      supportsReasoning: lower.includes('3-7') || lower.includes('sonnet-4') || lower.includes('opus-4'),
    };
  }
  if (lower.includes('gemini')) {
    return {
      contextWindow: 1000000,
      supportsVision: true,
      supportsReasoning:
        lower.includes('2.5') || lower.includes('3') || lower.includes('4') || lower.includes('think'),
    };
  }
  if (lower.includes('deepseek')) {
    return {
      contextWindow: 128000,
      supportsVision: lower.includes('vl'),
      supportsReasoning: lower.includes('reasoner') || lower.includes('r1'),
    };
  }
  if (lower.includes('gpt-4.1') || lower.includes('gpt-5')) {
    return { contextWindow: 1000000, supportsVision: true, supportsReasoning: lower.includes('gpt-5') };
  }
  if (lower.includes('gpt-4o') || lower.includes('gpt-4-vision') || lower.includes('qwen-vl')) {
    return { contextWindow: 128000, supportsVision: true, supportsReasoning: false };
  }
  if (/^(o1|o3|o4)\b/.test(lower) || lower.includes('qwq') || lower.includes('thinking')) {
    return {
      contextWindow: 200000,
      supportsVision: lower.includes('o3') || lower.includes('o4'),
      supportsReasoning: true,
    };
  }
  return { contextWindow: 128000, supportsVision: false, supportsReasoning: false };
}

export interface ProviderConfig extends ModelPolicy {
  id: string;
  name: string;
  kind: ProviderKind;
  baseUrl: string;
  model: string;
  apiKey?: string;
  contextWindow: number;
  supportsVision?: boolean;
  maxTokens?: number;
  temperature?: number;
}

export interface CompletionRequest {
  effort?: string;
  messages: ChatMessage[];
  tools?: CapabilityContract[];
  temperature?: number;
  maxTokens?: number;
  signal?: AbortSignal;
}

export interface StreamCallbacks {
  onTextDelta?: (delta: string) => void;
  onReasoningDelta?: (delta: string) => void;
}

export interface CompletionResponse {
  content: string;
  reasoning?: string;
  toolCalls: ToolCallRequest[];
  usage: ModelUsage;
  finishReason: 'stop' | 'tool_calls' | 'length';
  model: string;
  latencyMs: number;
}

export interface ModelClient {
  readonly config: ProviderConfig;
  complete(request: CompletionRequest): Promise<CompletionResponse>;
  streamComplete?(request: CompletionRequest, callbacks: StreamCallbacks): Promise<CompletionResponse>;
}
interface AnthropicBlock {
  type: string;
  text?: string;
  thinking?: string;
  id?: string;
  name?: string;
  input?: Record<string, unknown>;
  signature?: string;
}
type SignedAnthropicCall = ToolCallRequest & { thinkingBlocks?: AnthropicBlock[] };
interface AnthropicMessage {
  model?: string;
  stop_reason?: string;
  content?: AnthropicBlock[];
  usage?: {
    input_tokens?: number;
    output_tokens?: number;
    cache_read_input_tokens?: number;
    cache_creation_input_tokens?: number;
  };
}

async function consumeAnthropic(res: Response, cb: StreamCallbacks): Promise<AnthropicMessage> {
  if (!res.body) throw new Error('Empty Anthropic stream');
  const blocks: AnthropicBlock[] = [];
  const args = new Map<number, string>();
  let message: AnthropicMessage | undefined;
  let pending = '';
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  try {
    while (true) {
      const { value, done } = await reader.read();
      pending += decoder.decode(value, { stream: !done });
      if (done) pending += '\n\n';
      const frames = pending.split(/\r?\n\r?\n/);
      pending = frames.pop()!;
      for (const frame of frames) {
        const data = frame
          .split(/\r?\n/)
          .filter((l) => l.startsWith('data:'))
          .map((l) => l.slice(5))
          .join('\n');
        if (!data) continue;
        const e = JSON.parse(data);
        const i = e.index;
        const d = e.delta;
        if (e.type === 'error') throw new Error(e.error?.message ?? 'Anthropic SSE error');
        if (e.type === 'message_start') message = e.message;
        if (e.type === 'content_block_start') blocks[i] = e.content_block;
        if (e.type === 'content_block_delta') {
          const b = blocks[i];
          if (!b) throw new Error('Missing content block');
          if (d.type === 'text_delta') {
            b.text = (b.text ?? '') + d.text;
            cb.onTextDelta?.(d.text);
          } else if (d.type === 'thinking_delta') {
            b.thinking = (b.thinking ?? '') + d.thinking;
            cb.onReasoningDelta?.(d.thinking);
          } else if (d.type === 'signature_delta') {
            b.signature = (b.signature ?? '') + d.signature;
          } else if (d.type === 'input_json_delta') {
            args.set(i, (args.get(i) ?? '') + d.partial_json);
          }
        }
        if (e.type === 'message_delta' && message) {
          message.stop_reason = d.stop_reason;
          message.usage = { ...message.usage, ...e.usage };
        }
        if (e.type === 'message_stop' && message?.stop_reason) {
          if (
            message.stop_reason !== 'max_tokens' &&
            message.stop_reason !== 'model_context_window_exceeded'
          ) {
            for (const [idx, json] of args) blocks[idx].input = JSON.parse(json || '{}');
          }
          return { ...message, content: blocks };
        }
      }
      if (done) throw new Error('Interrupted Anthropic stream');
    }
  } finally {
    await reader.cancel();
  }
}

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
    if (m.role === 'user' && supportsVision && imageAtts.length > 0) {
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

function parseJsonArgs(raw: string): Record<string, unknown> {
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

function openAIUsage(raw: OpenAIUsage = {}, previous?: ModelUsage): ModelUsage {
  const promptTokens = raw.prompt_tokens ?? previous?.promptTokens ?? 0;
  const completionTokens = raw.completion_tokens ?? previous?.completionTokens ?? 0;
  return {
    promptTokens, completionTokens,
    cachedPromptTokens: raw.prompt_cache_hit_tokens ?? raw.prompt_tokens_details?.cached_tokens
      ?? previous?.cachedPromptTokens ?? 0,
    totalTokens: raw.total_tokens ?? promptTokens + completionTokens,
  };
}

class ProviderHttpError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

const RETRYABLE_HTTP_STATUS = new Set([408, 429, 500, 502, 503, 504]);

async function fetchWithRetry(
  url: string,
  init: RequestInit,
  outerSignal?: AbortSignal,
  maxAttempts = 3,
  timeoutMs = 120_000,
): Promise<Response> {
  let lastErr: unknown;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    if (outerSignal?.aborted) {
      throw outerSignal.reason instanceof Error ? outerSignal.reason : new Error('Aborted');
    }
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(new Error(`模型请求超时 (${timeoutMs}ms)`)), timeoutMs);
    const onOuterAbort = () => ctrl.abort(outerSignal?.reason);
    outerSignal?.addEventListener('abort', onOuterAbort, { once: true });

    try {
      const res = await fetch(url, { ...init, signal: ctrl.signal });
      if (!RETRYABLE_HTTP_STATUS.has(res.status) || attempt === maxAttempts - 1) {
        return res;
      }
      const retryAfterHeader = res.headers.get('retry-after');
      await res.body?.cancel().catch(() => {});
      const retryAfterSec = retryAfterHeader ? Number(retryAfterHeader) : NaN;
      const delayMs = Number.isFinite(retryAfterSec)
        ? Math.min(Math.max(retryAfterSec * 1000, 500), 15_000)
        : Math.min(800 * Math.pow(2, attempt) + Math.floor(Math.random() * 300), 10_000);
      await new Promise((r) => setTimeout(r, delayMs));
    } catch (err) {
      lastErr = err;
      if (outerSignal?.aborted || attempt === maxAttempts - 1) {
        throw err;
      }
      const delayMs = Math.min(800 * Math.pow(2, attempt) + Math.floor(Math.random() * 300), 10_000);
      await new Promise((r) => setTimeout(r, delayMs));
    } finally {
      clearTimeout(timer);
      outerSignal?.removeEventListener('abort', onOuterAbort);
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error('模型请求失败');
}

/**
 * Unified HTTP Model Client supporting DeepSeek (including reasoning_content & prompt_cache_hit_tokens),
 * OpenAI, OpenAI-compatible proxies, and Anthropic Messages API — with true SSE token streaming.
 */
export class HttpModelClient implements ModelClient {
  constructor(public readonly config: ProviderConfig) {}
  private fetchCompletion = async (url: string, init: RequestInit, signal?: AbortSignal) => {
    const res = await fetchWithRetry(url, init, signal);
    if (!res.ok) {
      const detail = (await res.text()).slice(0, 400);
      throw new ProviderHttpError(res.status, `Provider ${this.config.name} HTTP ${res.status}: ${detail}`);
    }
    return res;
  };

  private get native() {
    return this.config.kind === 'ollama' ||
      (this.config.kind === 'gemini' && !/\/openai\/?$/.test(this.config.baseUrl));
  }

  async complete(request: CompletionRequest): Promise<CompletionResponse> {
    if (this.native) return nativeCompletion(this.config, request, this.fetchCompletion);
    if (this.config.kind === 'anthropic') {
      return this.completeAnthropic(request);
    }
    return this.completeOpenAICompatible(request);
  }

  async streamComplete(request: CompletionRequest, callbacks: StreamCallbacks): Promise<CompletionResponse> {
    if (this.native) return nativeCompletion(this.config, request, fetchWithRetry, callbacks);
    if (this.config.kind === 'anthropic') {
      return this.completeAnthropic(request, callbacks);
    }
    return this.streamOpenAICompatible(request, callbacks);
  }

  private async streamOpenAICompatible(
    request: CompletionRequest,
    callbacks: StreamCallbacks,
  ): Promise<CompletionResponse> {
    const started = performance.now();
    const base = this.config.baseUrl.replace(/\/+$/, '');
    const url = base.endsWith('/chat/completions') ? base : `${base}/chat/completions`;
    const body: Record<string, unknown> = {
      model: this.config.model,
      messages: toOpenAIMessages(request.messages, Boolean(this.config.supportsVision)),
      temperature: request.temperature ?? this.config.temperature ?? 0.2,
      stream: true,
      stream_options: { include_usage: true },
    };
    const tools = normalizeOpenAITools(request.tools);
    if (tools) body.tools = tools;
    applyGeneration(body, this.config, request.maxTokens, request.effort);

    const reqHeaders = {
      'Content-Type': 'application/json',
      ...(this.config.apiKey ? { Authorization: `Bearer ${this.config.apiKey}` } : {}),
    };
    let res = await fetchWithRetry(
      url,
      { method: 'POST', headers: reqHeaders, body: JSON.stringify(body) },
      request.signal,
    );

    if (res.status === 400) {
      const errText = await res.text().catch(() => '');
      if (/stream_options/i.test(errText)) {
        delete body.stream_options;
        res = await fetchWithRetry(
          url,
          { method: 'POST', headers: reqHeaders, body: JSON.stringify(body) },
          request.signal,
        );
      } else {
        throw new Error(`模型接口请求失败 (400): ${errText.slice(0, 400)}`);
      }
    }

    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      throw new Error(`模型接口请求失败 (${res.status}): ${errText.slice(0, 400)}`);
    }

    const contentType = res.headers.get('content-type') ?? '';
    if (!contentType.includes('text/event-stream') || !res.body) {
      // Fallback if proxy returned non-streaming JSON
      const data = (await res.json()) as Record<string, unknown>;
      const parsed = this.parseOpenAIJson(data, started);
      if (parsed.reasoning) callbacks.onReasoningDelta?.(parsed.reasoning);
      if (parsed.content) callbacks.onTextDelta?.(parsed.content);
      return parsed;
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let content = '';
    let reasoning = '';
    let modelName = this.config.model;
    let terminal = false;
    let finishReason: 'stop' | 'tool_calls' | 'length' = 'stop';
    const toolAcc = new Map<number, { id: string; name: string; args: string }>();
    let usage = openAIUsage();

    const processSseLine = (rawLine: string) => {
      const line = rawLine.trim();
      if (!line || !line.startsWith('data:')) return;
      const payload = line.slice(5).trim();
      if (payload === '[DONE]') { terminal = true; return; }

      let chunk: {
        model?: string;
        choices?: Array<{
          finish_reason?: string | null;
          delta?: {
            content?: string | null;
            reasoning_content?: string | null;
            tool_calls?: Array<{
              index?: number;
              id?: string;
              function?: { name?: string; arguments?: string };
            }>;
          };
        }>;
        usage?: OpenAIUsage;
      };
      try {
        chunk = JSON.parse(payload);
      } catch {
        throw new Error('Invalid OpenAI stream frame');
      }

      if (chunk.model) modelName = chunk.model;
      if (chunk.usage) usage = openAIUsage(chunk.usage, usage);

      const choice = chunk.choices?.[0];
      if (!choice) return;
      if (choice.finish_reason) {
        if (!['stop','length','tool_calls'].includes(choice.finish_reason))
          throw new Error('Incomplete OpenAI stream: ' + choice.finish_reason);
        terminal = true;
      }
      if (choice.finish_reason === 'length') finishReason = 'length';
      if (choice.finish_reason === 'tool_calls' && finishReason !== 'length') finishReason = 'tool_calls';

      const delta = choice.delta;
      if (delta?.reasoning_content) {
        reasoning += delta.reasoning_content;
        callbacks.onReasoningDelta?.(delta.reasoning_content);
      }
      if (delta?.content) {
        content += delta.content;
        callbacks.onTextDelta?.(delta.content);
      }
      if (delta?.tool_calls) {
        for (const tc of delta.tool_calls) {
          const idx = tc.index ?? 0;
          const prev = toolAcc.get(idx) ?? { id: tc.id ?? `call_${idx}`, name: '', args: '' };
          if (tc.id) prev.id = tc.id;
          if (tc.function?.name) prev.name += tc.function.name;
          if (tc.function?.arguments) prev.args += tc.function.arguments;
          toolAcc.set(idx, prev);
        }
      }
    };

    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split(/\r?\n/);
        buffer = lines.pop() ?? '';
        for (const rawLine of lines) {
          processSseLine(rawLine);
        }
      }
      buffer += decoder.decode();
      if (buffer.trim()) {
        for (const rawLine of buffer.split(/\r?\n/)) {
          processSseLine(rawLine);
        }
      }
    } finally {
      reader.releaseLock();
    }

    if (!terminal) throw new Error('Interrupted OpenAI stream');
    const toolCalls: ToolCallRequest[] =
      (finishReason as string) === 'length'
        ? []
        : Array.from(toolAcc.entries())
            .sort(([a], [b]) => a - b)
            .map(([, v]) => ({
              id: v.id,
              name: v.name,
              arguments: parseJsonArgs(v.args),
            }));

    if (toolCalls.length && (finishReason as string) !== 'length') finishReason = 'tool_calls';

    return {
      content,
      reasoning: reasoning || undefined,
      toolCalls,
      usage,
      finishReason,
      model: modelName,
      latencyMs: Math.round(performance.now() - started),
    };
  }

  private async completeOpenAICompatible(request: CompletionRequest): Promise<CompletionResponse> {
    const started = performance.now();
    const base = this.config.baseUrl.replace(/\/+$/, '');
    const url = base.endsWith('/chat/completions') ? base : `${base}/chat/completions`;
    const body: Record<string, unknown> = {
      model: this.config.model,
      messages: toOpenAIMessages(request.messages, Boolean(this.config.supportsVision)),
      temperature: request.temperature ?? this.config.temperature ?? 0.2,
    };
    const tools = normalizeOpenAITools(request.tools);
    if (tools) body.tools = tools;
    applyGeneration(body, this.config, request.maxTokens, request.effort);

    const res = await this.fetchCompletion(
      url,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(this.config.apiKey ? { Authorization: `Bearer ${this.config.apiKey}` } : {}),
        },
        body: JSON.stringify(body),
      },
      request.signal,
    );
    const data = (await res.json()) as Record<string, unknown>;
    return this.parseOpenAIJson(data, started);
  }

  private parseOpenAIJson(raw: Record<string, unknown>, started: number): CompletionResponse {
    const data = raw as {
      model?: string;
      choices?: Array<{
        finish_reason?: string;
        message?: {
          content?: string | null;
          reasoning_content?: string | null;
          tool_calls?: Array<{
            id: string;
            function: { name: string; arguments: string };
          }>;
        };
      }>;
      usage?: OpenAIUsage;
    };

    const choice = data.choices?.[0];
    const msg = choice?.message;
    if (raw.error || !msg || (choice?.finish_reason && !['stop', 'length', 'tool_calls'].includes(choice.finish_reason))) {
      throw new Error('Incomplete OpenAI completion');
    }
    const toolCalls: ToolCallRequest[] = (
      choice?.finish_reason === 'length' ? [] : (msg?.tool_calls ?? [])
    ).map((tc) => ({
      id: tc.id,
      name: tc.function.name,
      arguments: parseJsonArgs(tc.function.arguments),
    }));

    return {
      content: msg?.content ?? '',
      reasoning: msg?.reasoning_content ?? undefined,
      toolCalls,
      usage: openAIUsage(data.usage ?? undefined),
      finishReason: choice?.finish_reason === 'length' ? 'length' : toolCalls.length ? 'tool_calls' : 'stop',
      model: data.model ?? this.config.model,
      latencyMs: Math.round(performance.now() - started),
    };
  }

  private async completeAnthropic(
    request: CompletionRequest,
    callbacks?: StreamCallbacks,
  ): Promise<CompletionResponse> {
    const started = performance.now();
    const base = this.config.baseUrl.replace(/\/+$/, '');
    const url = base.endsWith('/messages')
      ? base
      : base.endsWith('/v1')
        ? `${base}/messages`
        : `${base}/v1/messages`;
    const systemMsg = request.messages
      .filter((m) => m.role === 'system')
      .map((m) => m.content)
      .join('\n\n');
    const nonSystem: Array<{ role: string; content: unknown }> = [];
    for (const m of request.messages) {
      if (m.role === 'system') continue;
      if (m.role === 'tool') {
        const block = {
          type: 'tool_result',
          tool_use_id: m.toolCallId ?? 'call_unknown',
          content: m.content,
        };
        const prev = nonSystem[nonSystem.length - 1];
        if (prev && prev.role === 'user' && Array.isArray(prev.content)) {
          prev.content.push(block);
        } else {
          nonSystem.push({ role: 'user', content: [block] });
        }
        continue;
      }
      if (m.role === 'assistant' && m.toolCalls && m.toolCalls.length > 0) {
        nonSystem.push({
          role: 'assistant',
          content: [
            ...((m.toolCalls[0] as SignedAnthropicCall).thinkingBlocks ?? []),
            ...(m.content ? [{ type: 'text', text: m.content }] : []),
            ...m.toolCalls.map((tc) => ({
              type: 'tool_use',
              id: tc.id,
              name: tc.name,
              input: tc.arguments,
            })),
          ],
        });
        continue;
      }
      if (m.role === 'user' && this.config.supportsVision) {
        const imgs = (m.attachments ?? []).filter(
          (a) => a.kind === 'image' && a.dataUrl?.startsWith('data:'),
        );
        if (imgs.length > 0) {
          nonSystem.push({
            role: 'user',
            content: [
              ...imgs.map((img) => {
                const comma = img.dataUrl!.indexOf(',');
                const base64 = comma >= 0 ? img.dataUrl!.slice(comma + 1) : '';
                return {
                  type: 'image',
                  source: { type: 'base64', media_type: img.mimeType || 'image/png', data: base64 },
                };
              }),
              { type: 'text', text: m.content || '请查看附带的图片。' },
            ],
          });
          continue;
        }
      }
      nonSystem.push({ role: m.role, content: m.content });
    }

    const anthropicTools = request.tools?.map((cap, idx, arr) => ({
      name: cap.name,
      description: cap.description,
      input_schema: cap.inputSchema,
      ...(idx === arr.length - 1 ? { cache_control: { type: 'ephemeral' } } : {}),
    }));

    const body: Record<string, unknown> = {
      model: this.config.model,
      max_tokens: request.maxTokens ?? this.config.maxTokens ?? 4096,
      system: systemMsg
        ? [{ type: 'text', text: systemMsg, cache_control: { type: 'ephemeral' } }]
        : undefined,
      messages: nonSystem,
      stream: Boolean(callbacks),
      tools: anthropicTools,
    };
    applyGeneration(body, this.config, request.maxTokens, request.effort);

    const res = await this.fetchCompletion(
      url,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'anthropic-version': '2023-06-01',
          ...(this.config.apiKey ? { 'x-api-key': this.config.apiKey } : {}),
        },
        body: JSON.stringify(body),
      },
      request.signal,
    );
    const streamed = res.headers.get('content-type')?.includes('text/event-stream');
    const data: AnthropicMessage = streamed
      ? await consumeAnthropic(res, callbacks ?? {})
      : ((await res.json()) as AnthropicMessage);

    const truncated = ['max_tokens', 'model_context_window_exceeded'].includes(data.stop_reason ?? '');
    const thinking = data.content
      ?.filter((b) => b.type === 'thinking')
      .map((b) => b.thinking)
      .join('');
    const textParts: string[] = [];
    const toolCalls: ToolCallRequest[] = [];
    for (const block of data.content ?? []) {
      if (block.type === 'text' && block.text) textParts.push(block.text);
      if (!truncated && block.type === 'tool_use' && block.id && block.name) {
        toolCalls.push({ id: block.id, name: block.name, arguments: block.input ?? {} });
      }
    }
    const signed = data.content?.filter(b => (b.type === 'thinking' && b.signature) || b.type === 'redacted_thinking');
    if (toolCalls.length && signed?.length) (toolCalls[0] as SignedAnthropicCall).thinkingBlocks = signed;
    if (!streamed) {
      if (thinking) callbacks?.onReasoningDelta?.(thinking);
      if (textParts.length) callbacks?.onTextDelta?.(textParts.join(''));
    }
    const promptTokens =
      (data.usage?.input_tokens ?? 0) +
      (data.usage?.cache_read_input_tokens ?? 0) +
      (data.usage?.cache_creation_input_tokens ?? 0);
    const completionTokens = data.usage?.output_tokens ?? 0;
    const cachedPromptTokens = data.usage?.cache_read_input_tokens ?? 0;

    return {
      content: textParts.join(''),
      reasoning: thinking || undefined,
      toolCalls,
      usage: {
        promptTokens,
        completionTokens,
        cachedPromptTokens,
        totalTokens: promptTokens + completionTokens,
      },
      finishReason: truncated ? 'length' : toolCalls.length ? 'tool_calls' : 'stop',
      model: data.model ?? this.config.model,
      latencyMs: Math.round(performance.now() - started),
    };
  }
}

export type MockResponder = (request: CompletionRequest, callIndex: number) => CompletionResponse;

/**
 * Deterministic Mock Model Client strictly for automated unit tests.
 */
export class MockModelClient implements ModelClient {
  public readonly config: ProviderConfig;
  private callIndex = 0;

  constructor(
    private readonly responder: MockResponder,
    name = 'test-mock',
  ) {
    this.config = {
      id: 'provider_mock',
      name,
      kind: 'mock',
      baseUrl: 'mock://local',
      model: name,
      contextWindow: 128000,
    };
  }

  async complete(request: CompletionRequest): Promise<CompletionResponse> {
    return this.responder(request, this.callIndex++);
  }

  async streamComplete(request: CompletionRequest, callbacks: StreamCallbacks): Promise<CompletionResponse> {
    const res = await this.complete(request);
    if (res.content) callbacks.onTextDelta?.(res.content);
    return res;
  }
}

async function probeImageInput(client: ModelClient) {
  // Force serialization of this synthetic pixel only. Normal turns still use the saved vision policy.
  const visionClient = client instanceof HttpModelClient
    ? new HttpModelClient({ ...client.config, supportsVision: true })
    : client;
  const pixel = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVR42mNgAAIAAAUAAen63NgAAAAASUVORK5CYII=';
  try {
    const result = await visionClient.complete({
      messages: [{
        role: 'user', content: 'Reply with OK only.',
        attachments: [{
          kind: 'image', id: 'probe', name: 'pixel.png', relPath: 'pixel.png', mimeType: 'image/png',
          size: 68, dataUrl: 'data:image/png;base64,' + pixel,
        }],
      }],
      maxTokens: 32, signal: AbortSignal.timeout(30000),
    });
    if (result.finishReason !== 'stop' || !result.content.trim()) throw new Error('Incomplete vision probe');
    return true;
  } catch (error) {
    if (error instanceof ProviderHttpError && (error.status === 400 || error.status === 422)) return false;
    throw error;
  }
}

// Deliberately never register or dispatch the synthetic tool. No workspace data is sent.
// Cache, reasoning and latency observations refer to the tool request only.
export async function probeCapabilities(client: ModelClient, options?: { probeVision?: boolean }) {
  const now = new Date().toISOString();
  const probe: CapabilityContract = {
    id:'probe.echo', name:'probe_echo', version:'1.0.0', tier:'BUILTIN', runtimeScope:'portable',
    effectClass:'read_only', digest:'probe', description:'Report the supplied test code.', tags:[],
    inputSchema:{type:'object',properties:{code:{type:'string'}},required:['code']},
    outputSchema:{type:'object'},status:'active',evidenceCount:0,createdAt:now,updatedAt:now,
    permissions:{fsReadPaths:[],fsWritePaths:[],netHttpsHosts:[],secretNames:[],trustedCommands:[],timeoutMs:1000,maxMemoryMb:16},
  };
  const result = await client.complete({
    messages:[{role:'user',content:'Call probe_echo once with code "OK42". Do not answer with text.'}],
    tools:[probe], maxTokens:256, signal:AbortSignal.timeout(30000),
  });
  if (!result.toolCalls.length && !result.content.trim() && result.finishReason !== 'length') {
    throw new Error('Empty capability probe response');
  }
  const cachedPromptTokens = result.usage?.cachedPromptTokens ?? 0;
  return {
    toolCall:result.toolCalls.some(c=>c.name===probe.name && c.arguments.code === 'OK42'),
    reasoningReturned:Boolean(result.reasoning?.trim()),
    ...(options?.probeVision ? { visionSupported: await probeImageInput(client) } : {}),
    promptCacheObserved: cachedPromptTokens > 0,
    cachedPromptTokens,
    truncated:result.finishReason === 'length',
    latencyMs:result.latencyMs,
  };
}

export function createModelClient(config: ProviderConfig): ModelClient {
  if (config.kind === 'mock') {
    const mock = new MockModelClient((req) => {
      const last = req.messages[req.messages.length - 1]?.content ?? '';
      return {
        content: `[Test Mock] ${last.slice(0, 120)}`,
        toolCalls: [],
        usage: { promptTokens: 100, completionTokens: 20, cachedPromptTokens: 0, totalTokens: 120 },
        finishReason: 'stop',
        model: config.model,
        latencyMs: 5,
      };
    }, config.model);
    // Exercise the same model limits and budgets as a live provider.
    Object.assign(mock.config, config);
    return mock;
  }
  return new HttpModelClient(config);
}

const localNetworks = new BlockList();
localNetworks.addSubnet('127.0.0.0', 8);
localNetworks.addSubnet('10.0.0.0', 8);
localNetworks.addSubnet('172.16.0.0', 12);
localNetworks.addSubnet('192.168.0.0', 16);
localNetworks.addAddress('::1', 'ipv6');
localNetworks.addSubnet('fc00::', 7, 'ipv6');
localNetworks.addSubnet('fe80::', 10, 'ipv6');

interface LMStudioModel {
  key?: string;
  id?: string;
  type?: string;
  max_context_length?: number;
  loaded_context_length?: number;
  loaded_instances?: Array<{ id: string; config?: { context_length?: number } }>;
  capabilities?: string[] | { vision?: boolean; tool_use?: boolean; trained_for_tool_use?: boolean; reasoning?: unknown };
}

async function lmStudioMetadata(base: URL, apiKey?: string): Promise<LMStudioModel[]> {
  const host = base.hostname.replace(/^\[|\]$/g, '');
  if (base.port !== '1234' && host !== 'localhost' && !localNetworks.check(host, host.includes(':') ? 'ipv6' : 'ipv4')) {
    return [];
  }
  const init: RequestInit = {
    headers: apiKey ? { Authorization: 'Bearer ' + apiKey } : {},
    redirect: 'error', signal: AbortSignal.timeout(2500),
  };
  try {
    let response = await fetch(new URL('/api/v1/models', base), init);
    if (response.status === 404) {
      await response.body?.cancel();
      response = await fetch(new URL('/api/v0/models', base), init);
    }
    if (!response.ok) {
      await response.body?.cancel();
      return [];
    }
    const { models, data } = await response.json() as { models?: LMStudioModel[]; data?: LMStudioModel[] };
    const rows = models ?? data;
    return Array.isArray(rows) ? rows : [];
  } catch {
    // Auxiliary metadata is optional. Preserve the compatible endpoint's own observations.
    return [];
  }
}

/**
 * Queries the provider's live model-listing endpoint across OpenAI / DeepSeek /
 * OpenAI-compatible relays (with automatic /v1/models fallback), Ollama (/api/tags),
 * Anthropic (/v1/models), and Gemini (/v1beta/models).
 */
export async function fetchProviderModels(params: {
  discovered?: Map<string, ModelLimits>;
  /** IDs reporting max_model_len, distinct from generic input token ceilings. */
  maxModelLenIds?: Set<string>;
  kind: ProviderKind;
  baseUrl: string;
  apiKey?: string;
}): Promise<string[]> {
  function observe(rows: unknown[] = []) {
    for (const row of rows) {
      if (!row || typeof row !== 'object') continue;
      const m = row as Record<string, unknown>;
      const id = String(m.id ?? m.name ?? m.model ?? '').replace(/^models\//, '').trim();
      if (!id) continue;
      const limits = params.discovered?.get(id) ?? {};
      if (params.kind === 'ollama' && m.model_info && typeof m.model_info === 'object') {
        const metadata = m.model_info as Record<string, unknown>;
        const native = positive(metadata[String(metadata['general.architecture']) + '.context_length'])
          ?? positive(metadata.context_length);
        if (native) limits.native = native;
      }
      const context = positive(m.max_model_len ?? m.context_length ?? m.max_input_tokens ?? m.inputTokenLimit);
      if (positive(m.max_model_len)) params.maxModelLenIds?.add(id);
      const output = positive(m.max_output_tokens ?? m.max_tokens ?? m.outputTokenLimit);
      if (context) limits.deployed = context;
      for (const [field, key] of [['supports_vision','vision'],['supports_reasoning','reasoning'],['supports_tools','tools']] as const) {
        if (typeof m[field] === 'boolean') limits[key] = m[field];
      }
      if (params.kind === 'openai-compatible' || params.kind === 'openai') {
        const efforts = m.supported_reasoning_efforts ?? m.reasoning_efforts;
        if (Array.isArray(efforts)) {
          limits.efforts = ['none','minimal','low','medium','high','xhigh'].filter(e => efforts.includes(e));
          if (limits.efforts.length) limits.reasoning ??= true;
        }
        const architecture = m.architecture as { input_modalities?: unknown } | undefined;
        const modalities = m.input_modalities ?? architecture?.input_modalities;
        if (Array.isArray(modalities)) limits.vision ??= modalities.includes('image');
        if (Array.isArray(m.supported_parameters)) limits.tools ??= m.supported_parameters.includes('tools');
      }
      if (output) limits.output = output;
      const caps = m.capabilities as {
        image_input?: { supported?: boolean };
        thinking?: { supported?: boolean; types?: { adaptive?: { supported?: boolean } } };
        effort?: Record<string, { supported?: boolean }>;
      } | undefined;
      if (typeof caps?.image_input?.supported === 'boolean') limits.vision = caps.image_input.supported;
      if (typeof caps?.thinking?.supported === 'boolean') limits.reasoning = caps.thinking.supported;
      if (params.kind === 'gemini') {
        const known = catalog(params.kind, id);
        if (typeof m.thinking === 'boolean') limits.reasoning = m.thinking;
        limits.reasoning ??= known.reasoning;
        if (limits.reasoning) {
          limits.thinkingMode = known.thinkingMode ?? (m.thinkingLevel ? 'level' : 'budget');
          limits.efforts = known.efforts ?? ['low','medium','high'];
        }
      }
      if (params.kind === 'anthropic' && caps?.thinking?.supported && !caps.thinking.types?.adaptive?.supported) {
        limits.thinkingMode = 'budget';
        limits.efforts = ['off','low','medium','high'];
      }
      if (params.kind === 'anthropic' && caps?.thinking?.types?.adaptive?.supported) {
        limits.thinkingMode = 'adaptive';
        limits.reasoning = true;
        limits.efforts = ['low','medium','high','xhigh','max'].filter(e => caps.effort?.[e]?.supported === true);
      }
      if (params.kind === 'ollama' && Array.isArray(m.capabilities)) {
        limits.vision = m.capabilities.includes('vision');
        limits.tools = m.capabilities.includes('tools');
        limits.reasoning = m.capabilities.includes('thinking');
        limits.efforts = limits.reasoning ? ['off', 'on'] : [];
        limits.thinkingMode = 'boolean';
      }
      const values = (m.thinking as { values?: unknown[] } | undefined)?.values;
      if (params.kind === 'ollama' && Array.isArray(values)) {
        const levels = ['low','medium','high'].filter(level => values.includes(level));
        limits.thinkingMode = levels.length ? 'level' : 'boolean';
        limits.reasoning = !!levels.length || values.includes(true);
        limits.efforts = levels.length ? levels : limits.reasoning ? [...(values.includes(false) ? ['off'] : []), 'on'] : [];
      }
      if (Object.keys(limits).length) params.discovered?.set(id, limits);
    }
  }
  if (params.kind === 'mock') {
    return ['mock-model-v1', 'mock-model-reasoner'];
  }
  const base = params.baseUrl.replace(/\/+$/, '');

  // 1. Anthropic
  if (params.kind === 'anthropic') {
    const url = base.endsWith('/models')
      ? base
      : base.endsWith('/v1')
        ? `${base}/models`
        : `${base}/v1/models`;
    const res = await fetch(url, {
      method: 'GET',
      headers: {
        'anthropic-version': '2023-06-01',
        ...(params.apiKey ? { 'x-api-key': params.apiKey } : {}),
      },
      signal: AbortSignal.timeout(15000),
    });
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new Error(
        res.status === 404
          ? '该 Anthropic 代理未开放 /v1/models 接口，请直接使用手动添加模型 ID'
          : `拉取 Anthropic 模型失败 (${res.status}): ${text.slice(0, 240)}`,
      );
    }
    const data = (await res.json()) as { data?: Array<{ id?: string }> };
    observe(data.data);
    return Array.from(
      new Set((data.data ?? []).map((m) => String(m.id ?? '').trim()).filter(Boolean)),
    ).sort();
  }

  // 2. Gemini native API (or OpenAI-compat endpoint)
  if (params.kind === 'gemini' && !base.includes('/openai')) {
    const url = `${base.endsWith('/models') ? base : `${base.replace(/\/v1beta$/, '')}/v1beta/models`}${
      params.apiKey ? `?key=${encodeURIComponent(params.apiKey)}` : ''
    }`;
    const res = await fetch(url, { method: 'GET', signal: AbortSignal.timeout(15000) });
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new Error(`拉取 Gemini 模型失败 (${res.status}): ${text.slice(0, 240)}`);
    }
    const data = (await res.json()) as { models?: Array<{ name?: string }> };
    observe(data.models);
    return Array.from(
      new Set(
        (data.models ?? [])
          .map((m) =>
            String(m.name ?? '')
              .replace(/^models\//, '')
              .trim(),
          )
          .filter(Boolean),
      ),
    ).sort();
  }

  // 3. Ollama native /api/tags fallback + OpenAI-compat /v1/models
  const cleanedBase = base.replace(/\/chat\/completions$/, '');
  const candidateUrls: string[] = [];
  if (cleanedBase.endsWith('/models')) {
    candidateUrls.push(cleanedBase);
  } else {
    candidateUrls.push(`${cleanedBase}/models`);
    if (!cleanedBase.endsWith('/v1')) {
      candidateUrls.push(`${cleanedBase}/v1/models`);
    }
  }
  if (params.kind === 'ollama' || cleanedBase.includes(':11434')) {
    const ollamaRoot = cleanedBase.replace(/\/v1$/, '');
    candidateUrls.push(`${ollamaRoot}/api/tags`);
  }

  let lastStatus = 0;
  let lastErrorText = '';

  for (const url of candidateUrls) {
    try {
      const res = await fetch(url, {
        method: 'GET',
        headers: {
          ...(params.apiKey ? { Authorization: `Bearer ${params.apiKey}` } : {}),
        },
        signal: AbortSignal.timeout(15000),
      });
      if (!res.ok) {
        lastStatus = res.status;
        lastErrorText = await res.text().catch(() => '');
        // Only try next candidate URL on 404/405
        if (res.status === 404 || res.status === 405) continue;
        throw new Error(`拉取模型列表失败 (${res.status}): ${lastErrorText.slice(0, 240)}`);
      }
      const json = (await res.json()) as {
        data?: Array<{ id?: string }>;
        models?: Array<{ id?: string; name?: string }>;
      };
      const rawIds = json.data?.map(m => String(m.id ?? '').trim()) ??
        json.models?.map(m => String(m.id ?? m.name ?? '').trim()) ?? [];
      observe(json.data ?? json.models);
      if (params.kind === 'openai-compatible' && params.discovered) {
        const listed = new Set(rawIds);
        for (const m of await lmStudioMetadata(new URL(cleanedBase), params.apiKey)) {
          const key = m?.key ?? m?.id;
          if (!key) continue;
          const instances = Array.isArray(m.loaded_instances) ? m.loaded_instances.filter(Boolean) : [];
          const caps = Array.isArray(m.capabilities) ? undefined : m.capabilities;
          const tools = Array.isArray(m.capabilities) ? m.capabilities.includes('tool_use')
            : caps?.trained_for_tool_use ?? caps?.tool_use;
          for (const id of new Set([key, ...instances.map(i => i.id)])) {
            if (!listed.has(id)) continue;
            const slots = instances.filter(i => id === key || i.id === id)
              .map(i => positive(i.config?.context_length)).filter((n): n is number => !!n);
            observe([{
              id, context_length: slots.length ? Math.min(...slots) : m.loaded_context_length,
              supports_vision: m.type === 'vlm' ? true : caps?.vision, supports_tools: tools,
              supports_reasoning: caps?.reasoning ? true : undefined,
            }]);
            const native = positive(m.max_context_length);
            if (native) params.discovered.set(id, { ...params.discovered.get(id), native });
          }
        }
      }
      if (params.kind === 'ollama' && params.discovered) {
        // Query only running instances. Never load a model just to measure its capacity.
        try {
          const ps = await fetch(cleanedBase.replace(/\/v1$/, '') + '/api/ps', {
            signal: AbortSignal.timeout(3000), redirect: 'error',
            headers: params.apiKey ? { Authorization: 'Bearer ' + params.apiKey } : {},
          });
          if (ps.ok) {
            const running = (await ps.json() as { models?: Array<{name?: string; model?: string}> }).models ?? [];
            observe(running);
            // Bound work on large servers. /show reads model metadata without generating tokens.
            const ids = running.map(m => m.name ?? m.model).filter((id): id is string => !!id);
            if (!ids.length && rawIds.length === 1) ids.push(rawIds[0]);
            await Promise.allSettled(ids.slice(0, 4).map(async name => {
              const info = await fetch(cleanedBase.replace(/\/v1$/, '') + '/api/show', {
                method: 'POST', body: JSON.stringify({ model: name }),
                headers: { 'Content-Type': 'application/json', ...(params.apiKey ? { Authorization: 'Bearer ' + params.apiKey } : {}) },
                signal: AbortSignal.timeout(3000), redirect: 'error',
              });
              if (info.ok) {
                const details = await info.json() as Record<string, unknown>;
                observe([{ name, capabilities: details.capabilities, model_info: details.model_info, thinking: details.thinking }]);
              }
            }));
          }
        } catch { /* Optional on older servers. Keep the last known limits. */ }
      }
      return Array.from(new Set(rawIds.filter(Boolean))).sort();
    } catch (err) {
      if (err instanceof Error && err.message.startsWith('拉取模型列表失败')) {
        throw err;
      }
      lastErrorText = err instanceof Error ? err.message : String(err);
    }
  }

  if (lastStatus === 404 || lastStatus === 405) {
    throw new Error(
      '该接口未开放 /models 模型列表（如火山方舟/Azure/部分代理），请直接使用右侧「手动添加模型 ID」',
    );
  }
  throw new Error(`拉取模型列表失败${lastStatus ? ` (${lastStatus})` : ''}: ${lastErrorText.slice(0, 240)}`);
}
