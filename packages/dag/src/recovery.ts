import { graphWorkspace, fileDependencies } from './history.js';
import {
  newId,
  type AntiConstraint,
  type DAGGraph,
  type DAGNode,
  type EffectRecord,
  type FailureClass,
  type RecoveryPlan,
} from '@harness/protocol';

/**
 * Computes the Minimal Invalidation Closure C(u) in the ReAct-DAG.
 * Given a failing root node u, returns every downstream node transitively reachable via
 * data/control/verification edges, while identifying all independent succeeded nodes
 * that can be 100% preserved without re-execution!
 */
export function computeMinimalInvalidationClosure(
  graph: DAGGraph,
  rootNodeId: string,
): {
  invalidatedNodeIds: string[];
  preservedSucceededNodeIds: string[];
} {
  const adjacency = new Map<string, string[]>();
  for (const edge of graph.edges) {
    const list = adjacency.get(edge.from) ?? [];
    list.push(edge.to);
    adjacency.set(edge.from, list);
  }

  for (const [to, parents] of fileDependencies(graphWorkspace(graph).history)) {
    for (const from of parents) adjacency.set(from, [...(adjacency.get(from) ?? []), to]);
  }
  const visited = new Set<string>();
  const queue: string[] = [rootNodeId];
  visited.add(rootNodeId);

  while (queue.length > 0) {
    const curr = queue.shift()!;
    for (const next of adjacency.get(curr) ?? []) {
      if (!visited.has(next)) {
        visited.add(next);
        queue.push(next);
      }
    }
  }

  const invalidatedNodeIds = Array.from(visited);
  const preservedSucceededNodeIds = Object.values(graph.nodes)
    .filter((n) => n.status === 'succeeded' && !visited.has(n.id))
    .map((n) => n.id);

  return { invalidatedNodeIds, preservedSucceededNodeIds };
}

/**
 * Deterministic failure classifier driving surgical recovery selection.
 */
export function classifyFailure(params: {
  errorMessage: string;
  node: DAGNode;
  nodeEffects: EffectRecord[];
}): FailureClass {
  const msg = params.errorMessage.toLowerCase();
  if (
    msg.includes('unknown_external_effect') ||
    msg.includes('workspace conflict') ||
    msg.includes('incomplete step evidence')
  )
    return 'unknown_external_effect';

  if (
    params.nodeEffects.some(
      (e) => e.effectClass === 'irreversible' && (e.status === 'pending' || e.status === 'unknown'),
    )
  ) {
    return 'unknown_external_effect';
  }
  if (
    msg.includes('capability_gap') ||
    msg.includes('not found in pinned epoch') ||
    msg.includes('unsupported format') ||
    msg.includes('missing tool')
  ) {
    return 'capability_gap';
  }
  if (
    /\b(?:timeout|timed\s+out|etimedout|econnreset|econnrefused|econnaborted|eai_again|epipe)\b/.test(msg) ||
    /\b(?:socket\s+hang\s+up|fetch\s+failed|stream\s+interrupted|interrupted\b.*?\bstream)\b/.test(msg) ||
    /\b(?:rate[_ -]limit|bad[_ -]gateway|service[_ -]unavailable|overloaded)\b/.test(msg) ||
    /\b(?:http|status|code)\s*(?:[:=]\s*)?(?:408|429|502|503|504)\b/.test(msg) ||
    // Preserve standalone legacy statuses without matching digits inside IDs.
    /\b(?:429|503)\b/.test(msg)
  ) {
    return 'transient_tool';
  }
  if (
    msg.includes('upstream') ||
    msg.includes('corrupted input') ||
    msg.includes('precondition') ||
    msg.includes('dependency mismatch')
  ) {
    return 'upstream_pollution';
  }
  if (params.nodeEffects.some((e) => e.effectClass === 'compensatable' && e.status === 'applied')) {
    return 'local_compensatable';
  }
  return 'param_or_prompt';
}

/**
 * Finds the nearest stable upstream parent Checkpoint for rollback / branch spawning.
 */
export function findNearestParentCheckpoint(
  graph: DAGGraph,
  nodeId: string,
): { parentNodeId: string; checkpointId: string } | null {
  const incoming = new Map<string, string[]>();
  for (const edge of graph.edges) {
    const parents = incoming.get(edge.to) ?? [];
    parents.push(edge.from);
    incoming.set(edge.to, parents);
  }
  const visited = new Set([nodeId]);
  const queue = [nodeId];
  for (const current of queue) {
    for (const id of incoming.get(current) ?? []) {
      if (visited.has(id)) continue;
      visited.add(id);
      const parent = graph.nodes[id];
      if (parent?.status === 'succeeded' && parent.checkpointId &&
          graph.checkpoints[parent.checkpointId]?.nodeId === id)
        return { parentNodeId: id, checkpointId: parent.checkpointId };
      queue.push(id);
    }
  }
  return null;
}

/**
 * Generates a structured surgical RecoveryPlan based on failure class,
 * effect safety protocol, and minimal invalidation closure.
 */
export function buildRecoveryPlan(params: {
  graph: DAGGraph;
  failedNodeId: string;
  failureClass: FailureClass;
  reason: string;
}): RecoveryPlan {
  const { graph, failedNodeId, failureClass, reason } = params;
  const node = graph.nodes[failedNodeId];
  const timestamp = new Date().toISOString();

  // If upstream pollution, roll back from immediate upstream parent if available
  const parentInfo = findNearestParentCheckpoint(graph, failedNodeId);
  const closureRoot =
    failureClass === 'upstream_pollution' && parentInfo ? parentInfo.parentNodeId : failedNodeId;

  const { invalidatedNodeIds, preservedSucceededNodeIds } = computeMinimalInvalidationClosure(
    graph,
    closureRoot,
  );
  const invalidatedSet = new Set(invalidatedNodeIds);

  // Safety gate: check for irreversible or unknown effects inside the invalidated subgraph
  const impactedEffects = graph.effects.filter((e) => invalidatedSet.has(e.nodeId));
  const blockedIrreversibleEffectIds = impactedEffects
    .filter((e) => e.effectClass === 'irreversible' && e.status !== 'confirmed_not_applied')
    .map((e) => e.id);

  if (failureClass === 'unknown_external_effect' || blockedIrreversibleEffectIds.length > 0) {
    return {
      failedNodeId,
      failureClass: 'unknown_external_effect',
      action: 'human_reconcile',
      invalidatedNodeIds,
      preservedSucceededNodeIds,
      compensatedEffectIds: [],
      blockedIrreversibleEffectIds,
      reason: `Irreversible or unknown external effect detected; automatic replay prohibited (${reason})`,
      timestamp,
    };
  }

  const compensatableEffectIds = impactedEffects
    .filter((e) => e.effectClass === 'compensatable' && e.status === 'applied')
    .reverse()
    .map((e) => e.id);

  const antiConstraint: AntiConstraint = {
    id: newId('anti'),
    sourceNodeId: failedNodeId,
    failureClass,
    summary: `Avoid repeating failure on "${node.title}": ${reason}`,
    forbiddenPattern: `${node.toolName ?? 'planner'}:${reason}`,
    createdAt: timestamp,
  };

  if (failureClass === 'transient_tool' && node.retryCount < node.maxRetries) {
    return {
      failedNodeId,
      failureClass,
      action: 'retry',
      invalidatedNodeIds: [failedNodeId],
      preservedSucceededNodeIds,
      compensatedEffectIds: [],
      blockedIrreversibleEffectIds: [],
      reason: `Transient tool error (${node.retryCount + 1}/${node.maxRetries}): ${reason}`,
      timestamp,
    };
  }

  if (failureClass === 'capability_gap') {
    return {
      failedNodeId,
      failureClass,
      action: 'bootstrap_capability',
      invalidatedNodeIds,
      preservedSucceededNodeIds,
      compensatedEffectIds: compensatableEffectIds,
      blockedIrreversibleEffectIds: [],
      antiConstraint,
      reason: `Capability gap detected; trigger 3-tier bootstrap then rewrite node (${reason})`,
      timestamp,
    };
  }

  if (failureClass === 'local_compensatable') {
    return {
      failedNodeId,
      failureClass,
      action: 'local_undo',
      invalidatedNodeIds,
      preservedSucceededNodeIds,
      compensatedEffectIds: compensatableEffectIds,
      blockedIrreversibleEffectIds: [],
      newNodeId: newId('node'),
      antiConstraint,
      reason: `Reverse ${compensatableEffectIds.length} compensatable effect(s) and rewrite node (${reason})`,
      timestamp,
    };
  }

  if (failureClass === 'upstream_pollution' || node.retryCount >= node.maxRetries) {
    return {
      failedNodeId,
      failureClass,
      action: parentInfo ? 'branch_spawn' : 'parent_rollback',
      invalidatedNodeIds,
      preservedSucceededNodeIds,
      targetCheckpointId: parentInfo?.checkpointId,
      compensatedEffectIds: compensatableEffectIds,
      blockedIrreversibleEffectIds: [],
      newNodeId: newId('node'),
      newBranchId: newId('br'),
      antiConstraint,
      reason: `Spawn recovery branch from checkpoint ${parentInfo?.checkpointId ?? 'initial'} with negative constraint (${reason})`,
      timestamp,
    };
  }

  return {
    failedNodeId,
    failureClass,
    action: 'node_rewrite',
    invalidatedNodeIds,
    preservedSucceededNodeIds,
    compensatedEffectIds: compensatableEffectIds,
    blockedIrreversibleEffectIds: [],
    newNodeId: newId('node'),
    antiConstraint,
    reason: `Rewrite node revision ${node.revision + 1} with negative constraint (${reason})`,
    timestamp,
  };
}
