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

export { inferModelDefaults } from '../policy.js';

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

export type CompletionPurpose = 'agent' | 'compaction' | 'verification' | 'distillation';

export interface CompletionRequest {
  purpose?: CompletionPurpose;
  /** Stable routing key for OpenAI requests sharing a prompt prefix. */
  promptCacheKey?: string;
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
  /** Only stop and tool_calls indicate a complete turn. */
  finishReason: 'stop' | 'tool_calls' | 'length' | 'context_overflow';
  /** Original provider diagnostic for a filtered or otherwise incomplete response. */
  providerFinishReason?: string;
  model: string;
  latencyMs: number;
}

export interface ModelClient {
  readonly config: ProviderConfig;
  complete(request: CompletionRequest): Promise<CompletionResponse>;
  streamComplete?(request: CompletionRequest, callbacks: StreamCallbacks): Promise<CompletionResponse>;
}
