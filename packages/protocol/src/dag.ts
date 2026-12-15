import type { EffectClass } from './capability.js';

export type DAGNodeStatus =
  | 'pending'
  | 'ready'
  | 'running'
  | 'verifying'
  | 'succeeded'
  | 'failed'
  | 'invalidated'
  | 'rolled_back'
  | 'superseded'
  | 'blocked_approval'
  | 'waiting_local_node';

export type DAGEdgeKind = 'data' | 'control' | 'verification';

export interface DAGEdge {
  from: string;
  to: string;
  kind: DAGEdgeKind;
  artifactKey?: string;
}

export interface AssertionRule {
  id: string;
  kind: 'json_schema' | 'non_empty' | 'file_exists' | 'regex_match' | 'custom_expr';
  target: string;
  expected?: unknown;
  description: string;
}

export interface AntiConstraint {
  id: string;
  sourceNodeId: string;
  failureClass: FailureClass;
  summary: string;
  forbiddenPattern: string;
  createdAt: string;
}

export interface DAGNode {
  id: string;
  logicalId: string;
  revision: number;
  title: string;
  goal: string;
  toolName?: string;
  toolArgs?: Record<string, unknown>;
  allowedCapabilities: string[];
  effectClass: EffectClass;
  inputRefs: string[];
  expectedOutputKeys: string[];
  preAssertions: AssertionRule[];
  postVerifiers: AssertionRule[];
  antiConstraints: AntiConstraint[];
  status: DAGNodeStatus;
  output?: Record<string, unknown>;
  outputDigest?: string;
  checkpointId?: string;
  failureClass?: FailureClass;
  failureReason?: string;
  retryCount: number;
  maxRetries: number;
  supersededBy?: string;
  branchId: string;
  prefixHash?: string;
  startedAt?: string;
  completedAt?: string;
}

export interface DAGGraph {
  id: string;
  taskId: string;
  title: string;
  rootGoal: string;
  branchId: string;
  nodes: Record<string, DAGNode>;
  edges: DAGEdge[];
  checkpoints: Record<string, NodeCheckpoint>;
  effects: EffectRecord[];
  antiConstraints: AntiConstraint[];
  compiledFromWikiId?: string;
  capabilityEpoch: number;
  generationDigest: string;
  status: 'planning' | 'running' | 'paused' | 'succeeded' | 'failed' | 'needs_reconciliation';
  createdAt: string;
  updatedAt: string;
}

export interface CompensationSpec {
  kind: 'fs_restore' | 'git_reset' | 'tool_undo' | 'custom';
  targetPath?: string;
  previousContentBase64?: string | null;
  previousDigest?: string | null;
  undoToolName?: string;
  undoArgs?: Record<string, unknown>;
}

export type EffectStatus =
  | 'pending'
  | 'applied'
  | 'compensated'
  | 'compensation_failed'
  | 'confirmed_applied'
  | 'confirmed_not_applied'
  | 'unknown';

export interface EffectRecord {
  id: string;
  taskId: string;
  nodeId: string;
  toolCallId: string;
  toolName: string;
  effectClass: EffectClass;
  idempotencyKey: string;
  summary: string;
  compensation?: CompensationSpec;
  status: EffectStatus;
  digest: string;
  createdAt: string;
  updatedAt: string;
}

export interface NodeCheckpoint {
  id: string;
  taskId: string;
  nodeId: string;
  workspaceTreeHash: string;
  workspaceSnapshot: Record<string, string>;
  artifactRefs: string[];
  capabilityEpoch: number;
  generationDigest: string;
  wikiCommit: string;
  contextPrefixHash: string;
  effectLogOffset: number;
  createdAt: string;
}

export type FailureClass =
  | 'transient_tool'
  | 'param_or_prompt'
  | 'local_compensatable'
  | 'upstream_pollution'
  | 'unknown_external_effect'
  | 'capability_gap';

export type RecoveryAction =
  | 'retry'
  | 'node_rewrite'
  | 'local_undo'
  | 'parent_rollback'
  | 'branch_spawn'
  | 'human_reconcile'
  | 'bootstrap_capability';

export interface RecoveryPlan {
  failedNodeId: string;
  failureClass: FailureClass;
  action: RecoveryAction;
  invalidatedNodeIds: string[];
  preservedSucceededNodeIds: string[];
  targetCheckpointId?: string;
  compensatedEffectIds: string[];
  blockedIrreversibleEffectIds: string[];
  newNodeId?: string;
  newBranchId?: string;
  antiConstraint?: AntiConstraint;
  reason: string;
  timestamp: string;
}
