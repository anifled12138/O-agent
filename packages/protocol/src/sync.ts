import type { CapabilityContract } from './capability.js';
import type { DAGGraph, EffectRecord } from './dag.js';
import type { EventEnvelope } from './events.js';

export interface RuntimeNodeInfo {
  sessionTransfer?: boolean;
  sessionContext?: boolean;
  nodeId: string;
  name: string;
  kind: 'cloud' | 'local';
  os: string;
  arch: string;
  status: 'online' | 'offline' | 'busy';
  workspaceRoot: string;
  activeTaskIds: string[];
  capabilityEpoch: number;
  lastHeartbeatAt: string;
}

export interface EffectReconciliationDecision {
  effectId: string;
  toolCallId: string;
  decision: 'confirmed_applied' | 'confirmed_not_applied' | 'unknown';
  note?: string;
}

export interface HandoffBundle {
  handoffId: string;
  logicalTaskId: string;
  sourceSegmentId: string;
  targetSegmentId: string;
  segmentIndex: number;
  sourceNodeId: string;
  targetNodeId: string;
  fromCheckpointId: string | null;
  eventDelta: EventEnvelope[];
  dagSnapshot: DAGGraph;
  workspaceFiles: Record<string, string>;
  workspaceTreeHash: string;
  portableCapabilities: CapabilityContract[];
  droppedLocalCapabilities: string[];
  pendingEffectsForReconciliation: EffectRecord[];
  reconciliationDecisions?: EffectReconciliationDecision[];
  prefixHash: string;
  createdAt: string;
  bundleDigest: string;
}

export type WsControlMessage =
  | { type: 'node.register'; token: string; node: RuntimeNodeInfo }
  | { type: 'node.registered'; ok: boolean; error?: string; cloudNode?: RuntimeNodeInfo }
  | { type: 'node.heartbeat'; nodeId: string; activeTaskIds: string[]; capabilityEpoch: number; timestamp: string }
  | { type: 'remote.dispatch_task'; requestId: string; taskId: string; goal: string; options?: Record<string, unknown> }
  | {
      type: 'remote.exec_tool';
      requestId: string;
      sessionId: string;
      toolName: string;
      args: Record<string, unknown>;
      workspaceDir?: string;
    }
  | {
      type: 'remote.fs_list';
      requestId: string;
      workspaceDir?: string;
    }
  | {
      type: 'remote.fs_read';
      requestId: string;
      relPath: string;
      workspaceDir?: string;
    }
  | {
      type: 'remote.list_sessions';
      requestId: string;
    }
  | {
      type: 'remote.verify_files';
      requestId: string;
      workspaceDir: string;
      modifiedFiles: string[];
      deletedFiles: string[];
      expectedDigests: [string, string][];
    }
  | {
      type: 'remote.session_context';
      requestId: string;
      sessionId: string;
    }
  | {
      type: 'remote.export_session';
      requestId: string;
      sessionId: string;
    }
  | { type: 'remote.control_action'; requestId: string; taskId: string; action: 'pause' | 'resume' | 'cancel' | 'rewrite_node' | 'rollback_node' | 'approve_effect'; payload?: Record<string, unknown> }
  | { type: 'remote.ack'; requestId: string; ok: boolean; result?: unknown; error?: string }
  | { type: 'stream.event'; event: EventEnvelope }
  | { type: 'handoff.request_export'; requestId: string; taskId: string; targetNodeId: string }
  | { type: 'handoff.bundle'; requestId: string; bundle: HandoffBundle };
