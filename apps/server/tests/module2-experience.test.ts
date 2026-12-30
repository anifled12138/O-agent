import { describe, expect, it } from 'vitest';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { ApprovalBroker, evaluateToolApproval } from '../src/approval.js';
import { HarnessServerApp } from '../src/app.js';

describe('Module 2: Permission Profiles, Approval Broker, Attachments & Compaction', () => {
  it('evaluates tool approvals accurately across full_auto, workspace_auto, and ask_every_time', () => {
    expect(evaluateToolApproval('full_auto', 'read_file', { path: 'a.txt' }).requiresApproval).toBe(false);
    expect(evaluateToolApproval('full_auto', 'write_file', { path: 'a.txt' }).decision).toBe('allow');

    expect(evaluateToolApproval('workspace_auto', 'write_file', { path: 'a.txt' }).requiresApproval).toBe(false);
    expect(evaluateToolApproval('workspace_auto', 'run_command', { command: 'git status' }).requiresApproval).toBe(false);
    expect(evaluateToolApproval('workspace_auto', 'run_command', { command: 'rm -rf ./dist' }).requiresApproval).toBe(true);
    expect(evaluateToolApproval('workspace_auto', 'run_command', { command: 'git push origin main' }).requiresApproval).toBe(true);

    expect(evaluateToolApproval('ask_every_time', 'write_file', { path: 'a.txt' }).requiresApproval).toBe(true);
    expect(evaluateToolApproval('ask_every_time', 'list_files', {}).requiresApproval).toBe(false);
  });

  it('resolves live ApprovalBroker requests and handles abort cleanly', async () => {
    const broker = new ApprovalBroker();
    const ac = new AbortController();
    const { approval, promise } = broker.request(
      {
        sessionId: 's1',
        toolCallId: 'tc1',
        toolName: 'run_command',
        args: { command: 'git push' },
        reason: 'remote push',
      },
      ac.signal,
    );
    expect(broker.listBySession('s1')).toHaveLength(1);
    expect(broker.resolve(approval.id, 'allow')).toBe(true);
    expect(await promise).toBe('allow');
    expect(broker.listBySession('s1')).toHaveLength(0);

    const ac2 = new AbortController();
    const req2 = broker.request(
      {
        sessionId: 's1',
        toolCallId: 'tc2',
        toolName: 'run_command',
        args: { command: 'rm -rf .' },
        reason: 'delete',
      },
      ac2.signal,
    );
    ac2.abort();
    expect(await req2.promise).toBe('deny');
  });

  it('uploads image & file attachments to workspace and compacts long sessions durably', async () => {
    const server = new HarnessServerApp({
      dataDir: ':memory:',
      runtimeId: 'rt_m2',
      runtimeName: 'M2 Test',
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
        baseUrl: 'mock://m2',
        model: 'mock-vision',
        models: [
          { id: 'mock-vision', enabled: true, contextWindow: 128000, supportsVision: true },
        ],
        isDefault: true,
      }),
    });

    const sessRes = await server.app.request('/api/v2/sessions', { method: 'POST' });
    const { session } = (await sessRes.json()) as { session: { id: string; workspaceDir: string } };

    // 1. Update permission profile to ask_every_time and verify readback
    const patchRes = await server.app.request(`/api/v2/sessions/${session.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ permissionProfile: 'ask_every_time' }),
    });
    expect(patchRes.status).toBe(200);
    const patched = (await patchRes.json()) as { session: { permissionProfile: string } };
    expect(patched.session.permissionProfile).toBe('ask_every_time');

    // 2. Upload text file & PNG image attachment
    const csvRes = await server.app.request(`/api/v2/sessions/${session.id}/attachments`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'metrics.csv',
        mimeType: 'text/csv',
        base64: Buffer.from('a,1\nb,2\n').toString('base64'),
      }),
    });
    expect(csvRes.status).toBe(200);
    const csvData = (await csvRes.json()) as { attachment: { kind: string; relPath: string } };
    expect(csvData.attachment.kind).toBe('file');
    expect(csvData.attachment.relPath.startsWith('uploads/')).toBe(true);
    expect(await fs.readFile(path.resolve(session.workspaceDir, csvData.attachment.relPath), 'utf8')).toBe('a,1\nb,2\n');

    const imgRes = await server.app.request(`/api/v2/sessions/${session.id}/attachments`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'shot.png',
        mimeType: 'image/png',
        base64: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
      }),
    });
    expect(imgRes.status).toBe(200);
    const imgData = (await imgRes.json()) as { attachment: { kind: string; relPath: string; dataUrl?: string } };
    expect(imgData.attachment.kind).toBe('image');
    expect(imgData.attachment.dataUrl?.startsWith('data:image/png;base64,')).toBe(true);

    // 3. Generate 3 turns (6 messages) then compact context
    for (let i = 1; i <= 3; i++) {
      const r = await server.app.request(`/api/v2/sessions/${session.id}/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ content: `第 ${i} 轮任务说明`, attachments: i === 1 ? [csvData.attachment, imgData.attachment] : undefined }),
      });
      expect(r.status).toBe(200);
      await r.text();
    }

    const compactRes = await server.app.request(`/api/v2/sessions/${session.id}/compact`, { method: 'POST' });
    expect(compactRes.status).toBe(200);
    const compactData = (await compactRes.json()) as { compacted: boolean; summary: string };
    expect(compactData.compacted).toBe(true);
    expect(compactData.summary.length).toBeGreaterThan(0);

    const detailRes = await server.app.request(`/api/v2/sessions/${session.id}`);
    const detail = (await detailRes.json()) as { contextStats: { compacted: boolean; contextWindow: number } };
    expect(detail.contextStats.compacted).toBe(true);
    expect(detail.contextStats.contextWindow).toBe(128000);

    await fs.rm(session.workspaceDir, { recursive: true, force: true });
    await server.shutdown();
  });
});
