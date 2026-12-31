import { nativeCompletion } from './native.js';
import { completeAnthropic } from './adapters/anthropic.js';
import { probeCapabilities as runProbe } from './adapters/capability-probe.js';
import { MockModelClient } from './adapters/mock.js';
import { completeChat } from './adapters/openai-chat.js';
import { completeResponses } from './adapters/openai-responses.js';
import { transportAttempts, fetchWithRetry } from './adapters/retry-policy.js';
import type {
  CompletionRequest, CompletionResponse, ModelClient, ProviderConfig, StreamCallbacks,
} from './adapters/types.js';

export * from './adapters/types.js';
export { MockModelClient, type MockResponder } from './adapters/mock.js';
export { fetchProviderModels } from './adapters/local-discovery.js';

export class HttpModelClient implements ModelClient {
  constructor(public readonly config: ProviderConfig) {}

  complete(request: CompletionRequest): Promise<CompletionResponse> {
    return this.dispatch(request);
  }

  streamComplete(request: CompletionRequest, callbacks: StreamCallbacks): Promise<CompletionResponse> {
    return this.dispatch(request, callbacks);
  }

  private dispatch(request: CompletionRequest, callbacks?: StreamCallbacks) {
    const { kind, baseUrl } = this.config;
    if (kind === 'ollama' || (kind === 'gemini' && !/\/openai\/?$/.test(baseUrl))) {
      return nativeCompletion(this.config, request, (url, init, signal) =>
        fetchWithRetry(url, init, signal, transportAttempts(request.purpose)), callbacks);
    }
    if (kind === 'anthropic') return completeAnthropic(this.config, request, callbacks);
    if (/\/responses\/*$/.test(baseUrl)) return completeResponses(this.config, request, callbacks);
    return completeChat(this.config, request, callbacks);
  }
}

export function probeCapabilities(client: ModelClient, options?: { probeVision?: boolean; signal?: AbortSignal }) {
  // Only the isolated synthetic image request may override the saved vision policy.
  if (!options?.probeVision) return runProbe(client, undefined, options?.signal);
  const visionClient = client instanceof HttpModelClient
    ? new HttpModelClient({ ...client.config, supportsVision: true })
    : client;
  return runProbe(client, visionClient, options.signal);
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
