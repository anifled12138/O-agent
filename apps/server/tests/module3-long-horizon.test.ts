import { describe, expect, it } from 'vitest';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { computeStepInvalidationClosure, prepareSurgicalStepRewrite } from '../src/step-graph.js';
import { HarnessServerApp } from '../src/app.js';
import type { PlanStep } from '../src/store.js';

describe('Module 3: Long-Horizon Step DAG, Checkpoints & Surgical Rewrite', () => {
  it('computes exact minimal invalidation closure and preserves independent completed steps', () => {
    const steps: PlanStep[] = [
      { id: 's1', title: 'Init repo', status: 'done', checkpointId: 'ck1' },
      { id: 's2a', title: 'Build API', status: 'done', dependsOn: ['s1'], checkpointId: 'ck2a' },
      { id: 's2b', title: 'Build UI', status: 'done', dependsOn: ['s1'], checkpointId: 'ck2b' },
      { id: 's3', title: 'Integration test', status: 'done', dependsOn: ['s2a', 's2b'], checkpointId: 'ck3' },
    ];

    const closure = computeStepInvalidationClosure(steps, 's2b');
    expect(closure.invalidatedIds).toEqual(['s2b', 's3']);
    // Independent branch s2a and root s1 are 100% preserved!
    expect(closure.preservedDoneIds).toEqual(['s1', 's2a']);

    const prep = prepareSurgicalStepRewrite({
      steps,
      targetStepId: 's2b',
      instruction: '改用深色按钮样式',
    });
    expect(prep.upstreamCheckpointId).toBe('ck1');
    expect(prep.updatedSteps.find((s) => s.id === 's2b')?.revision).toBe(2);
    expect(prep.updatedSteps.find((s) => s.id === 's2b')?.status).toBe('in_progress');
    expect(prep.updatedSteps.find((s) => s.id === 's3')?.status).toBe('invalidated');
    expect(prep.updatedSteps.find((s) => s.id === 's2a')?.status).toBe('done');
    expect(prep.updatedSteps.find((s) => s.id === 's2a')?.checkpointId).toBe('ck2a');
    expect(prep.rewritePrompt).toContain('请勿重复执行');
    expect(prep.rewritePrompt).toContain('s2a');
  });

  it('rolls back workspace to a step checkpoint and streams surgical step rewrite', async () => {
    const server = new HarnessServerApp({
      dataDir: ':memory:',
      runtimeId: 'rt_m3',
      runtimeName: 'M3 Test',
      runtimeKind: 'local',
      masterSecret: 'secret',
    });
    await server.init();

    await server.app.request('/api/v2/providers', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Mock',
        kind: 'mock',
        baseUrl: 'mock://m3',
        model: 'mock-m3',
        isDefault: true,
      }),
    });

    const sessRes = await server.app.request('/api/v2/sessions', { method: 'POST' });
    const { session } = (await sessRes.json()) as { session: { id: string; workspaceDir: string } };

    // Create workspace state v1 and save checkpoint for s1
    await fs.writeFile(path.join(session.workspaceDir, 'app.txt'), 'state-at-s1', 'utf8');
    const savedSess = server.store.getSession(session.id)!;
    const ckptSnap = await server.store.workspace.cas.capture(session.workspaceDir);
    server.store.saveCheckpoint({
      id: 'ckpt_s1',
      sessionId: session.id,
      workspaceTreeHash: ckptSnap.workspaceTreeHash,
      snapshot: { 'app.txt': Buffer.from('state-at-s1').toString('base64') },
      createdAt: new Date().toISOString(),
    });
    savedSess.planSteps = [
      { id: 's1', title: '初始化', status: 'done', checkpointId: 'ckpt_s1', summary: 'wrote app.txt' },
      { id: 's2a', title: '独立模块 A', status: 'done', dependsOn: ['s1'], summary: 'done A' },
      { id: 's2b', title: '模块 B', status: 'done', dependsOn: ['s1'], summary: 'bad B' },
      { id: 's3', title: '汇总测试', status: 'done', dependsOn: ['s2b'] },
    ];
    server.store.saveSession(savedSess);

    // 1. External unrecorded user edit MUST trigger HTTP 409 Conflict and preserve the user's file!
    await fs.writeFile(path.join(session.workspaceDir, 'app.txt'), 'manual-user-edit', 'utf8');
    const conflictRes = await server.app.request(`/api/v2/sessions/${session.id}/steps/s2b/rewrite`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ instruction: '修正模块 B 逻辑', restoreCheckpoint: true }),
    });
    expect(conflictRes.status).toBe(409);
    expect(await fs.readFile(path.join(session.workspaceDir, 'app.txt'), 'utf8')).toBe('manual-user-edit');

    // 2. Recorded agent postimage allows clean surgical restore & rewrite!
    await fs.writeFile(path.join(session.workspaceDir, 'app.txt'), 'corrupted-by-s2b', 'utf8');
    savedSess.lastWorkspaceManifest = await server.store.workspace.cas.capture(session.workspaceDir);
    server.store.saveSession(savedSess);

    const rewriteRes = await server.app.request(`/api/v2/sessions/${session.id}/steps/s2b/rewrite`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ instruction: '修正模块 B 逻辑', restoreCheckpoint: true }),
    });
    expect(rewriteRes.status).toBe(200);
    const sse = await rewriteRes.text();
    expect(sse).toContain('event: plan_update');
    expect(sse).toContain('event: done');

    // Workspace restored cleanly to s1's checkpoint!
    expect(await fs.readFile(path.join(session.workspaceDir, 'app.txt'), 'utf8')).toBe('state-at-s1');

    // Independent s2a stayed done, while s2b bumped to revision 2 and s3 invalidated!
    const after = server.store.getSession(session.id)!;
    expect(after.planSteps.find((s) => s.id === 's2a')?.status).toBe('done');
    expect(after.planSteps.find((s) => s.id === 's2b')?.revision).toBe(2);
    expect(after.planSteps.find((s) => s.id === 's3')?.status).toBe('invalidated');

    await fs.rm(session.workspaceDir, { recursive: true, force: true });
    await server.shutdown();
  });
});
