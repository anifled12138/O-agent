import { describe, expect, it } from 'vitest';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createCoreToolsPlugin, Microkernel } from '@harness/kernel';
import { ReActDagEngine } from '../src/engine.js';

describe('ReAct-DAG Minimal Invalidation Closure, Compensation & Irreversible Gate', () => {
  it('locally compensates & rewrites failed Branch B while preserving independent Branch A 100%', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'harness-dag-'));
    const kernel = new Microkernel('rt_dag');
    await kernel.mountPlugin(createCoreToolsPlugin());
    const engine = new ReActDagEngine(kernel);

    const graph = engine.createGraph({
      taskId: 'task_dag_1',
      title: 'Parallel DAG with Fault on Branch B',
      rootGoal: 'Run A and B in parallel, recover B locally without re-running A',
      nodes: [
        {
          id: 'n_root',
          title: 'Init',
          goal: 'Init workspace',
          toolName: 'fs_write',
          toolArgs: { path: 'init.txt', content: 'ok' },
          effectClass: 'compensatable',
        },
        {
          id: 'n_branch_a',
          title: 'Branch A (Independent)',
          goal: 'Write independent artifact A',
          toolName: 'fs_write',
          toolArgs: { path: 'a.txt', content: 'branch-a-done' },
          effectClass: 'compensatable',
        },
        {
          id: 'n_branch_b',
          title: 'Branch B (Faulty first attempt)',
          goal: 'Write artifact B with regex verification',
          toolName: 'fs_write',
          toolArgs: { path: 'b.txt', content: 'broken' },
          effectClass: 'compensatable',
          postVerifiers: [
            { id: 'v_b', kind: 'regex_match', target: 'path', expected: '^b_fixed\\.txt$', description: 'must write b_fixed.txt' },
          ],
        },
        {
          id: 'n_merge',
          title: 'Merge A + B',
          goal: 'Write final summary',
          toolName: 'fs_write',
          toolArgs: { path: 'final.txt', content: 'merged' },
          effectClass: 'compensatable',
        },
      ],
      edges: [
        { from: 'n_root', to: 'n_branch_a', kind: 'data' },
        { from: 'n_root', to: 'n_branch_b', kind: 'data' },
        { from: 'n_branch_a', to: 'n_merge', kind: 'verification' },
        { from: 'n_branch_b', to: 'n_merge', kind: 'verification' },
      ],
    });

    const result = await engine.execute(graph, {
      workspaceDir: tmpDir,
      onRewriteNode: async ({ failedNode }) => ({
        goal: `${failedNode.goal} [fixed]`,
        toolArgs: { path: 'b_fixed.txt', content: 'fixed' },
      }),
    });

    expect(result.graph.status).toBe('succeeded');
    // Old Branch B was compensated (b.txt removed!) and marked superseded
    expect(result.graph.nodes.n_branch_b.status).toBe('superseded');
    await expect(fs.access(path.join(tmpDir, 'b.txt'))).rejects.toThrow();
    // New Branch B wrote b_fixed.txt and succeeded
    expect(await fs.readFile(path.join(tmpDir, 'b_fixed.txt'), 'utf8')).toBe('fixed');
    // Independent Branch A ran ONCE and was preserved throughout recovery!
    expect(result.graph.nodes.n_branch_a.status).toBe('succeeded');
    expect(result.graph.nodes.n_branch_a.revision).toBe(1);
    expect(result.recoveryHistory[0].preservedSucceededNodeIds).toContain('n_branch_a');
    expect(result.recoveryHistory[0].compensatedEffectIds.length).toBe(1);

    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it('pauses on irreversible node until explicitly approved by user', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'harness-irrev-'));
    const kernel = new Microkernel('rt_irrev');
    await kernel.mountPlugin(createCoreToolsPlugin());
    const engine = new ReActDagEngine(kernel);

    const graph = engine.createGraph({
      taskId: 'task_irrev',
      title: 'Irreversible Gate Test',
      rootGoal: 'Block before irreversible action',
      nodes: [
        {
          id: 'n_send',
          title: 'Send external production webhook',
          goal: 'Publish release',
          toolName: 'fs_write',
          toolArgs: { path: 'published.txt', content: 'sent' },
          effectClass: 'irreversible',
        },
      ],
      edges: [],
    });

    const paused = await engine.execute(graph, { workspaceDir: tmpDir, autoApproveIrreversible: false });
    expect(paused.graph.status).toBe('paused');
    expect(paused.graph.nodes.n_send.status).toBe('blocked_approval');

    engine.approveNode(paused.graph, 'n_send', true);
    const resumed = await engine.execute(paused.graph, { workspaceDir: tmpDir, autoApproveIrreversible: false });
    expect(resumed.graph.status).toBe('succeeded');

    await fs.rm(tmpDir, { recursive: true, force: true });
  });
});
