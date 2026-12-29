import type { ModelPolicy } from '../policy.js';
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
  /** OpenAI endpoints default to Chat Completions. Use a full /responses URL for the Responses API. */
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
