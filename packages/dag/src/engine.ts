import { graphWorkspace, recordStep, revertSteps } from './history.js';
import { workspaceCAS } from './cas.js';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import {
  computeDigest,
  DEFAULT_FULL_ABLATION,
  newId,
  type AblationFlags,
  type AssertionRule,
  type DAGEdge,
  type DAGGraph,
  type DAGNode,
  type EffectRecord,
  type NodeCheckpoint,
  type RecoveryPlan,
} from '@harness/protocol';
import type { Microkernel } from '@harness/kernel';
import type { ModelClient } from '@harness/provider';
import { captureWorkspaceSnapshot, compensateEffect } from './checkpoint.js';
import { buildRecoveryPlan, classifyFailure } from './recovery.js';

export interface NodeRewriteCallback {
  (params: { graph: DAGGraph; failedNode: DAGNode; plan: RecoveryPlan }): Promise<{
    goal?: string;
    toolName?: string;
    toolArgs?: Record<string, unknown>;
  } | null>;
}

export interface DagRunOptions {
  authorize?: import('@harness/kernel').CapabilityExecutionContext['authorize'];
  workspaceDir: string;
  ablation?: Partial<AblationFlags>;
  maxParallelNodes?: number;
  generationDigest?: string;
  wikiCommit?: string;
  onRewriteNode?: NodeRewriteCallback;
  onCapabilityGap?: (params: { graph: DAGGraph; node: DAGNode; reason: string }) => Promise<string | null>;
  autoApproveIrreversible?: boolean;
}

export interface DagRunMetrics {
  stepsExecuted: number;
  repeatedSteps: number;
  preservedStepsAfterFault: number;
  recoveriesApplied: number;
  totalTokens: number;
  cachedTokens: number;
  checkpointsCommitted: number;
  checkpointOverheadMs: number;
  durationMs: number;
}

async function runAssertion(
  rule: AssertionRule,
  output: Record<string, unknown>,
  workspaceDir: string,
): Promise<{ ok: boolean; reason?: string }> {
  if (rule.kind === 'non_empty') {
    const val = output[rule.target];
    const ok = val !== undefined && val !== null && String(val).trim().length > 0;
    return ok
      ? { ok: true }
      : { ok: false, reason: `Assertion "${rule.description}" failed: ${rule.target} is empty` };
  }
  if (rule.kind === 'file_exists') {
    const targetPath = path.resolve(workspaceDir, rule.target);
    try {
      await fs.access(targetPath);
      return { ok: true };
    } catch {
      return { ok: false, reason: `Assertion "${rule.description}" failed: file "${rule.target}" missing` };
    }
  }
  if (rule.kind === 'regex_match') {
    const val = String(output[rule.target] ?? JSON.stringify(output));
    const re = new RegExp(String(rule.expected ?? ''));
    return re.test(val)
      ? { ok: true }
      : {
          ok: false,
          reason: `Assertion "${rule.description}" failed: regex ${String(rule.expected)} not matched`,
        };
  }
  return { ok: true };
}

/**
 * ReAct-DAG Execution & Surgical Recovery Engine.
 * - Parallel execution of conflict-free ready nodes
 * - Per-node TurnLease pinning capability epoch
 * - Post-verification + CAS Checkpoint commitment
 * - 4-level Effect Protocol + Minimal Invalidation Closure local recovery
 */
export class ReActDagEngine {
  private readonly approved = new WeakSet<DAGNode>();
  constructor(
    private readonly kernel: Microkernel,
    private readonly model?: ModelClient,
  ) {}

  createGraph(params: {
    taskId: string;
    title: string;
    rootGoal: string;
    nodes: Array<Pick<DAGNode, 'id' | 'title' | 'goal'> & Partial<Omit<DAGNode, 'id' | 'title' | 'goal'>>>;
    edges: DAGEdge[];
    compiledFromWikiId?: string;
    generationDigest?: string;
  }): DAGGraph {
    const now = new Date().toISOString();
    const branchId = newId('br');
    const nodeMap: Record<string, DAGNode> = {};
    for (const n of params.nodes) {
      nodeMap[n.id] = {
        id: n.id,
        logicalId: n.logicalId ?? n.id,
        revision: n.revision ?? 1,
        title: n.title,
        goal: n.goal,
        toolName: n.toolName,
        toolArgs: n.toolArgs,
        allowedCapabilities: n.allowedCapabilities ?? [],
        effectClass: n.effectClass ?? 'read_only',
        inputRefs: n.inputRefs ?? [],
        expectedOutputKeys: n.expectedOutputKeys ?? [],
        preAssertions: n.preAssertions ?? [],
        postVerifiers: n.postVerifiers ?? [],
        antiConstraints: n.antiConstraints ?? [],
        status: n.status ?? 'pending',
        retryCount: n.retryCount ?? 0,
        maxRetries: n.maxRetries ?? 2,
        branchId: n.branchId ?? branchId,
      };
    }

    const graph: DAGGraph = {
      id: newId('dag'),
      taskId: params.taskId,
      title: params.title,
      rootGoal: params.rootGoal,
      branchId,
      nodes: nodeMap,
      edges: [...params.edges],
      checkpoints: {},
      effects: [],
      antiConstraints: [],
      compiledFromWikiId: params.compiledFromWikiId,
      capabilityEpoch: this.kernel.currentEpoch,
      generationDigest: params.generationDigest ?? 'gen:v2-default',
      status: 'planning',
      createdAt: now,
      updatedAt: now,
    };

    this.recomputeReadyNodes(graph);
    this.kernel.events.append({
      taskId: graph.taskId,
      kind: 'dag.planned',
      payload: {
        dagId: graph.id,
        nodeCount: Object.keys(graph.nodes).length,
        edgeCount: graph.edges.length,
        compiledFromWikiId: graph.compiledFromWikiId,
      },
    });
    return graph;
  }

  recomputeReadyNodes(graph: DAGGraph): string[] {
    const newlyReady: string[] = [];
    for (const node of Object.values(graph.nodes)) {
      if (node.status !== 'pending' && node.status !== 'invalidated') continue;
      const incoming = graph.edges.filter((e) => e.to === node.id);
      const allDepsSucceeded = incoming.every((e) => {
        const dep = graph.nodes[e.from];
        return dep && dep.status === 'succeeded';
      });
      if (allDepsSucceeded) {
        node.status = 'ready';
        newlyReady.push(node.id);
      }
    }
    return newlyReady;
  }

  /** Approve a blocked irreversible node and transition it back to ready. */
  approveNode(graph: DAGGraph, nodeId: string, approved: boolean): void {
    const node = graph.nodes[nodeId];
    if (!node || node.status !== 'blocked_approval') return;
    if (approved) {
      node.status = 'ready';
      this.approved.add(node);
      graph.status = 'running';
    } else {
      node.status = 'failed';
      node.failureReason = 'Irreversible action rejected by user';
      graph.status = 'failed';
    }
    graph.updatedAt = new Date().toISOString();
    this.kernel.events.append({
      taskId: graph.taskId,
      nodeId,
      kind: 'approval.resolved',
      payload: { nodeId, approved },
    });
  }

  /**
   * Execute the DAG to completion, pause, human-approval block, or terminal failure.
   */
  async execute(
    graph: DAGGraph,
    options: DagRunOptions,
  ): Promise<{
    graph: DAGGraph;
    metrics: DagRunMetrics;
    recoveryHistory: RecoveryPlan[];
  }> {
    const started = performance.now();
    const flags: AblationFlags = { ...DEFAULT_FULL_ABLATION, ...options.ablation };
    const maxParallel = flags.enableDagParallel ? (options.maxParallelNodes ?? 3) : 1;
    const recoveryHistory: RecoveryPlan[] = [];
    const metrics: DagRunMetrics = {
      stepsExecuted: 0,
      repeatedSteps: 0,
      preservedStepsAfterFault: 0,
      recoveriesApplied: 0,
      totalTokens: 0,
      cachedTokens: 0,
      checkpointsCommitted: 0,
      checkpointOverheadMs: 0,
      durationMs: 0,
    };

    graph.status = 'running';
    let guardIterations = 0;

    while (guardIterations++ < 200) {
      this.recomputeReadyNodes(graph);
      const readyNodes = Object.values(graph.nodes).filter((n) => n.status === 'ready');

      if (readyNodes.length === 0) {
        break;
      }

      // Check irreversible approval gate first
      const executableBatch: DAGNode[] = [];
      for (const node of readyNodes) {
        if (
          flags.enableEffectProtocol &&
          (node.effectClass === 'irreversible' ||
            this.kernel
              .listActiveCapabilities()
              .some(
                (c) =>
                  (c.name === node.toolName || c.id === node.toolName) && c.effectClass === 'irreversible',
              )) &&
          !this.approved.has(node) &&
          !options.autoApproveIrreversible
        ) {
          node.status = 'blocked_approval';
          this.kernel.events.append({
            taskId: graph.taskId,
            nodeId: node.id,
            kind: 'approval.requested',
            payload: {
              nodeId: node.id,
              title: node.title,
              toolName: node.toolName,
              effectClass: node.effectClass,
            },
          });
          continue;
        }
        // Workspace writers require exclusive attribution. Only known read-only calls may overlap.
        const readOnly = ['read_file', 'list_files', 'grep_search', 'glob_files'].includes(
          node.toolName ?? '',
        );
        if (!readOnly && executableBatch.length) break;
        this.approved.delete(node);
        executableBatch.push(node);
        if (!readOnly) break;
        if (executableBatch.length >= maxParallel) break;
      }

      if (executableBatch.length === 0) {
        graph.status = 'paused';
        break;
      }

      // Run ready batch concurrently
      const results = await Promise.all(
        executableBatch.map((node) => this.executeSingleNode(graph, node, options, metrics)),
      );

      // Process failures via Recovery Controller
      let halted = false;
      for (const res of results) {
        if (res.ok) continue;

        if (!flags.enableDagLocalRecovery) {
          graph.status = 'failed';
          halted = true;
          break;
        }

        const plan = await this.recoverFailedNode(graph, res.node, res.error, options, metrics);
        recoveryHistory.push(plan);
        metrics.recoveriesApplied++;
        metrics.preservedStepsAfterFault = Math.max(
          metrics.preservedStepsAfterFault,
          plan.preservedSucceededNodeIds.length,
        );

        if (plan.action === 'human_reconcile') {
          graph.status = 'needs_reconciliation';
          halted = true;
          break;
        }
      }

      if (halted) break;
    }

    const activeNodes = Object.values(graph.nodes).filter((n) => n.status !== 'superseded');
    if (graph.status === 'running') {
      if (activeNodes.every((n) => n.status === 'succeeded')) {
        graph.status = 'succeeded';
      } else if (activeNodes.some((n) => n.status === 'blocked_approval')) {
        graph.status = 'paused';
      } else {
        graph.status = 'failed';
      }
    }

    graph.updatedAt = new Date().toISOString();
    metrics.durationMs = Math.round(performance.now() - started);

    this.kernel.events.append({
      taskId: graph.taskId,
      kind:
        graph.status === 'succeeded'
          ? 'task.completed'
          : graph.status === 'paused'
            ? 'task.paused'
            : 'task.failed',
      payload: { dagId: graph.id, status: graph.status, metrics },
    });

    return { graph, metrics, recoveryHistory };
  }

  private async executeSingleNode(
    graph: DAGGraph,
    node: DAGNode,
    options: DagRunOptions,
    metrics: DagRunMetrics,
  ): Promise<{ ok: true; node: DAGNode } | { ok: false; node: DAGNode; error: string }> {
    node.status = 'running';
    node.startedAt = new Date().toISOString();
    metrics.stepsExecuted++;
    if (node.revision > 1 || node.retryCount > 0) {
      metrics.repeatedSteps++;
    }

    const evtStart = this.kernel.events.append({
      taskId: graph.taskId,
      nodeId: node.id,
      kind: 'dag.node.state',
      payload: { status: 'running', revision: node.revision, title: node.title },
    });
    node.prefixHash = evtStart.prefixHash;

    const lease = this.kernel.acquireLease();
    try {
      // Collect upstream outputs
      const upstreamOutputs: Record<string, unknown> = {};
      const state = graphWorkspace(graph);
      for (const edge of graph.edges) {
        if (edge.to === node.id) {
          const parent = graph.nodes[edge.from];
          if (parent?.output) {
            upstreamOutputs[edge.artifactKey ?? parent.logicalId] = parent.output;
          }
        }
      }

      let output: Record<string, unknown> = {};

      if (node.toolName) {
        const toolCallId = newId('tc');
        const args = { ...upstreamOutputs, ...(node.toolArgs ?? {}) };
        const mounted = lease.getCapability(node.toolName);
        if (!mounted) {
          throw new Error(
            `capability_gap: Capability "${node.toolName}" not found in pinned epoch ${lease.epoch}`,
          );
        }

        const effectId = newId('eff');
        const effectClass =
          node.effectClass === 'irreversible' ? node.effectClass : mounted.contract.effectClass;
        const idempotencyKey = computeDigest({
          taskId: graph.taskId,
          nodeId: node.id,
          toolName: node.toolName,
          args,
        });

        const effectRecord: EffectRecord = {
          id: effectId,
          taskId: graph.taskId,
          nodeId: node.id,
          toolCallId,
          toolName: node.toolName,
          effectClass,
          idempotencyKey,
          summary: `Invoke ${node.toolName}`,
          status: 'pending',
          digest: idempotencyKey,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        };
        graph.effects.push(effectRecord);

        const before = await workspaceCAS().capture(options.workspaceDir);
        if (
          before.captureStatus !== 'complete' ||
          (state.head && state.head.workspaceTreeHash !== before.workspaceTreeHash)
        )
          throw new Error('Workspace conflict before invocation');
        const reads = new Set<string>();
        const writes = new Set<string>();
        const execResult = await lease.invoke(node.toolName, args, {
          authorize: options.authorize,
          onAccess: (kind, p) =>
            (kind === 'read' ? reads : writes).add(path.posix.normalize(p.replaceAll('\\', '/'))),
          taskId: graph.taskId,
          nodeId: node.id,
          toolCallId,
          workspaceDir: options.workspaceDir,
          runtimeId: this.kernel.runtimeId,
        });
        const after = await workspaceCAS().capture(options.workspaceDir);
        const step = recordStep(node.id, before, after, reads);
        if (step.writes.some((p) => !writes.has(p)))
          throw new Error('unknown_external_effect: unattributed workspace change');
        if (
          typeof execResult.output.digest === 'string' &&
          step.writes.some((p) => 'sha256:' + after.files[p] !== execResult.output.digest)
        )
          throw new Error('Workspace conflict after tool write');
        state.history.push(step);
        state.head = after;

        effectRecord.status = 'applied';
        effectRecord.compensation = execResult.compensation;
        effectRecord.summary = execResult.summary ?? effectRecord.summary;
        effectRecord.updatedAt = new Date().toISOString();

        this.kernel.events.append({
          taskId: graph.taskId,
          nodeId: node.id,
          kind: 'effect.recorded',
          payload: {
            effectId: effectRecord.id,
            toolName: effectRecord.toolName,
            effectClass: effectRecord.effectClass,
            status: effectRecord.status,
          },
        });

        output = execResult.output;
      } else if (this.model) {
        const antiText =
          node.antiConstraints.length > 0
            ? `\nForbidden patterns from prior failures:\n${node.antiConstraints.map((a) => `- ${a.summary}`).join('\n')}`
            : '';
        const completion = await this.model.complete({
          messages: [
            {
              role: 'system',
              content: 'You are a concise, deterministic execution node inside Agent Harness V2.',
            },
            {
              role: 'user',
              content: `Goal: ${node.goal}\nUpstream inputs: ${JSON.stringify(upstreamOutputs)}${antiText}`,
            },
          ],
          tools: lease
            .listContracts()
            .filter((c) =>
              node.allowedCapabilities.length === 0 ? true : node.allowedCapabilities.includes(c.name),
            ),
        });
        if (completion.finishReason === 'length') throw new Error('Model output truncated');
        metrics.totalTokens += completion.usage.totalTokens;
        metrics.cachedTokens += completion.usage.cachedPromptTokens;
        output = { text: completion.content, toolCalls: completion.toolCalls };
      } else {
        output = { summary: `Completed "${node.title}"`, upstreamKeys: Object.keys(upstreamOutputs) };
      }

      // Post-verification phase
      node.status = 'verifying';
      for (const rule of node.postVerifiers) {
        const check = await runAssertion(rule, output, options.workspaceDir);
        if (!check.ok) {
          throw new Error(check.reason ?? `Post-verifier ${rule.id} failed`);
        }
      }

      // Commit verified output + CAS NodeCheckpoint
      const ckptStart = performance.now();
      const { workspaceTreeHash, workspaceSnapshot, manifest } = await captureWorkspaceSnapshot(
        options.workspaceDir,
      );
      if (
        manifest.captureStatus !== 'complete' ||
        (state.head && state.head.workspaceTreeHash !== workspaceTreeHash)
      )
        throw new Error('Workspace conflict during verification');
      const checkpoint: NodeCheckpoint = {
        id: newId('ckpt'),
        taskId: graph.taskId,
        nodeId: node.id,
        workspaceTreeHash,
        workspaceSnapshot,
        artifactRefs: Object.keys(workspaceSnapshot),
        capabilityEpoch: lease.epoch,
        generationDigest: options.generationDigest ?? graph.generationDigest,
        wikiCommit: options.wikiCommit ?? 'HEAD',
        contextPrefixHash: node.prefixHash ?? 'genesis',
        effectLogOffset: graph.effects.length,
        createdAt: new Date().toISOString(),
      };
      graph.checkpoints[checkpoint.id] = checkpoint;
      metrics.checkpointsCommitted++;
      metrics.checkpointOverheadMs += Math.round(performance.now() - ckptStart);

      node.output = output;
      node.outputDigest = computeDigest(output);
      node.checkpointId = checkpoint.id;
      node.status = 'succeeded';
      node.completedAt = new Date().toISOString();

      this.kernel.events.append({
        taskId: graph.taskId,
        nodeId: node.id,
        kind: 'dag.node.checkpoint',
        payload: {
          checkpointId: checkpoint.id,
          workspaceTreeHash: checkpoint.workspaceTreeHash,
          capabilityEpoch: checkpoint.capabilityEpoch,
          outputDigest: node.outputDigest,
        },
      });

      return { ok: true, node };
    } catch (err) {
      const errorMsg = err instanceof Error ? err.message : String(err);
      node.status = 'failed';
      node.failureReason = errorMsg;
      this.kernel.events.append({
        taskId: graph.taskId,
        nodeId: node.id,
        kind: 'dag.node.state',
        payload: { status: 'failed', error: errorMsg },
      });
      return { ok: false, node, error: errorMsg };
    } finally {
      await lease.release();
    }
  }

  private async recoverFailedNode(
    graph: DAGGraph,
    failedNode: DAGNode,
    errorMessage: string,
    options: DagRunOptions,
    _metrics: DagRunMetrics,
  ): Promise<RecoveryPlan> {
    const nodeEffects = graph.effects.filter((e) => e.nodeId === failedNode.id);
    const failureClass = classifyFailure({
      errorMessage,
      node: failedNode,
      nodeEffects,
    });
    failedNode.failureClass = failureClass;

    const plan = buildRecoveryPlan({
      graph,
      failedNodeId: failedNode.id,
      failureClass,
      reason: errorMessage,
    });

    if (plan.antiConstraint) {
      graph.antiConstraints.push(plan.antiConstraint);
    }

    if (plan.action === 'human_reconcile') return plan;
    const state = graphWorkspace(graph);
    if (state.head) {
      state.head = await revertSteps(
        workspaceCAS(),
        options.workspaceDir,
        state.head,
        state.history,
        new Set(plan.invalidatedNodeIds),
      );
    } else if (plan.compensatedEffectIds.length) throw new Error('Missing file evidence');
    // 1. Reverse compensatable effects in LIFO order
    for (const effectId of plan.compensatedEffectIds) {
      const eff = graph.effects.find((e) => e.id === effectId);
      if (!eff) continue;
      const compRes =
        eff.compensation?.kind === 'fs_restore'
          ? { ok: true, error: undefined }
          : await compensateEffect(options.workspaceDir, eff);
      if (!compRes.ok) throw new Error(compRes.error ?? 'Compensation failed');
      eff.status = compRes.ok ? 'compensated' : 'compensation_failed';
      eff.updatedAt = new Date().toISOString();
      this.kernel.events.append({
        taskId: graph.taskId,
        nodeId: eff.nodeId,
        kind: 'effect.compensated',
        payload: { effectId: eff.id, ok: compRes.ok, error: compRes.error },
      });
    }

    // File effects were already reverted as a verified set. Never restore a shared ancestor tree.

    // 3. Apply graph state transitions strictly inside the Minimal Invalidation Closure
    for (const invId of plan.invalidatedNodeIds) {
      if (invId === failedNode.id) continue;
      const invNode = graph.nodes[invId];
      if (invNode && invNode.status !== 'superseded') {
        invNode.status = 'invalidated';
        invNode.output = undefined;
        invNode.outputDigest = undefined;
      }
    }

    if (plan.action === 'retry') {
      failedNode.retryCount++;
      failedNode.status = 'ready';
    } else if (plan.action === 'bootstrap_capability' && options.onCapabilityGap) {
      const forgedName = await options.onCapabilityGap({
        graph,
        node: failedNode,
        reason: errorMessage,
      });
      if (forgedName) {
        this.spawnRewrittenNode(graph, failedNode, plan, { toolName: forgedName });
      }
    } else if (
      plan.action === 'node_rewrite' ||
      plan.action === 'local_undo' ||
      plan.action === 'branch_spawn' ||
      plan.action === 'parent_rollback'
    ) {
      const patch = options.onRewriteNode ? await options.onRewriteNode({ graph, failedNode, plan }) : null;
      if (patch) {
        this.spawnRewrittenNode(graph, failedNode, plan, patch);
      } else {
        failedNode.status = 'rolled_back';
      }
    }

    this.kernel.events.append({
      taskId: graph.taskId,
      nodeId: failedNode.id,
      kind: 'dag.recovery.applied',
      payload: { ...plan },
    });

    return plan;
  }

  /**
   * Creates revision n+1 of a failed node, marks old node `superseded`,
   * rewires outgoing/incoming edges cleanly, and preserves independent siblings.
   */
  spawnRewrittenNode(
    graph: DAGGraph,
    failedNode: DAGNode,
    plan: RecoveryPlan,
    patch: { goal?: string; toolName?: string; toolArgs?: Record<string, unknown> },
  ): DAGNode {
    const newIdVal = plan.newNodeId ?? newId('node');
    const newBranchId = plan.newBranchId ?? failedNode.branchId;
    const rewritten: DAGNode = {
      ...failedNode,
      id: newIdVal,
      revision: failedNode.revision + 1,
      goal: patch.goal ?? failedNode.goal,
      toolName: patch.toolName ?? failedNode.toolName,
      toolArgs: patch.toolArgs ?? failedNode.toolArgs,
      antiConstraints: [...failedNode.antiConstraints, ...(plan.antiConstraint ? [plan.antiConstraint] : [])],
      status: 'pending',
      output: undefined,
      outputDigest: undefined,
      checkpointId: undefined,
      failureClass: undefined,
      failureReason: undefined,
      retryCount: 0,
      branchId: newBranchId,
      startedAt: undefined,
      completedAt: undefined,
    };

    failedNode.status = 'superseded';
    failedNode.supersededBy = newIdVal;
    graph.nodes[newIdVal] = rewritten;

    // Duplicate incoming edges and redirect outgoing edges from old node to new revision
    const newEdges: DAGEdge[] = [];
    for (const edge of graph.edges) {
      if (edge.to === failedNode.id) {
        newEdges.push(edge);
        newEdges.push({ ...edge, to: newIdVal });
      } else if (edge.from === failedNode.id) {
        newEdges.push({ ...edge, from: newIdVal });
      } else {
        newEdges.push(edge);
      }
    }
    graph.edges = newEdges;
    if (plan.newBranchId) {
      graph.branchId = plan.newBranchId;
    }

    this.kernel.events.append({
      taskId: graph.taskId,
      nodeId: newIdVal,
      kind: 'dag.branch.spawned',
      payload: {
        supersededNodeId: failedNode.id,
        newNodeId: newIdVal,
        revision: rewritten.revision,
        branchId: newBranchId,
      },
    });

    return rewritten;
  }
}
