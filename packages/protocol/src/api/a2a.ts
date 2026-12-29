/**
 * Track 6 (A2A Standard Protocol + Full MCP Ecosystem) <-> Track 1 (Frontend) API contract.
 */

export interface A2AAgentSkill {
  id: string;
  name: string;
  description: string;
  tags?: string[];
}

export interface A2AAgentCard {
  name: string;
  description: string;
  url: string;
  version: string;
  capabilities: {
    streaming: boolean;
    pushNotifications?: boolean;
    stateTransitionHistory?: boolean;
  };
  authentication?: {
    schemes: string[];
  };
  defaultInputModes: string[];
  defaultOutputModes: string[];
  skills: A2AAgentSkill[];
}

export interface A2APeerRecord {
  id: string;
  name: string;
  agentCardUrl: string;
  enabled: boolean;
  hasAuthToken: boolean;
  status: 'connected' | 'disconnected' | 'error';
  lastError?: string;
  card?: A2AAgentCard;
  updatedAt: string;
}

export type A2ATaskState =
  | 'submitted'
  | 'working'
  | 'input-required'
  | 'completed'
  | 'failed'
  | 'canceled';

export interface A2ATaskSummary {
  id: string;
  peerId?: string;
  direction: 'inbound' | 'outbound';
  sessionId?: string;
  state: A2ATaskState;
  prompt: string;
  outputSummary?: string;
  error?: string;
  createdAt: string;
  updatedAt: string;
}

export interface McpResourceView {
  serverId: string;
  uri: string;
  name: string;
  description?: string;
  mimeType?: string;
}

export interface McpPromptView {
  serverId: string;
  name: string;
  description?: string;
  arguments?: Array<{ name: string; description?: string; required?: boolean }>;
}
