import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { promises as fs } from 'node:fs';
import { getRequestListener } from '@hono/node-server';
import { WebSocketServer } from 'ws';
import { afterEach, describe, expect, it } from 'vitest';
import { captureWorkspaceSnapshot } from '@harness/dag';
import { HarnessServerApp } from '../src/app.js';
import { runRealAgentTurn } from '../src/agent-runner.js';
import { findProjects } from '../src/project-references.js';
import { MockModelClient } from '@harness/provider';
import { runVerificationGate } from '@harness/runtime';

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
});

async function startRealServer(opts: {
  runtimeId: string;
  runtimeName: string;
  runtimeKind: 'cloud' | 'local';
}) {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), `o-agent-stageB-${opts.runtimeKind}-`));
  const harness = new HarnessServerApp({
    dataDir,
    runtimeId: opts.runtimeId,
    runtimeName: opts.runtimeName,
    runtimeKind: opts.runtimeKind,
    masterSecret: 'secret-stageB',
  });
  await harness.init();
  const server = http.createServer(getRequestListener(harness.app.fetch));
  const wss = new WebSocketServer({ server, path: '/ws/node' });
  wss.on('connection', (ws) => harness.handleLocalNodeSocket(ws));
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const port = (server.address() as { port: number }).port;
  cleanups.push(async () => {
    harness.cloudLink.stop();
    wss.close();
    await new Promise<void>((r) => server.close(() => r()));
    await harness.kernel.shutdown();
    harness.store.close();
    await fs.rm(dataDir, { recursive: true, force: true }).catch(() => {});
  });
  return { harness, baseUrl: `http://127.0.0.1:${port}`, dataDir };
}

describe('Stage B: Detached Runs, Non-Destructive Fork, Subagent Plugin & Cloud->Desktop Session Pull', () => {
  it('replays events on reconnect after client disconnects and forks sessions without mutating original', async () => {
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'o-agent-stageB-unit-'));
    const server = new HarnessServerApp({
      dataDir,
      runtimeId: 'stageB-unit',
      runtimeName: 'Stage B Unit',
      runtimeKind: 'local',
      masterSecret: 'secret-stageB-unit',
    });
    await server.init();
    cleanups.push(async () => {
      await server.kernel.shutdown();
      server.store.close();
      await fs.rm(dataDir, { recursive: true, force: true }).catch(() => {});
    });

    // 1. core:subagent registered as replaceable plugin
    expect(server.pluginCenter.listPlugins().some((p) => p.id === 'core:subagent' && p.enabled)).toBe(true);

    // 2. Detached background run keeps running after first subscriber disconnects, replays to second subscriber
    const eventsSeenBySecond: string[] = [];
    server.runManager.startRun('sess_bg_1', async ({ emit }) => {
      emit({ type: 'text_delta', delta: 'part-1 ' });
      await new Promise((r) => setTimeout(r, 80));
      emit({ type: 'text_delta', delta: 'part-2' });
    });
    const sub1 = server.runManager.subscribe('sess_bg_1', () => {}, 0);
    sub1.unsubscribe(); // simulate tab closing immediately!
    await new Promise((r) => setTimeout(r, 120));
    server.runManager.subscribe('sess_bg_1', (ev) => {
      if (ev.type === 'text_delta') eventsSeenBySecond.push(ev.delta);
    });
    expect(eventsSeenBySecond.join('')).toBe('part-1 part-2');

    // 3. Non-destructive Fork preserves original session & restores earlier workspace snapshot on branch
    const createRes = await server.app.request('/api/v2/sessions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: '主线会话' }),
    });
    const { session } = (await createRes.json()) as { session: { id: string; workspaceDir: string } };
    await fs.writeFile(path.join(session.workspaceDir, 'state.txt'), 'v1', 'utf8');
    const snap1 = await captureWorkspaceSnapshot(session.workspaceDir);
    server.store.saveCheckpoint({
      id: 'ckpt_before_m2',
      sessionId: session.id,
      workspaceTreeHash: snap1.workspaceTreeHash,
      snapshot: snap1.workspaceSnapshot,
      createdAt: new Date().toISOString(),
    });
    server.store.saveMessage({
      id: 'm1',
      sessionId: session.id,
      role: 'user',
      content: 'Step 1',
      toolCalls: [],
      createdAt: new Date().toISOString(),
    });
    server.store.saveMessage({
      id: 'm2',
      sessionId: session.id,
      role: 'assistant',
      content: 'Done Step 1',
      toolCalls: [],
      createdAt: new Date().toISOString(),
    });
    await fs.writeFile(path.join(session.workspaceDir, 'state.txt'), 'v2', 'utf8');
    server.store.saveMessage({
      id: 'm3',
      sessionId: session.id,
      role: 'assistant',
      content: 'Done Step 2 (v2)',
      checkpointId: 'ckpt_before_m2',
      toolCalls: [],
      createdAt: new Date().toISOString(),
    });

    const forkRes = await server.app.request(`/api/v2/sessions/${session.id}/fork`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ messageId: 'm2' }),
    });
    expect(forkRes.status).toBe(200);
    const forked = (await forkRes.json()) as {
      session: { id: string; workspaceDir: string };
      messageCount: number;
      restoredFromCheckpoint: boolean;
    };
    expect(forked.messageCount).toBe(2);
    expect(forked.restoredFromCheckpoint).toBe(true);
    // Branch got v1, original untouched at v2 with all 3 messages!
    expect(await fs.readFile(path.join(forked.session.workspaceDir, 'state.txt'), 'utf8')).toBe('v1');
    expect(await fs.readFile(path.join(session.workspaceDir, 'state.txt'), 'utf8')).toBe('v2');
    expect(server.store.listMessages(session.id).length).toBe(3);
  });

  it('leaves plain chats virtual, materializes on first write and reuses a project without copying it', async () => {
    const { harness } = await startRealServer({ runtimeId: 'desktop', runtimeName: 'Test', runtimeKind: 'local' });
    const create = async (input: object) => {
      const r = await harness.app.request('/api/v2/sessions', { method: 'POST', body: JSON.stringify(input) });
      const { session } = await r.json() as { session: import('../src/store.js').ChatSession };
      return session;
    };
    const session = await create({ lazyWorkspace: true, permissionProfile: 'workspace_auto' });
    const turn = (write: boolean) => runRealAgentTurn({
      session, directChat: true, kernel: harness.kernel, bootstrap: harness.bootstrap, store: harness.store,
      hooks: harness.runtimeHooks, approvalBroker: harness.approvalBroker,
      signal: new AbortController().signal, userContent: write ? 'write result' : 'hello', emit() {},
      modelClient: new MockModelClient((_, index) => ({
        content: write && !index ? '' : 'done', finishReason: write && !index ? 'tool_calls' : 'stop',
        toolCalls: write && !index ? [{ id: 'write', name: 'write_file',
          arguments: { path: 'result.txt', content: 'done' } }] : [],
        model: 'mock', latencyMs: 1, usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2, cachedPromptTokens: 0 },
      })),
    });
    expect((await turn(false)).run?.status).toBe('completed');
    await expect(fs.stat(session.workspaceDir)).rejects.toMatchObject({ code: 'ENOENT' });
    expect((await turn(true)).run?.status).toBe('completed');
    expect(await findProjects(harness.store, 'desktop', session.id)).toMatchObject([{ directory: session.workspaceDir }]);
    expect(await findProjects(harness.store, 'another-node', session.id)).toEqual([]);
    const sibling = await create({ projectSessionId: session.id });
    expect(sibling.workspaceDir).toBe(session.workspaceDir);
    expect(await fs.readFile(path.join(sibling.workspaceDir, 'result.txt'), 'utf8')).toBe('done');
  });

  it('lets Cloud inspect and pull existing Windows Desktop sessions over WS without local push', async () => {
    const cloud = await startRealServer({
      runtimeId: 'cloud_pull_test',
      runtimeName: 'Cloud Pull Test',
      runtimeKind: 'cloud',
    });
    const desktop = await startRealServer({
      runtimeId: 'desktop_pull_test',
      runtimeName: 'Desktop Pull Test',
      runtimeKind: 'local',
    });

    // Connect Desktop -> Cloud
    await fetch(`${desktop.baseUrl}/api/v2/cloud-link`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled: true, cloudUrl: cloud.baseUrl, deviceName: 'Office PC' }),
    });
    for (let i = 0; i < 40; i++) {
      const st = (await (await fetch(`${desktop.baseUrl}/api/v2/cloud-link`)).json()) as {
        status: { state: string };
      };
      if (st.status.state === 'connected') break;
      await new Promise((r) => setTimeout(r, 50));
    }

    // Create a local session on Desktop (user forgot to push before leaving!)
    const dsRes = await fetch(`${desktop.baseUrl}/api/v2/sessions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: '忘推送的桌面端论文脚本' }),
    });
    const { session: deskSess } = (await dsRes.json()) as {
      session: { id: string; workspaceDir: string };
    };
    desktop.harness.store.saveMessage({
      id: 'desk_m1',
      sessionId: deskSess.id,
      role: 'user',
      content: '继续分析本地数据',
      toolCalls: [],
      createdAt: new Date().toISOString(),
    });

    await fs.writeFile(path.join(deskSess.workspaceDir, 'local.json'), '{}');
    desktop.harness.exportSessionBundle = async () => { throw Error('Remote control must not export files'); };
    // Cloud inspects Desktop's local sessions directly over WS tunnel!
    const listRes = await fetch(`${cloud.baseUrl}/api/v2/nodes/desktop_pull_test/sessions`);
    expect(listRes.status).toBe(200);
    const { sessions } = (await listRes.json()) as { sessions: Array<{ id: string; title: string }> };
    expect(sessions.some((s) => s.id === deskSess.id && s.title === '忘推送的桌面端论文脚本')).toBe(true);

    // Cloud pulls it in remote_control mode -> inherits messages & binds execution to Desktop!
    const pullRes = await fetch(`${cloud.baseUrl}/api/v2/nodes/desktop_pull_test/pull-session`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ remoteSessionId: deskSess.id, mode: 'remote_control' }),
    });
    expect(pullRes.status).toBe(200);
    const pulled = (await pullRes.json()) as {
      session: { id: string; executionNodeId: string; workspaceDir: string };
      messageCount: number;
    };
    expect(pulled.messageCount).toBe(1);
    expect(pulled.session.executionNodeId).toBe('desktop_pull_test');
    expect(pulled.session.workspaceDir).toBe(deskSess.workspaceDir);
    expect(pulled).toMatchObject({ fileCount: 0, importedToolCount: 0 });
    await expect(fs.stat(path.join(cloud.dataDir, 'workspaces', pulled.session.id)))
      .rejects.toMatchObject({ code: 'ENOENT' });
    const remote = cloud.harness['buildRemoteToolExecutor'](cloud.harness.store.getSession(pulled.session.id)!);
    const check = () => runVerificationGate({
      runId: 'test', sessionId: pulled.session.id, attempt: 1, workspaceDir: 'unused-on-cloud',
      mutatedPaths: ['local.json'], hasMutations: true, remote: true, verifyRemoteFiles: remote?.verifyFiles,
    });
    expect((await check()).status).toBe('passed');
    await fs.writeFile(path.join(deskSess.workspaceDir, 'local.json'), '{');
    expect((await check()).status).toBe('failed');
  });
});
