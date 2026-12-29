import type { CompletionRequest, CompletionResponse, ModelClient, ProviderConfig, StreamCallbacks } from './types.js';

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
