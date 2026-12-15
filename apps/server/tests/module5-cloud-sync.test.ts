import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { promises as fs } from 'node:fs';
import { getRequestListener } from '@hono/node-server';
import { WebSocketServer } from 'ws';
import { afterEach, describe, expect, it } from 'vitest';
import { HarnessServerApp } from '../src/app.js';

const cleanups: Array<() => Promise<void>> = [];

async function startRealServer(opts: {
  runtimeId: string;
  runtimeName: string;
  runtimeKind: 'cloud' | 'local';
  authToken?: string;
}): Promise<{ harness: HarnessServerApp; baseUrl: string; dataDir: string }> {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), `o-agent-m5-${opts.runtimeKind}-`));
  const harness = new HarnessServerApp({
    dataDir,
    runtimeId: opts.runtimeId,
    runtimeName: opts.runtimeName,
    runtimeKind: opts.runtimeKind,
    authToken: opts.authToken,
    masterSecret: 'mod5-test-secret',
  });
  await harness.init();

  const server = http.createServer(getRequestListener(harness.app.fetch));
  const wss = new WebSocketServer({ server, path: '/ws/node' });
  wss.on('connection', (ws) => harness.handleLocalNodeSocket(ws));

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  const baseUrl = `http://127.0.0.1:${port}`;

  cleanups.push(async () => {
    harness.cloudLink.stop();
    wss.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await harness.kernel.shutdown();
    harness.store.close();
    await fs.rm(dataDir, { recursive: true, force: true }).catch(() => {});
  });

  return { harness, baseUrl, dataDir };
}

async function waitUntil(fn: () => Promise<boolean> | boolean, timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await fn()) return;
    await new Promise((r) => setTimeout(r, 60));
  }
  throw new Error('Timed out waiting for condition');
}

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    await fn();
  }
});

describe('Module 5: Desktop <-> Cloud Real Tunnel, Remote Control & Bidirectional Handoff', () => {
  it('connects Desktop to Cloud over WS, executes remote file browse/read, and handoffs sessions + custom tools both ways', async () => {
    const token = 'test-cloud-token-123';
    const cloud = await startRealServer({
      runtimeId: 'node_cloud_test',
      runtimeName: 'Cloud Ubuntu Test',
      runtimeKind: 'cloud',
      authToken: token,
    });
    const desktop = await startRealServer({
      runtimeId: 'node_desktop_test',
      runtimeName: 'Windows Desktop Test',
      runtimeKind: 'local',
    });

    // 1. Desktop connects to Cloud via built-in CloudLinkClient
    const linkRes = await fetch(`${desktop.baseUrl}/api/v2/cloud-link`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        enabled: true,
        cloudUrl: cloud.baseUrl,
        token,
        deviceName: 'My Windows PC',
      }),
    });
    expect(linkRes.status).toBe(200);

    await waitUntil(async () => {
      const st = (await (await fetch(`${desktop.baseUrl}/api/v2/cloud-link`)).json()) as {
        status: { state: string; cloudNodeName?: string };
      };
      return st.status.state === 'connected';
    });

    // Cloud sees Desktop online in /api/v2/nodes
    const cloudNodesRes = await fetch(`${cloud.baseUrl}/api/v2/nodes`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    const cloudNodes = (await cloudNodesRes.json()) as {
      nodes: Array<{ nodeId: string; name: string; status: string }>;
    };
    const pairedDesktop = cloudNodes.nodes.find((n) => n.nodeId === 'node_desktop_test');
    expect(pairedDesktop?.status).toBe('online');
    expect(pairedDesktop?.name).toBe('My Windows PC');

    // 2. Remote Workspace Browsing & File Reading from Cloud -> Desktop over WebSocket
    const localProjectDir = path.join(desktop.dataDir, 'my-local-project');
    await fs.mkdir(localProjectDir, { recursive: true });
    await fs.writeFile(path.join(localProjectDir, 'secret_plan.md'), '# Local PC Plan\nHello from Windows!', 'utf8');

    const remoteSessRes = await fetch(`${cloud.baseUrl}/api/v2/sessions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({
        title: 'Remote Control PC',
        executionNodeId: 'node_desktop_test',
        workspaceDir: localProjectDir,
      }),
    });
    const { session: remoteSess } = (await remoteSessRes.json()) as { session: { id: string } };

    const filesRes = await fetch(`${cloud.baseUrl}/api/v2/sessions/${remoteSess.id}/files`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(filesRes.status).toBe(200);
    const filesData = (await filesRes.json()) as { files: Array<{ path: string }> };
    expect(filesData.files.some((f) => f.path === 'secret_plan.md')).toBe(true);

    const readRes = await fetch(
      `${cloud.baseUrl}/api/v2/sessions/${remoteSess.id}/file?path=secret_plan.md`,
      { headers: { Authorization: `Bearer ${token}` } },
    );
    expect(readRes.status).toBe(200);
    const readData = (await readRes.json()) as { content: string };
    expect(readData.content).toContain('Hello from Windows!');

    // 3. Push Local Desktop Session + Workspace Files + Custom Tool -> Cloud!
    await desktop.harness.toolManager.createTool({
      name: 'triple_val',
      description: 'Triple a number',
      sourceCode: '(input) => ({ tripled: Number(input.n || 0) * 3 })',
      sampleInput: { n: 7 },
    });

    const localSessRes = await fetch(`${desktop.baseUrl}/api/v2/sessions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: '本地研发任务' }),
    });
    const { session: localSess } = (await localSessRes.json()) as {
      session: { id: string; workspaceDir: string };
    };
    await fs.writeFile(path.join(localSess.workspaceDir, 'draft.txt'), 'Desktop draft content v1', 'utf8');
    desktop.harness.store.saveMessage({
      id: 'msg_local_1',
      sessionId: localSess.id,
      role: 'user',
      content: '帮我继续完善 draft.txt',
      toolCalls: [],
      createdAt: new Date().toISOString(),
    });

    const pushRes = await fetch(`${desktop.baseUrl}/api/v2/sessions/${localSess.id}/handoff`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode: 'push_to_cloud' }),
    });
    expect(pushRes.status).toBe(200);
    const pushed = (await pushRes.json()) as {
      ok: boolean;
      mode: string;
      remoteSessionId: string;
      fileCount: number;
      messageCount: number;
      importedToolCount: number;
    };
    expect(pushed.ok).toBe(true);
    expect(pushed.mode).toBe('push_to_cloud');
    expect(pushed.fileCount).toBe(1);
    expect(pushed.messageCount).toBe(1);
    expect(pushed.importedToolCount).toBe(1);

    // Verify Cloud actually received draft.txt AND mounted triple_val into Cloud's Microkernel!
    const cloudSession = cloud.harness.store.getSession(pushed.remoteSessionId)!;
    expect(await fs.readFile(path.join(cloudSession.workspaceDir, 'draft.txt'), 'utf8')).toBe(
      'Desktop draft content v1',
    );
    const cloudLease = cloud.harness.kernel.acquireLease();
    try {
      const toolOut = await cloudLease.invoke(
        'triple_val',
        { n: 9 },
        {
          taskId: cloudSession.id,
          nodeId: 'node_cloud_test',
          toolCallId: 'tc_cloud_1',
          workspaceDir: cloudSession.workspaceDir,
          runtimeId: 'node_cloud_test',
        },
      );
      expect(toolOut.output).toEqual({ tripled: 27 });
    } finally {
      await cloudLease.release();
    }

    // 4. Cloud appends new work -> Desktop pulls Cloud session BACK locally!
    await fs.writeFile(path.join(cloudSession.workspaceDir, 'cloud_done.txt'), 'Finished on Ubuntu!', 'utf8');

    const pullRes = await fetch(`${desktop.baseUrl}/api/v2/cloud-link/pull-session`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ remoteSessionId: pushed.remoteSessionId }),
    });
    expect(pullRes.status).toBe(200);
    const pulled = (await pullRes.json()) as {
      ok: boolean;
      session: { id: string; workspaceDir: string };
      fileCount: number;
    };
    expect(pulled.ok).toBe(true);
    expect(pulled.fileCount).toBe(2);
    expect(await fs.readFile(path.join(pulled.session.workspaceDir, 'cloud_done.txt'), 'utf8')).toBe(
      'Finished on Ubuntu!',
    );
  });
});
