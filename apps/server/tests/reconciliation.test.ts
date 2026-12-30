import { promises as fs } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { expect, it } from 'vitest';
import { MockModelClient } from '@harness/provider';
import { runAgentRuntime } from '@harness/runtime';
import { HarnessServerApp } from '../src/app.js';

it('stops a batch on an unknown irreversible effect, persists the hold and prevents replay after review', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'reconcile-'));
  const open = async () => {
    const srv = new HarnessServerApp({ dataDir: dir, runtimeId: 'test', runtimeName: 'test', runtimeKind: 'local',
      masterSecret: 'testing-only-123456789' });
    await srv.init();
    return srv;
  };
  let srv = await open();
  try {
    const now = new Date().toISOString();
    srv.store.saveSession({ id: 's', title: 'effect', workspaceDir: dir, providerId: null, model: null,
      executionNodeId: 'test', permissionProfile: 'workspace_auto', status: 'running', createdAt: now, updatedAt: now,
      planSteps: [{ id: 'a', title: 'send', status: 'done' }, { id: 'b', title: 'review', status: 'done' }] });
    let executions = 0;
    const run = () => runAgentRuntime({
      kernel: srv.kernel, persistence: srv.store.runtime, sessionId: 's', workspaceDir: dir, resolveStepId: () => 'a',
      systemPrompt: 'test', userPrompt: 'send', knowledge: [{ kind: 'note', id: 'n', version: '1', digest: 'd' }],
      modelClient: new MockModelClient(() => ({ content: '', model: 'test', latencyMs: 1, finishReason: 'tool_calls',
        usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2, cachedPromptTokens: 0 },
        toolCalls: ['c1','c2'].map(id => ({ id, name: 'external_send', arguments: { order: 1 } })) })),
      toolExecutor: async () => { executions++; throw new Error('timeout after dispatch'); },
    });
    const res = await run();
    expect(res.run.status).toBe('needs_reconciliation');
    expect(res.finalText).not.toContain('已完成上述操作');
    expect(executions).toBe(1);
    await expect(srv.exportSessionBundle('s')).rejects.toThrow('needs_reconciliation');
    const inv = res.invocations[0];
    expect(srv.store.runtime.listToolInvocationsByRun(res.run.id)[0].evidence).toMatchObject({
      outcome: 'unknown', knowledge: [{ kind: 'note', id: 'n', digest: 'd' }],
    });
    // Recreate the pre-crash state, including an outstanding irreversible dispatch.
    srv.store.runtime.saveRun({ ...res.run, status: 'running' });
    srv.store.runtime.saveToolInvocation({ ...inv, status: 'running' });
    await srv.shutdown();
    srv = await open();
    expect(srv.store.runtime.getRun(res.run.id)?.status).toBe('needs_reconciliation');
    expect(srv.store.getSession('s')?.status).toBe('needs_reconciliation');
    await expect(run()).rejects.toThrow('needs_reconciliation');
    const post = (suffix: string, body: object) => srv.app.request('/api/v2/sessions/s/' + suffix, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
    expect((await post('chat', { content: 'continue' })).status).toBe(409);
    const endpoint = 'effects/' + inv.id + '/resolve';
    expect((await post(endpoint, { outcome: 'confirmed_success' })).status).toBe(400);
    const review = { outcome: 'confirmed_success', note: 'verified order in ledger' };
    expect(await (await post(endpoint, review)).json()).toMatchObject({ resolution: review, remaining: 0 });
    expect((await post(endpoint, review)).status).toBe(409);
    expect(srv.store.getSession('s')?.status).toBe('interrupted');
    expect((await post('steps/a/rewrite', { restoreCheckpoint: false })).status).toBe(409);
    const blocked = await run();
    expect(blocked.invocations[0]).toMatchObject({
      status: 'denied',
      failureClass: 'permission_denied',
      error: expect.stringContaining('禁止重复执行'),
    });
    expect(executions).toBe(1);
    await srv.shutdown();
    srv = await open();
    expect(srv.store.runtime.pendingEffects('s')).toHaveLength(0);
    expect(srv.store.runtime.listToolInvocationsByRun(res.run.id)[0].resolution).toMatchObject(review);
    expect(await (await post('recovery/preview', { kind: 'note', id: 'n', digest: 'd' })).json())
      .toMatchObject({ invalidatedIds: ['a'], blockedInvocationIds: [inv.id] });
    // Termination between the terminal write and lease release cannot leave a permanent hold.
    const { runtime } = srv.store;
    const other = { ...inv, id: 'second', toolName: 'other_operation', status: 'interrupted' as const };
    expect(runtime.acquireRunLease({
      runId: res.run.id, sessionId: 's', ownerRuntimeId: 'dead', ownerPid: 9999999,
      acquiredAt: now, heartbeatAt: now, expiresAt: now,
    })).toBe(true);
    runtime.saveToolInvocation(other);
    runtime.recoverOrphanedRunsOnBoot('test');
    expect(runtime.getActiveLease('s')).toBeUndefined();
    expect(srv.store.getSession('s')?.status).toBe('needs_reconciliation');
    expect((await post('effects/second/resolve', { outcome: 'confirmed_failure', note: 'no record' })).status).toBe(200);
    expect(runtime.confirmedEffect('s', other.toolName, inv.argsDigest)).toBe(false);
    const source = path.join(dir, 'large.txt');
    await fs.writeFile(source, 'a'.repeat(40000));
    const read = async (file: string, stepId: string) => {
      const modelClient = new MockModelClient((_req, index) => ({
        content: index ? 'done' : '', model: 'test', latencyMs: 1, finishReason: index ? 'stop' : 'tool_calls',
        usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2, cachedPromptTokens: 0 },
        toolCalls: index ? [] : [{ id: 'read', name: 'read_file', arguments: { path: file } }],
      }));
      modelClient.config.contextWindow = 8192;
      return runAgentRuntime({
        kernel: srv.kernel, persistence: srv.store.runtime, sessionId: 's', workspaceDir: dir,
        systemPrompt: 'test', userPrompt: 'read', resolveStepId: () => stepId, modelClient,
      });
    };
    const producer = await read('large.txt', 'a');
    const artifact = producer.artifacts[0];
    expect(artifact?.id).toBeTruthy();
    const consumer = await read(artifact.relPath, 'b');
    expect(consumer.invocations[0].evidence?.consumedArtifactId).toBe(artifact.id);
    const preview = async (cause: object) => (await post('recovery/preview', cause)).json();
    expect(await preview({ kind: 'artifact', id: artifact.id })).toMatchObject({ invalidatedIds: ['a','b'] });
    const cap = producer.invocations[0].evidence!.capability!;
    expect(await preview({ kind: 'capability', id: cap.id, digest: cap.digest })).toMatchObject({ invalidatedIds: ['a','b'] });
    await fs.writeFile(path.join(dir, artifact.relPath), 'replacement');
    const replaced = await read(artifact.relPath, 'b');
    expect(replaced.invocations[0].status).toBe('done');
    expect(replaced.invocations[0].evidence?.consumedArtifactId).toBeUndefined();
  } finally {
    await srv.shutdown();
    await fs.rm(dir, { recursive: true, force: true });
  }
});
