import type {
  CapabilityContract,
  ChatMessage,
  ModelUsage,
  ToolCallRequest,
} from '@harness/protocol';

export type ProviderKind = 'deepseek' | 'openai' | 'anthropic' | 'openai-compatible' | 'mock';

export interface ProviderConfig {
  id: string;
  name: string;
  kind: ProviderKind;
  baseUrl: string;
  model: string;
  apiKey?: string;
  contextWindow: number;
  maxTokens?: number;
  temperature?: number;
}

export interface CompletionRequest {
  messages: ChatMessage[];
  tools?: CapabilityContract[];
  temperature?: number;
  maxTokens?: number;
  signal?: AbortSignal;
}

export interface CompletionResponse {
  content: string;
  toolCalls: ToolCallRequest[];
  usage: ModelUsage;
  finishReason: 'stop' | 'tool_calls' | 'length';
  model: string;
  latencyMs: number;
}

export interface ModelClient {
  readonly config: ProviderConfig;
  complete(request: CompletionRequest): Promise<CompletionResponse>;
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

function toOpenAIMessages(messages: ChatMessage[]) {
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
    return { role: m.role, content: m.content };
  });
}

/**
 * Unified HTTP Model Client supporting DeepSeek (with prompt_cache_hit_tokens),
 * OpenAI, OpenAI-compatible, and Anthropic Messages API.
 */
export class HttpModelClient implements ModelClient {
  constructor(public readonly config: ProviderConfig) {}

  async complete(request: CompletionRequest): Promise<CompletionResponse> {
    if (this.config.kind === 'anthropic') {
      return this.completeAnthropic(request);
    }
    return this.completeOpenAICompatible(request);
  }

  private async completeOpenAICompatible(request: CompletionRequest): Promise<CompletionResponse> {
    const started = performance.now();
    const base = this.config.baseUrl.replace(/\/+$/, '');
    const url = base.endsWith('/chat/completions') ? base : `${base}/chat/completions`;
    const body: Record<string, unknown> = {
      model: this.config.model,
      messages: toOpenAIMessages(request.messages),
      temperature: request.temperature ?? this.config.temperature ?? 0.2,
    };
    const tools = normalizeOpenAITools(request.tools);
    if (tools) body.tools = tools;
    if (request.maxTokens ?? this.config.maxTokens) {
      body.max_tokens = request.maxTokens ?? this.config.maxTokens;
    }

    const res = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(this.config.apiKey ? { Authorization: `Bearer ${this.config.apiKey}` } : {}),
      },
      body: JSON.stringify(body),
      signal: request.signal,
    });
    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      throw new Error(`Provider ${this.config.name} HTTP ${res.status}: ${errText.slice(0, 400)}`);
    }
    const data = (await res.json()) as {
      model?: string;
      choices?: Array<{
        finish_reason?: string;
        message?: {
          content?: string | null;
          tool_calls?: Array<{
            id: string;
            function: { name: string; arguments: string };
          }>;
        };
      }>;
      usage?: {
        prompt_tokens?: number;
        completion_tokens?: number;
        total_tokens?: number;
        prompt_cache_hit_tokens?: number;
        prompt_tokens_details?: { cached_tokens?: number };
      };
    };

    const choice = data.choices?.[0];
    const msg = choice?.message;
    const toolCalls: ToolCallRequest[] = (msg?.tool_calls ?? []).map((tc) => {
      let parsedArgs: Record<string, unknown> = {};
      try {
        parsedArgs = JSON.parse(tc.function.arguments || '{}') as Record<string, unknown>;
      } catch {
        parsedArgs = { _raw: tc.function.arguments };
      }
      return { id: tc.id, name: tc.function.name, arguments: parsedArgs };
    });

    const promptTokens = data.usage?.prompt_tokens ?? 0;
    const completionTokens = data.usage?.completion_tokens ?? 0;
    const cachedPromptTokens =
      data.usage?.prompt_cache_hit_tokens ??
      data.usage?.prompt_tokens_details?.cached_tokens ??
      0;

    return {
      content: msg?.content ?? '',
      toolCalls,
      usage: {
        promptTokens,
        completionTokens,
        cachedPromptTokens,
        totalTokens: data.usage?.total_tokens ?? promptTokens + completionTokens,
      },
      finishReason: toolCalls.length > 0 ? 'tool_calls' : choice?.finish_reason === 'length' ? 'length' : 'stop',
      model: data.model ?? this.config.model,
      latencyMs: Math.round(performance.now() - started),
    };
  }

  private async completeAnthropic(request: CompletionRequest): Promise<CompletionResponse> {
    const started = performance.now();
    const base = this.config.baseUrl.replace(/\/+$/, '');
    const url = base.endsWith('/messages') ? base : `${base}/v1/messages`;
    const systemMsg = request.messages
      .filter((m) => m.role === 'system')
      .map((m) => m.content)
      .join('\n\n');
    const nonSystem = request.messages
      .filter((m) => m.role !== 'system')
      .map((m) => ({
        role: m.role === 'tool' ? 'user' : m.role,
        content: m.role === 'tool' ? `[Tool ${m.toolName ?? ''} result]: ${m.content}` : m.content,
      }));

    const body: Record<string, unknown> = {
      model: this.config.model,
      max_tokens: request.maxTokens ?? this.config.maxTokens ?? 4096,
      system: systemMsg || undefined,
      messages: nonSystem,
      tools: request.tools?.map((cap) => ({
        name: cap.name,
        description: cap.description,
        input_schema: cap.inputSchema,
      })),
    };

    const res = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'anthropic-version': '2023-06-01',
        ...(this.config.apiKey ? { 'x-api-key': this.config.apiKey } : {}),
      },
      body: JSON.stringify(body),
      signal: request.signal,
    });
    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      throw new Error(`Anthropic ${this.config.name} HTTP ${res.status}: ${errText.slice(0, 400)}`);
    }
    const data = (await res.json()) as {
      model?: string;
      stop_reason?: string;
      content?: Array<{ type: string; text?: string; id?: string; name?: string; input?: Record<string, unknown> }>;
      usage?: {
        input_tokens?: number;
        output_tokens?: number;
        cache_read_input_tokens?: number;
      };
    };

    const textParts: string[] = [];
    const toolCalls: ToolCallRequest[] = [];
    for (const block of data.content ?? []) {
      if (block.type === 'text' && block.text) textParts.push(block.text);
      if (block.type === 'tool_use' && block.id && block.name) {
        toolCalls.push({ id: block.id, name: block.name, arguments: block.input ?? {} });
      }
    }
    const promptTokens = data.usage?.input_tokens ?? 0;
    const completionTokens = data.usage?.output_tokens ?? 0;
    const cachedPromptTokens = data.usage?.cache_read_input_tokens ?? 0;

    return {
      content: textParts.join('\n'),
      toolCalls,
      usage: {
        promptTokens,
        completionTokens,
        cachedPromptTokens,
        totalTokens: promptTokens + completionTokens,
      },
      finishReason: toolCalls.length > 0 ? 'tool_calls' : 'stop',
      model: data.model ?? this.config.model,
      latencyMs: Math.round(performance.now() - started),
    };
  }
}

export type MockResponder = (request: CompletionRequest, callIndex: number) => CompletionResponse;

/**
 * Deterministic Mock Model Client for unit tests, fault injection, and offline demos.
 */
export class MockModelClient implements ModelClient {
  public readonly config: ProviderConfig;
  private callIndex = 0;

  constructor(
    private readonly responder: MockResponder,
    name = 'mock-deepseek-v4',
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
}

export function createModelClient(config: ProviderConfig): ModelClient {
  if (config.kind === 'mock') {
    return new MockModelClient((req) => {
      const last = req.messages[req.messages.length - 1]?.content ?? '';
      return {
        content: `[Mock Model] Completed step for: ${last.slice(0, 120)}`,
        toolCalls: [],
        usage: {
          promptTokens: 240,
          completionTokens: 64,
          cachedPromptTokens: 180,
          totalTokens: 304,
        },
        finishReason: 'stop',
        model: config.model,
        latencyMs: 12,
      };
    }, config.model);
  }
  return new HttpModelClient(config);
}
