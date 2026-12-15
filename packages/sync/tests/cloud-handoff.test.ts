import { describe, expect, it } from 'vitest';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createCoreToolsPlugin, Microkernel } from '@harness/kernel';
import { BootstrapEngine } from '@harness/bootstrap';
import { ReActDagEngine } from '@harness/dag';
import { HandoffManager } from '../src/handoff.js';

describe('Cloud <-> Local Seamless Context Handoff & Effect Reconciliation', () => {
  it('transfers workspace, portable capabilities, and DAG frontier from Local PC to Cloud with zero duplicate work', async () => {
    const localWs = await fs.mkdtemp(path.join(os.tmpdir(), 'harness-local-'));
    const cloudWs = await fs.mkdtemp(path.join(os.tmpdir(), 'harness-cloud-'));

    // 1. Local PC Runtime runs Step 1 + bootstraps a portable capability, pauses at Step 2 (irreversible)
    const localKernel = new Microkernel('local_pc_1');
    await localKernel.mountPlugin(createCoreToolsPlugin());
    const localBootstrap = new BootstrapEngine(localKernel);
    const localDag = new ReActDagEngine(localKernel);

    await localBootstrap.forgeL1Fragment({
      name: 'upper_transform',
      description: 'Uppercase string transformer',
      sourceCode: `(input) => ({ upper: String(input.text || '').toUpperCase() })`,
      inputSchema: { type: 'object' },
      outputSchema: { type: 'object' },
      sampleInputs: [{ input: { text: 'hello' } }],
      runtimeScope: 'portable',
    });

    const graph = localDag.createGraph({
      taskId: 'task_sync_1',
      title: 'Local-to-Cloud Handoff Mission',
      rootGoal: 'Run step 1 on local PC, hand off context to cloud for step 2',
      nodes: [
        {
          id: 'n1_local',
          title: 'Local workspace preparation',
          goal: 'Write draft file locally',
          toolName: 'fs_write',
          toolArgs: { path: 'draft.txt', content: 'prepared on laptop' },
          effectClass: 'compensatable',
        },
        {
          id: 'n2_cloud',
          title: 'Cloud continuation using portable bootstrapped capability',
          goal: 'Transform text in cloud',
          toolName: 'upper_transform',
          toolArgs: { text: 'continued in cloud' },
          effectClass: 'irreversible', // Triggers pause so we can hand off before running n2
        },
      ],
      edges: [{ from: 'n1_local', to: 'n2_cloud', kind: 'data' }],
    });

    const localRun = await localDag.execute(graph, { workspaceDir: localWs, autoApproveIrreversible: false });
    expect(localRun.graph.nodes.n1_local.status).toBe('succeeded');
    expect(localRun.graph.nodes.n2_cloud.status).toBe('blocked_approval');

    // 2. Export Handoff Bundle from Local PC
    const handoff = new HandoffManager();
    const bundle = await handoff.exportBundle({
      logicalTaskId: 'ltask_1',
      sourceSegmentId: 'task_sync_1',
      segmentIndex: 1,
      sourceNodeId: 'local_pc_1',
      targetNodeId: 'cloud_ubuntu_1',
      graph: localRun.graph,
      kernel: localKernel,
      workspaceDir: localWs,
    });
    expect(bundle.portableCapabilities.some((c) => c.name === 'upper_transform')).toBe(true);

    // 3. Import into brand-new Cloud Runtime (different Microkernel & workspace directory!)
    const cloudKernel = new Microkernel('cloud_ubuntu_1');
    await cloudKernel.mountPlugin(createCoreToolsPlugin());
    const cloudBootstrap = new BootstrapEngine(cloudKernel);
    const cloudDag = new ReActDagEngine(cloudKernel);

    const imported = await handoff.verifyAndImportBundle({
      bundle,
      targetWorkspaceDir: cloudWs,
      targetKernel: cloudKernel,
      targetBootstrap: cloudBootstrap,
    });

    // Verify exact workspace restoration & portable capability auto-mount
    expect(await fs.readFile(path.join(cloudWs, 'draft.txt'), 'utf8')).toBe('prepared on laptop');
    expect(imported.mountedCapabilities).toContain('upper_transform');
    // Node 1 stays succeeded (ZERO duplicate work!)
    expect(imported.graph.nodes.n1_local.status).toBe('succeeded');

    // 4. Approve and resume on Cloud Runtime -> executes ONLY Node 2!
    cloudDag.approveNode(imported.graph, 'n2_cloud', true);
    const cloudRes = await cloudDag.execute(imported.graph, { workspaceDir: cloudWs });
    expect(cloudRes.graph.status).toBe('succeeded');
    expect(cloudRes.metrics.stepsExecuted).toBe(1);
    expect(cloudRes.graph.nodes.n2_cloud.output?.upper).toBe('CONTINUED IN CLOUD');

    await fs.rm(localWs, { recursive: true, force: true });
    await fs.rm(cloudWs, { recursive: true, force: true });
  });
});
