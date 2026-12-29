import type { A2AAgentCard, A2APeerRecord, A2ATaskSummary } from '@harness/protocol';

export * from './types.js';
export * from './client.js';
export * from './streaming.js';
export * from './transport.js';
export const A2A_PACKAGE_VERSION = '2.0.0';

export interface A2ABridgeService {
  getLocalAgentCard(baseUrl: string): A2AAgentCard;
  listPeers(): A2APeerRecord[];
  discoverPeer(agentCardUrl: string, token?: string): Promise<A2AAgentCard>;
  delegateTask(peerId: string, prompt: string, sessionId?: string): Promise<A2ATaskSummary>;
}

export function agentCard(baseUrl: string) {
  return {
    name: 'O-Agent', description: 'Run a budgeted task in an isolated workspace',
    protocolVersion: '0.3.0', preferredTransport: 'JSONRPC',
    url: new URL('/api/v2/a2a/rpc', baseUrl).href, version: A2A_PACKAGE_VERSION,
    capabilities: { streaming: true, pushNotifications: false },
    authentication: { schemes: ['Bearer'] },
    securitySchemes: { bearer: { type: 'http', scheme: 'bearer' } }, security: [{ bearer: [] }],
    defaultInputModes: ['text/plain'], defaultOutputModes: ['text/plain', 'application/json'],
    skills: [{ id: 'task', name: 'O-Agent task', description: 'Stream a verified text and data response or resume a pending question or approval', tags: ['agent'] }],
  };
}
