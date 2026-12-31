import { safeDetail } from './adapters/error-detail.js';
import { randomUUID } from 'node:crypto';
import type { ToolCallRequest } from '@harness/protocol';
import type { CompletionRequest, CompletionResponse, ProviderConfig, StreamCallbacks } from './client.js';
import { ProviderHttpError } from './adapters/retry-policy.js';
import { applyGeneration, positive } from './policy.js';

type SignedCall = ToolCallRequest & { thoughtSignature?: string };

function geminiBody(config: ProviderConfig, request: CompletionRequest) {
  const system = request.messages.filter(m => m.role === 'system' && m.content).map(m => ({ text: m.content }));
  const contents: Array<{ role: string; parts: unknown[] }> = [];
  for (const m of request.messages) {
    if (m.role === 'system') continue;
    if (m.role === 'tool') {
      const response = { functionResponse: { name: m.toolName, response: { result: m.content } } };
      const last = contents.at(-1);
      if (last?.role === 'user') last.parts.push(response);
      else contents.push({ role: 'user', parts: [response] });
      continue;
    }
    const parts: unknown[] = [];
    if (config.supportsVision) for (const a of m.attachments ?? []) {
      if (a.kind === 'image' && a.dataUrl?.startsWith('data:'))
        parts.push({ inlineData: { mimeType: a.mimeType, data: a.dataUrl.split(',')[1] } });
    }
    if (m.content) parts.push({ text: m.content });
    for (const tc of m.toolCalls ?? []) parts.push({
      functionCall: { name: tc.name, args: tc.arguments }, thoughtSignature: (tc as SignedCall).thoughtSignature,
    });
    if (!parts.length) continue;
    const role = m.role === 'assistant' ? 'model' : 'user';
    const last = contents.at(-1);
    if (role === 'user' && last?.role === role) last.parts.push(...parts);
    else contents.push({ role, parts });
  }
  if (!contents.length) throw new Error('Gemini requires at least one non-empty content part');
  return {
    contents, systemInstruction: system.length ? { parts: system } : undefined,
    generationConfig: { temperature: request.temperature ?? config.temperature },
    tools: request.tools?.length ? [{ functionDeclarations: request.tools.map(t => ({
      name: t.name, description: t.description, parametersJsonSchema: t.inputSchema,
    })) }] : undefined,
  };
}

function ollamaBody(config: ProviderConfig, request: CompletionRequest, stream: boolean) {
  return {
    model: config.model, stream,
    options: { num_ctx: positive(config.contextWindow), temperature: request.temperature ?? config.temperature },
    messages: request.messages.map(m => ({
      role: m.role, content: m.content, tool_name: m.toolName, thinking: m.reasoning,
      images: config.supportsVision ? m.attachments?.filter(a => a.kind === 'image' && a.dataUrl)
        .map(a => a.dataUrl!.split(',')[1]) : undefined,
      tool_calls: m.toolCalls?.map(tc => ({ function: { name: tc.name, arguments: tc.arguments } })),
    })),
    tools: request.tools?.map(t => ({ type: 'function', function: {
      name: t.name, description: t.description, parameters: t.inputSchema,
    } })),
  };
}

interface NativeFrame {
  error?: unknown;
  done?: boolean;
  done_reason?: string;
  prompt_eval_count?: number;
  eval_count?: number;
  message?: { content?: string; thinking?: string; tool_calls?: Array<{ function: {
    name: string; arguments?: Record<string, unknown>;
  } }> };
  usageMetadata?: { promptTokenCount?: number; cachedContentTokenCount?: number;
    candidatesTokenCount?: number; thoughtsTokenCount?: number; totalTokenCount?: number };
  candidates?: Array<{ finishReason?: string; content?: { parts?: Array<{
    text?: string; thought?: boolean; thoughtSignature?: string;
    functionCall?: { name: string; args?: Record<string, unknown> };
  }> } }>;
}

async function* frames(response: Response): AsyncGenerator<NativeFrame> {
  const type = response.headers.get('content-type') ?? '';
  if (!/event-stream|ndjson/.test(type)) {
    yield await response.json() as NativeFrame;
    return;
  }
  if (!response.body) throw new Error('Empty native response');
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let pending = '';
  try {
    while (true) {
      const { value, done } = await reader.read();
      pending += decoder.decode(value, { stream: !done });
      const lines = pending.split(/\r?\n/);
      pending = done ? '' : lines.pop()!;
      for (const line of lines) {
        if (type.includes('event-stream') && !line.startsWith('data:')) continue;
        const json = line.replace(/^data:\s*/, '').trim();
        if (json && json !== '[DONE]') {
          let frame: NativeFrame;
          try { frame = JSON.parse(json); }
          catch { throw new Error('Invalid native stream frame'); }
          yield frame;
        }
      }
      if (done) break;
    }
  } finally { await reader.cancel(); }
}

export async function nativeCompletion(config: ProviderConfig, request: CompletionRequest,
  send: (url: string, init: RequestInit, signal?: AbortSignal) => Promise<Response>,
  callbacks?: StreamCallbacks): Promise<CompletionResponse> {
  const start = performance.now();
  const gemini = config.kind === 'gemini';
  const base = config.baseUrl.replace(/\/+$/, '');
  const root = base.replace(/\/models$/, '');
  const method = callbacks ? ':streamGenerateContent?alt=sse' : ':generateContent';
  const url = gemini
    ? root + (/\/v1(beta)?$/.test(root) ? '' : '/v1beta') + '/models/' +
      encodeURIComponent(config.model.replace(/^models\//, '')) + method
    : base.replace(/\/(v1|api|api\/chat)$/, '') + '/api/chat';
  const body = gemini ? geminiBody(config, request) : ollamaBody(config, request, !!callbacks);
  applyGeneration(body, config, request.maxTokens, request.effort, request.purpose);
  const headers = new Headers({ 'Content-Type': 'application/json' });
  if (config.apiKey) headers.set(gemini ? 'x-goog-api-key' : 'Authorization', (gemini ? '' : 'Bearer ') + config.apiKey);
  const response = await send(url, { method: 'POST', headers, body: JSON.stringify(body) }, request.signal);
  const secrets = config.apiKey ? [config.apiKey] : [];
  if (!response.ok) throw await ProviderHttpError.fromResponse(response, 1, false, secrets);
  let content = '', reasoning = '', finish = '';
  let promptTokens = 0, completionTokens = 0, cachedPromptTokens = 0;
  const calls: SignedCall[] = [];
  function delta(text?: string, thought?: boolean) {
    if (!text) return;
    if (thought) { reasoning += text; callbacks?.onReasoningDelta?.(text); }
    else { content += text; callbacks?.onTextDelta?.(text); }
  }
  for await (const frame of frames(response)) {
    request.signal?.throwIfAborted();
    if (frame.error) throw new Error(safeDetail(JSON.stringify(frame.error), secrets));
    if (gemini) {
      const candidate = frame.candidates?.[0];
      for (const p of candidate?.content?.parts ?? []) {
        delta(p.text, p.thought);
        if (p.functionCall) calls.push({ id: randomUUID(), name: p.functionCall.name,
          arguments: p.functionCall.args ?? {}, thoughtSignature: p.thoughtSignature });
      }
      if (candidate?.finishReason) finish = candidate.finishReason;
      const u = frame.usageMetadata;
      if (u) {
        promptTokens = u.promptTokenCount ?? promptTokens;
        cachedPromptTokens = u.cachedContentTokenCount ?? cachedPromptTokens;
        completionTokens = Math.max((u.totalTokenCount ?? 0) - promptTokens,
          (u.candidatesTokenCount ?? 0) + (u.thoughtsTokenCount ?? 0));
      }
    } else {
      delta(frame.message?.content);
      delta(frame.message?.thinking, true);
      for (const tc of frame.message?.tool_calls ?? [])
        calls.push({ id: randomUUID(), name: tc.function.name, arguments: tc.function.arguments ?? {} });
      if (frame.done) finish = frame.done_reason ?? 'stop';
      promptTokens = frame.prompt_eval_count ?? promptTokens;
      completionTokens = frame.eval_count ?? completionTokens;
    }
  }
  // A malformed call needs regeneration. Never dispatch a partial batch.
  const malformed = gemini && finish === 'MALFORMED_FUNCTION_CALL';
  const truncated = malformed || finish === 'MAX_TOKENS' || finish === 'length';
  if (!truncated && finish.toLowerCase() !== 'stop') throw new Error('Incomplete ' + (gemini ? 'Gemini' : 'Ollama') + ' response: ' + safeDetail(finish, secrets));
  return { content, reasoning: reasoning || undefined, toolCalls: truncated ? [] : calls,
    ...(malformed && { providerFinishReason: finish }),
    finishReason: truncated ? 'length' : calls.length ? 'tool_calls' : 'stop',
    usage: { promptTokens, completionTokens, cachedPromptTokens, totalTokens: promptTokens + completionTokens },
    model: config.model, latencyMs: Math.round(performance.now() - start) };
}
