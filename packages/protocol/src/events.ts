export type EventKind =
  | 'task.created'
  | 'task.completed'
  | 'task.budget_exhausted'
  | 'task.interrupted'
  | 'task.needs_reconciliation'
  | 'task.cancelled'
  | 'task.verifying'
  | 'task.failed'
  | 'task.paused'
  | 'run.steered'
  | 'run.step_started'
  | 'run.step_ended'
  | 'run.hook_failed'
  | 'run.hook_decision'
  | 'run.status_changed'
  | 'run.step_reviewed'
  | 'run.guidance'
  | 'context.observation_masked'
  | 'context.compacted'
  | 'turn.continuation'
  | 'verification.completed'
  | 'dag.planned'
  | 'dag.node_started'
  | 'dag.node_completed'
  | 'dag.node_failed'
  | 'dag.node_retried'
  | 'dag.node_cancelled'
  | 'dag.completed'
  | 'dag.failed'
  | 'dag.cancelled'
  | 'dag.node.state'
  | 'dag.node.checkpoint'
  | 'dag.recovery.applied'
  | 'dag.branch.spawned'
  | 'turn.started'
  | 'turn.model.response'
  | 'turn.tool.called'
  | 'turn.tool.result'
  | 'turn.completed'
  | 'effect.recorded'
  | 'effect.compensated'
  | 'effect.reconciled'
  | 'approval.requested'
  | 'approval.resolved'
  | 'capability.forged'
  | 'capability.replayed'
  | 'capability.promoted'
  | 'capability.hotswapped'
  | 'capability.rolled_back'
  | 'capability.disposed'
  | 'wiki.reviewed'
  | 'wiki.candidate.created'
  | 'wiki.merged'
  | 'wiki.sop.compiled'
  | 'eval.started'
  | 'eval.trial.completed'
  | 'eval.completed'
  | 'sync.handoff.exported'
  | 'sync.handoff.imported'
  | 'sync.remote.command';

export interface EventEnvelope<T = Record<string, unknown>> {
  id: string;
  taskId: string;
  parentEventId: string | null;
  nodeId?: string;
  seq: number;
  timestamp: string;
  originRuntimeId: string;
  kind: EventKind;
  payload: T;
  /** Chained hash anchoring KV prefix cache stability across tree branches */
  prefixHash: string;
  /** Content-addressed digest of the event record */
  digest: string;
}

export interface MessageAttachment {
  id: string;
  name: string;
  mimeType: string;
  size: number;
  kind: 'image' | 'file';
  relPath: string;
  dataUrl?: string;
}

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string;
  reasoning?: string;
  attachments?: MessageAttachment[];
  toolCallId?: string;
  toolName?: string;
  toolCalls?: ToolCallRequest[];
  providerMetadata?: Record<string, unknown>;
}

export interface ToolCallRequest {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
  providerMetadata?: Record<string, unknown>;
}

export interface ModelUsage {
  promptTokens: number;
  completionTokens: number;
  cachedPromptTokens: number;
  totalTokens: number;
  cacheCreationPromptTokens?: number;
  reasoningTokens?: number;
  estimated?: boolean;
}
