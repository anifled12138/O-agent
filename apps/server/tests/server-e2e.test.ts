import { describe, expect, it } from 'vitest';
import { HarnessServerApp } from '../src/app.js';

describe('HarnessServerApp E2E API Flow', () => {
  it('seeds thesis demo, promotes forged capability, hands off task, and runs paired ablation', async () => {
    const server = new HarnessServerApp({
      dataDir: ':memory:',
      runtimeId: 'node_cloud_test',
      runtimeName: 'Test Cloud Runtime',
      runtimeKind: 'cloud',
      masterSecret: 'test-secret-key',
    });
    await server.init();

    // 1. Health check
    const healthRes = await server.app.request('/api/v2/health');
    expect(healthRes.status).toBe(200);
    const health = (await healthRes.json()) as { ok: boolean };
    expect(health.ok).toBe(true);

    // 2. Seed thesis demo scenario
    const seedRes = await server.app.request('/api/v2/demo/seed', { method: 'POST' });
    expect(seedRes.status).toBe(200);
    const seed = (await seedRes.json()) as { ok: boolean; task: { id: string; status: string } };
    expect(seed.ok).toBe(true);
    expect(seed.task.status).toBe('paused');

    // 3. Approve irreversible node -> task succeeds
    const appRes = await server.app.request(`/api/v2/tasks/${seed.task.id}/nodes/n_release/approve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ approved: true }),
    });
    expect(appRes.status).toBe(200);
    const approved = (await appRes.json()) as { task: { status: string } };
    expect(approved.task.status).toBe('succeeded');

    // 4. Run paired A/B ablation experiment
    const evalRes = await server.app.request('/api/v2/eval/experiments/run-ablation', { method: 'POST' });
    expect(evalRes.status).toBe(200);
    const evalData = (await evalRes.json()) as { report: { summary: { recommendation: string } } };
    expect(evalData.report.summary.recommendation).toBe('promote');

    server.store.close();
  });
});
