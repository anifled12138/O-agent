import type { CapabilityContract } from '@harness/protocol';
import type { ModelClient } from './types.js';
import { ProviderHttpError } from './retry-policy.js';

async function probeImageInput(visionClient: ModelClient, signal?: AbortSignal) {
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
      signal,
    });
    if (result.finishReason !== 'stop' || !result.content.trim()) throw new Error('Incomplete vision probe');
    return true;
  } catch (error) {
    if (error instanceof ProviderHttpError && !error.isContextOverflow && (error.status === 400 || error.status === 422)) return false;
    throw error;
  }
}

// Deliberately never register or dispatch the synthetic tool. No workspace data is sent.
// Cache, reasoning and latency observations refer to the tool request only.
export async function probeCapabilities(client: ModelClient, visionClient?: ModelClient, signal?: AbortSignal) {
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
    tools:[probe], signal,
  });
  if (!result.toolCalls.length && !result.content.trim() && result.finishReason !== 'length') {
    throw new Error('Empty capability probe response');
  }
  const cachedPromptTokens = result.usage?.cachedPromptTokens ?? 0;
  return {
    toolCall:result.toolCalls.some(c=>c.name===probe.name && c.arguments.code === 'OK42'),
    reasoningReturned:Boolean(result.reasoning?.trim()),
    ...(visionClient ? { visionSupported: await probeImageInput(visionClient, signal) } : {}),
    promptCacheObserved: cachedPromptTokens > 0,
    cachedPromptTokens,
    truncated:result.finishReason === 'length',
    latencyMs:result.latencyMs,
  };
}
