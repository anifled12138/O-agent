import type {
  A2AAgentCard,
  A2APeerRecord,
  A2ATaskSummary,
} from '@harness/protocol';

export const A2A_PACKAGE_VERSION = '2.0.0';

/**
 * Standard Agent-to-Agent (A2A) client & server contract owned by Track 6.
 */
export interface A2ABridgeService {
  getLocalAgentCard(baseUrl: string): A2AAgentCard;
  listPeers(): A2APeerRecord[];
  discoverPeer(agentCardUrl: string): Promise<A2AAgentCard>;
  delegateTask(peerId: string, prompt: string, sessionId?: string): Promise<A2ATaskSummary>;
}
