import { Microkernel } from '@harness/kernel';
import type { EffectRecord } from '@harness/protocol';
import { describe, expect, it } from 'vitest';
import { ReActDagEngine } from '../src/engine.js';
import { buildRecoveryPlan, classifyFailure } from '../src/recovery.js';

function fixture() {
  const graph = new ReActDagEngine(new Microkernel('recovery')).createGraph({
    taskId: 'task', title: 'Recovery', rootGoal: 'Fetch data',
    nodes: [
      { id: 'parent', title: 'Prepare', goal: 'Prepare request', status: 'succeeded' },
      { id: 'request', title: 'Request', goal: 'Fetch data', status: 'failed' },
    ],
    edges: [{ from: 'parent', to: 'request', kind: 'data' }],
  });
  const node = graph.nodes.request;
  function recover(errorMessage: string) {
    const failureClass = classifyFailure({ errorMessage, node, nodeEffects: graph.effects });
    const plan = buildRecoveryPlan({ graph, failedNodeId: node.id, failureClass, reason: errorMessage });
    return { failureClass, plan };
  }
  return { graph, node, recover };
}

function effect(effectClass: EffectRecord['effectClass'], status: EffectRecord['status']): EffectRecord {
  const now = new Date().toISOString();
  return {
    id: 'effect', taskId: 'task', nodeId: 'request', toolCallId: 'call', toolName: 'request',
    idempotencyKey: 'key', summary: 'Request', digest: 'digest', createdAt: now, updatedAt: now,
    effectClass, status,
  };
}

describe('V25 DAG transient recovery', () => {
  it.each([
    'timeout', 'request timed out', 'ETIMEDOUT', 'ECONNRESET', 'ECONNREFUSED', 'ECONNABORTED',
    'EAI_AGAIN', 'EPIPE', 'socket hang up', 'fetch failed', 'stream interrupted',
    'Interrupted OpenAI stream', 'HTTP 408', 'upstream HTTP 502', 'HTTP 504', 'status: 502',
    'code=504', '429', '503', 'rate limit', 'rate_limit', 'rate-limit', 'bad_gateway',
    'service_unavailable', 'overloaded',
  ])('retries %s until exhausted, then uses the available checkpoint', (message) => {
    const { graph, node, recover } = fixture();
    node.retryCount = node.maxRetries - 1;
    expect(recover(message)).toMatchObject({
      failureClass: 'transient_tool', plan: { action: 'retry', invalidatedNodeIds: [node.id] },
    });

    node.retryCount = node.maxRetries;
    expect(recover(message).plan.action).toBe('parent_rollback');
    graph.nodes.parent.checkpointId = 'checkpoint';
    graph.checkpoints.checkpoint = {
      id: 'checkpoint', taskId: graph.taskId, nodeId: 'parent', workspaceTreeHash: 'tree',
      workspaceSnapshot: {}, artifactRefs: [], capabilityEpoch: 0, generationDigest: 'generation',
      wikiCommit: 'wiki', contextPrefixHash: 'prefix', effectLogOffset: 0, createdAt: new Date().toISOString(),
    };
    expect(recover(message).plan).toMatchObject({
      action: 'branch_spawn', targetCheckpointId: 'checkpoint',
    });
  });

  for (const status of ['pending', 'unknown'] as const) {
    it.each(['timeout', 'HTTP 502'])('blocks replay of a ' + status + ' irreversible effect on %s', (message) => {
      const { graph, node, recover } = fixture();
      node.effectClass = 'irreversible';
      graph.effects.push(effect('irreversible', status));
      expect(recover(message)).toMatchObject({
        failureClass: 'unknown_external_effect',
        plan: { action: 'human_reconcile', blockedIrreversibleEffectIds: ['effect'] },
      });
    });
  }

  it('preserves precedence when failure signals overlap', () => {
    const { graph, recover } = fixture();
    graph.effects.push(effect('compensatable', 'applied'));
    expect(recover('unknown_external_effect missing tool timeout')).toMatchObject({
      failureClass: 'unknown_external_effect', plan: { action: 'human_reconcile' },
    });
    expect(recover('missing tool HTTP 502').failureClass).toBe('capability_gap');
    expect(recover('upstream HTTP 502').failureClass).toBe('transient_tool');
    expect(recover('upstream corruption').failureClass).toBe('upstream_pollution');
    expect(recover('syntax error').failureClass).toBe('local_compensatable');
  });

  it.each([
    'line 502 syntax error', 'exit code 1', 'ID 504', 'line 408', 'HTTP 5020', 'id429', '15034',
  ])('rewrites without retrying %s', (message) => {
    expect(fixture().recover(message)).toMatchObject({
      failureClass: 'param_or_prompt', plan: { action: 'node_rewrite' },
    });
  });
});
