import {
  computeDigest,
  newId,
  type CapabilityContract,
  type DAGGraph,
  type EffectReconciliationDecision,
  type HandoffBundle,
} from '@harness/protocol';
import type { Microkernel } from '@harness/kernel';
import { captureWorkspaceSnapshot, restoreWorkspaceSnapshot } from '@harness/dag';
import type { BootstrapEngine } from '@harness/bootstrap';

/**
 * Cloud <-> Local Lossless Context Handoff & Effect Reconciliation Engine (Patent 2 Core).
 * Enables seamless mid-task takeover between a user's local computer and Cloud Runtime:
 * - Exports Event-Tree Delta + CAS Workspace Snapshot + Portable Capabilities + Effect Ledger
 * - Strictly requires per-item reconciliation of pending/irreversible external effects
 * - Restores workspace & capabilities on target runtime and resumes from exact frontier DAG node
 */
export class HandoffManager {
  async exportBundle(params: {
    logicalTaskId: string;
    sourceSegmentId: string;
    segmentIndex: number;
    sourceNodeId: string;
    targetNodeId: string;
    graph: DAGGraph;
    kernel: Microkernel;
    workspaceDir: string;
    afterEventSeq?: number;
  }): Promise<HandoffBundle> {
    const { workspaceTreeHash, workspaceSnapshot } = await captureWorkspaceSnapshot(
      params.workspaceDir,
    );
    const eventDelta = params.kernel.events.getTaskEvents(
      params.graph.taskId,
      params.afterEventSeq ?? 0,
    );

    const activeCaps = params.kernel.listActiveCapabilities();
    const portableCapabilities: CapabilityContract[] = [];
    const droppedLocalCapabilities: string[] = [];

    for (const cap of activeCaps) {
      if (cap.tier === 'BUILTIN') continue;
      if (cap.runtimeScope === 'portable') {
        portableCapabilities.push(cap);
      } else if (cap.runtimeScope === 'local-only') {
        droppedLocalCapabilities.push(cap.name);
      }
    }

    // Collect every external effect that must be reconciled before target resumes
    const pendingEffectsForReconciliation = params.graph.effects.filter(
      (e) =>
        e.effectClass === 'irreversible' ||
        e.status === 'pending' ||
        e.status === 'unknown',
    );

    const latestCkpt = Object.values(params.graph.checkpoints).sort((a, b) =>
      b.createdAt.localeCompare(a.createdAt),
    )[0];

    const lastEvt = eventDelta[eventDelta.length - 1];
    const baseBundle = {
      handoffId: newId('hoff'),
      logicalTaskId: params.logicalTaskId,
      sourceSegmentId: params.sourceSegmentId,
      targetSegmentId: newId('seg'),
      segmentIndex: params.segmentIndex + 1,
      sourceNodeId: params.sourceNodeId,
      targetNodeId: params.targetNodeId,
      fromCheckpointId: latestCkpt?.id ?? null,
      eventDelta,
      dagSnapshot: JSON.parse(JSON.stringify(params.graph)) as DAGGraph,
      workspaceFiles: workspaceSnapshot,
      workspaceTreeHash,
      portableCapabilities,
      droppedLocalCapabilities,
      pendingEffectsForReconciliation,
      prefixHash: lastEvt?.prefixHash ?? 'genesis',
      createdAt: new Date().toISOString(),
    };

    const bundle: HandoffBundle = {
      ...baseBundle,
      bundleDigest: computeDigest(baseBundle),
    };

    params.kernel.events.append({
      taskId: params.graph.taskId,
      kind: 'sync.handoff.exported',
      payload: {
        handoffId: bundle.handoffId,
        targetNodeId: bundle.targetNodeId,
        workspaceTreeHash: bundle.workspaceTreeHash,
        pendingReconciliations: pendingEffectsForReconciliation.length,
        portableCapCount: portableCapabilities.length,
      },
    });

    return bundle;
  }

  async verifyAndImportBundle(params: {
    bundle: HandoffBundle;
    targetWorkspaceDir: string;
    targetKernel: Microkernel;
    targetBootstrap: BootstrapEngine;
    decisions?: EffectReconciliationDecision[];
  }): Promise<{
    graph: DAGGraph;
    importedEventCount: number;
    mountedCapabilities: string[];
    waitingLocalNodeIds: string[];
  }> {
    const { bundle, targetWorkspaceDir, targetKernel, targetBootstrap } = params;

    // 1. Verify tamper-evident bundle digest
    const { bundleDigest, reconciliationDecisions: _ignored, ...unsigned } = bundle;
    const expectedDigest = computeDigest(unsigned);
    if (expectedDigest !== bundleDigest) {
      throw new Error(`Handoff bundle integrity error: digest mismatch (${expectedDigest} != ${bundleDigest})`);
    }

    // 2. Enforce exact 1:1 external effect reconciliation (prevents blind replay of irreversible actions)
    const requiredIds = new Set(bundle.pendingEffectsForReconciliation.map((e) => e.toolCallId));
    const submitted = params.decisions ?? bundle.reconciliationDecisions ?? [];
    if (requiredIds.size > 0) {
      const seen = new Set<string>();
      for (const d of submitted) {
        if (!requiredIds.has(d.toolCallId)) {
          throw new Error(`Forged or extraneous reconciliation decision for toolCallId "${d.toolCallId}"`);
        }
        if (seen.has(d.toolCallId)) {
          throw new Error(`Duplicate reconciliation decision for toolCallId "${d.toolCallId}"`);
        }
        if (!['confirmed_applied', 'confirmed_not_applied', 'unknown'].includes(d.decision)) {
          throw new Error(`Invalid reconciliation decision "${d.decision}"`);
        }
        seen.add(d.toolCallId);
      }
      if (seen.size !== requiredIds.size) {
        const missing = Array.from(requiredIds).filter((id) => !seen.has(id));
        throw new Error(
          `Incomplete external effect reconciliation: missing decision(s) for ${missing.join(', ')}`,
        );
      }
    }

    // 3. Restore workspace snapshot & verify resulting tree hash
    const restored = await restoreWorkspaceSnapshot(
      targetWorkspaceDir,
      bundle.workspaceFiles,
      bundle.workspaceTreeHash,
    );
    if (!restored.verified) {
      throw new Error(
        `Workspace hash verification failed after handoff restore: expected ${bundle.workspaceTreeHash}, got ${restored.actualTreeHash}`,
      );
    }

    // 4. Import Event-Tree Delta idempotently
    const importedEventCount = targetKernel.events.importEvents(bundle.eventDelta);

    // 5. Auto-mount portable capabilities onto target runtime
    const mountedCapabilities: string[] = [];
    for (const cap of bundle.portableCapabilities) {
      if (!cap.sourceCode) continue;
      const alreadyActive = targetKernel
        .listActiveCapabilities()
        .some((c) => c.name === cap.name && c.digest === cap.digest);
      if (alreadyActive) continue;

      if (cap.tier === 'L1_FRAGMENT' || cap.tier === 'L2_CAPSULE') {
        await targetBootstrap.forgeL1Fragment({
          id: cap.id,
          name: cap.name,
          description: cap.description,
          tags: cap.tags,
          sourceCode: cap.sourceCode,
          inputSchema: cap.inputSchema,
          outputSchema: cap.outputSchema,
          sampleInputs: [],
          taskId: bundle.dagSnapshot.taskId,
          runtimeScope: cap.runtimeScope,
        });
        mountedCapabilities.push(cap.name);
      } else if (cap.tier === 'L3_RELEASE') {
        await targetBootstrap.forgeL1Fragment({
          id: cap.id,
          name: cap.name,
          description: cap.description,
          tags: cap.tags,
          sourceCode: cap.sourceCode,
          inputSchema: cap.inputSchema,
          outputSchema: cap.outputSchema,
          sampleInputs: [],
          taskId: bundle.dagSnapshot.taskId,
          runtimeScope: cap.runtimeScope,
        });
        await targetBootstrap.promoteToRelease({
          capabilityId: cap.id,
          version: cap.version,
          sourceCode: cap.sourceCode,
          effectClass: cap.effectClass,
          runtimeScope: cap.runtimeScope,
          permissions: cap.permissions,
          approved: true,
          taskId: bundle.dagSnapshot.taskId,
        });
        mountedCapabilities.push(cap.name);
      }
    }

    // 6. Apply reconciliation decisions and degrade local-only future nodes gracefully
    const graph: DAGGraph = JSON.parse(JSON.stringify(bundle.dagSnapshot)) as DAGGraph;
    const decisionByToolCall = new Map(submitted.map((d) => [d.toolCallId, d]));

    for (const eff of graph.effects) {
      const dec = decisionByToolCall.get(eff.toolCallId);
      if (!dec) continue;
      eff.status = dec.decision;
      eff.updatedAt = new Date().toISOString();
      if (dec.decision === 'unknown') {
        graph.antiConstraints.push({
          id: newId('anti'),
          sourceNodeId: eff.nodeId,
          failureClass: 'unknown_external_effect',
          summary: `External effect "${eff.toolName}" (${eff.toolCallId}) status is UNKNOWN after handoff: verify external state first, NEVER blindly replay.`,
          forbiddenPattern: `blind_replay:${eff.toolName}:${eff.idempotencyKey}`,
          createdAt: new Date().toISOString(),
        });
      }
    }

    const droppedSet = new Set(bundle.droppedLocalCapabilities);
    const waitingLocalNodeIds: string[] = [];
    for (const node of Object.values(graph.nodes)) {
      if (
        node.status !== 'succeeded' &&
        node.status !== 'superseded' &&
        node.toolName &&
        droppedSet.has(node.toolName)
      ) {
        node.status = 'waiting_local_node';
        waitingLocalNodeIds.push(node.id);
      }
    }

    graph.capabilityEpoch = targetKernel.currentEpoch;
    graph.updatedAt = new Date().toISOString();

    targetKernel.events.append({
      taskId: graph.taskId,
      kind: 'sync.handoff.imported',
      payload: {
        handoffId: bundle.handoffId,
        sourceNodeId: bundle.sourceNodeId,
        targetNodeId: bundle.targetNodeId,
        importedEventCount,
        mountedCapabilities,
        waitingLocalNodeIds,
      },
    });

    return {
      graph,
      importedEventCount,
      mountedCapabilities,
      waitingLocalNodeIds,
    };
  }
}
