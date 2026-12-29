import type { ToolCallRequest } from '@harness/protocol';
import { applyGeneration } from '../policy.js';
import { fetchWithRetry } from './retry-policy.js';
import { events, errorDetail } from './sse.js';
import type { CompletionRequest, CompletionResponse, ProviderConfig, StreamCallbacks } from './types.js';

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
  error?: unknown;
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

type AnthropicEvent =
  | { type: 'message_start'; message: AnthropicMessage }
  | { type: 'content_block_start'; index: number; content_block: AnthropicBlock }
  | { type: 'content_block_delta'; index: number; delta:
      | { type: 'text_delta'; text: string }
      | { type: 'thinking_delta'; thinking: string }
      | { type: 'signature_delta'; signature: string }
      | { type: 'input_json_delta'; partial_json: string } }
  | { type: 'message_delta'; delta: { stop_reason?: string }; usage?: AnthropicMessage['usage'] }
  | { type: 'message_stop' };

function isTruncated(reason?: string) {
  return reason === 'max_tokens' || reason === 'model_context_window_exceeded';
}

async function consumeAnthropic(res: Response, cb: StreamCallbacks, signal?: AbortSignal): Promise<AnthropicMessage> {
  const blocks: AnthropicBlock[] = [];
  const args = new Map<number, string>();
  let message: AnthropicMessage | undefined;
  for await (const event of events<AnthropicEvent>(res, 'Anthropic', signal)) {
    if (event === '[DONE]') break;
    switch (event.type) {
      case 'message_start':
        message = event.message;
        break;
      case 'content_block_start':
        blocks[event.index] = event.content_block;
        break;
      case 'content_block_delta': {
        const { index, delta } = event;
        const block = blocks[index];
        if (!block) throw new Error('Missing Anthropic content block');
        if (delta.type === 'text_delta') {
          block.text = (block.text ?? '') + delta.text;
          cb.onTextDelta?.(delta.text);
        } else if (delta.type === 'thinking_delta') {
          block.thinking = (block.thinking ?? '') + delta.thinking;
          cb.onReasoningDelta?.(delta.thinking);
        } else if (delta.type === 'signature_delta') {
          block.signature = (block.signature ?? '') + delta.signature;
        } else if (delta.type === 'input_json_delta') {
          args.set(index, (args.get(index) ?? '') + delta.partial_json);
        }
        break;
      }
      case 'message_delta':
        if (!message) throw new Error('Missing Anthropic message_start');
        message.stop_reason = event.delta.stop_reason ?? message.stop_reason;
        message.usage = { ...message.usage, ...event.usage };
        break;
      case 'message_stop':
        if (!message?.stop_reason) throw new Error('Missing Anthropic stop reason');
        if (!isTruncated(message.stop_reason)) {
          for (const [idx, json] of args) blocks[idx].input = JSON.parse(json || '{}');
        }
        return { ...message, content: blocks };
    }
  }
  throw new Error('Interrupted Anthropic stream');
}

export async function completeAnthropic(
  config: ProviderConfig,
  request: CompletionRequest,
  callbacks?: StreamCallbacks,
): Promise<CompletionResponse> {
  const started = performance.now();
  const base = config.baseUrl.replace(/\/+$/, '');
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
    if (m.role === 'user' && config.supportsVision) {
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
    model: config.model,
    max_tokens: request.maxTokens ?? config.maxTokens ?? 4096,
    system: systemMsg
      ? [{ type: 'text', text: systemMsg, cache_control: { type: 'ephemeral' } }]
      : undefined,
    messages: nonSystem,
    stream: Boolean(callbacks),
    tools: anthropicTools,
  };
  applyGeneration(body, config, request.maxTokens, request.effort);

  const res = await fetchWithRetry(
    url,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'anthropic-version': '2023-06-01',
        ...(config.apiKey ? { 'x-api-key': config.apiKey } : {}),
      },
      body: JSON.stringify(body),
    },
    request.signal,
  );
  const streamed = res.headers.get('content-type')?.includes('text/event-stream');
  const data: AnthropicMessage = streamed
    ? await consumeAnthropic(res, callbacks ?? {}, request.signal)
    : ((await res.json()) as AnthropicMessage);

  request.signal?.throwIfAborted();
  if (data.error) throw new Error('Anthropic error: ' + errorDetail(data.error));
  // Some JSON proxies omit stop_reason. SSE always requires both a reason and message_stop.
  const truncated = isTruncated(data.stop_reason);
  if (data.stop_reason && !truncated && !['end_turn', 'stop_sequence', 'tool_use'].includes(data.stop_reason)) {
    throw new Error('Incomplete Anthropic message: ' + data.stop_reason);
  }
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
  if (data.stop_reason === 'tool_use' && !toolCalls.length) throw new Error('Missing Anthropic tool use');
  if (!truncated && !textParts.length && !toolCalls.length) throw new Error('Empty Anthropic message');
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
    model: data.model ?? config.model,
    latencyMs: Math.round(performance.now() - started),
  };
}
