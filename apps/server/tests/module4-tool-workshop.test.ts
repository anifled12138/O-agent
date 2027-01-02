import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { HarnessServerApp } from '../src/app.js';

const tmpDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

describe('Module 4: Practical Self-Bootstrapping Tool Workshop', () => {
  it('supports create, live test, edit hot-swap, toggle, L1->L2->L3 promotion, rollback, and SQLite restart persistence', async () => {
    const dataDir = await makeTempDir('o-agent-mod4-');
    const server1 = new HarnessServerApp({
      dataDir,
      runtimeId: 'test-mod4',
      runtimeName: 'Test Mod4',
      runtimeKind: 'local',
      masterSecret: 'secret-mod4-test',
    });
    await server1.init();

    // 1. Create L1 tool
    const createRes = await server1.app.request('/api/v2/tools/create', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'calc_stats',
        description: 'Compute sum and count',
        sourceCode: `(input) => {
          const vals = Array.isArray(input.values) ? input.values : [];
          return { count: vals.length, sum: vals.reduce((a, b) => a + b, 0) };
        }`,
        sampleInput: { values: [2, 4, 6] },
      }),
    });
    expect(createRes.status).toBe(200);
    const created = (await createRes.json()) as {
      ok: boolean;
      tool: { id: string; version: string; tier: string };
      sampleOutput: { count: number; sum: number };
    };
    expect(created.ok).toBe(true);
    expect(created.sampleOutput).toEqual({ count: 3, sum: 12 });
    expect(server1.store.listCustomTools()).toEqual([]);
    const toolId = created.tool.id;
    const v1Version = created.tool.version;

    // 2. Test unsaved draft code without mutating persisted version
    const draftTestRes = await server1.app.request(`/api/v2/tools/${toolId}/test`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        input: { values: [10, 20] },
        sourceCode: `(input) => ({ doubledSum: input.values.reduce((a, b) => a + b, 0) * 2 })`,
      }),
    });
    expect(draftTestRes.status).toBe(200);
    const draftData = (await draftTestRes.json()) as { ok: boolean; output: { doubledSum: number } };
    expect(draftData.output.doubledSum).toBe(60);

    // 3. Edit & hot-swap to v2 (adds avg)
    const patchRes = await server1.app.request(`/api/v2/tools/${toolId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        sourceCode: `(input) => {
          const vals = Array.isArray(input.values) ? input.values : [];
          const sum = vals.reduce((a, b) => a + b, 0);
          return { count: vals.length, sum, avg: vals.length ? sum / vals.length : 0 };
        }`,
        note: 'Add avg field',
      }),
    });
    expect(patchRes.status).toBe(200);
    const patched = (await patchRes.json()) as {
      tool: { version: string; versions: Array<{ version: string }> };
      sampleOutput: { avg: number };
    };
    expect(patched.sampleOutput.avg).toBe(4);
    expect(patched.tool.versions.length).toBe(1);
    expect(patched.tool.versions[0].version).toBe(v1Version);

    // 4. Toggle off -> removed from live Microkernel active capabilities, still listed as disabled
    const disableRes = await server1.app.request(`/api/v2/tools/${toolId}/toggle`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled: false }),
    });
    expect(disableRes.status).toBe(200);
    expect(server1.kernel.listActiveCapabilities().some((c) => c.id === toolId)).toBe(false);

    // Toggle back on
    const enableRes = await server1.app.request(`/api/v2/tools/${toolId}/toggle`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled: true }),
    });
    expect(enableRes.status).toBe(200);
    expect(server1.kernel.listActiveCapabilities().some((c) => c.id === toolId)).toBe(true);

    // 5. Promote L1 -> L2 -> L3 (with trusted multi-case assertions verifying functional correctness!)
    const l2Res = await server1.app.request(`/api/v2/tools/${toolId}/promote`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        assertions: [
          { input: { values: [2, 4, 6] }, expected: { count: 3, sum: 12, avg: 4 } },
          { input: { values: [10, 20] }, expected: { count: 2, sum: 30, avg: 15 } },
        ],
      }),
    });
    expect(l2Res.status).toBe(200);
    expect(((await l2Res.json()) as { tool: { tier: string } }).tool.tier).toBe('L2_CAPSULE');

    const l3Res = await server1.app.request(`/api/v2/tools/${toolId}/promote`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ permissions: { fsReadPaths: ['.'], fsWritePaths: ['out'] } }),
    });
    expect(l3Res.status).toBe(202);
    const pending = await l3Res.json() as { preview: { pluginId: string; targetVersion: string } };
    expect(server1.kernel.listActiveCapabilities().find(c => c.id === toolId)?.tier).toBe('L2_CAPSULE');
    await server1.pluginBundleManager.approveUpgrade(pending.preview.pluginId, pending.preview.targetVersion);
    const l3Data = { tool: server1.toolManager.listAllTools().find(t => t.id === toolId)! };
    expect(l3Data.tool.tier).toBe('L3_RELEASE');
    expect(l3Data.tool.permissions!.fsWritePaths).toEqual(['out']);

    // 6. Rollback to v1Version
    const rbRes = await server1.app.request(`/api/v2/tools/${toolId}/rollback`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ version: v1Version }),
    });
    expect(rbRes.status).toBe(200);
    const rbData = (await rbRes.json()) as { tool: { tier: string; sourceCode: string } };
    expect(rbData.tool.tier).toBe('L1_FRAGMENT');
    expect(rbData.tool.sourceCode).not.toContain('avg');

    // 7. Full server restart: verify SQLite hydration re-mounts the tool automatically
    await server1.kernel.shutdown();
    server1.store.close();

    const server2 = new HarnessServerApp({
      dataDir,
      runtimeId: 'test-mod4-restarted',
      runtimeName: 'Test Mod4 Restarted',
      runtimeKind: 'local',
      masterSecret: 'secret-mod4-test',
    });
    await server2.init();

    const lease = server2.kernel.acquireLease();
    try {
      const invoked = await lease.invoke(
        'calc_stats',
        { values: [5, 15] },
        { taskId: 't1', nodeId: 'n1', toolCallId: 'tc1', workspaceDir: dataDir, runtimeId: 'r1' },
      );
      expect(invoked.output).toEqual({ count: 2, sum: 20 });
    } finally {
      await lease.release();
    }

    // 8. Delete cleanly
    const delRes = await server2.app.request(`/api/v2/tools/${toolId}`, { method: 'DELETE' });
    expect(delRes.status).toBe(200);
    expect(server2.kernel.listActiveCapabilities().some((c) => c.id === toolId)).toBe(false);
    expect(server2.store.getCustomTool(toolId)).toBeUndefined();

    await server2.kernel.shutdown();
    server2.store.close();
  });

  it('enforces Zero-Trust HostResourceBroker boundaries for L3 brokered tools', async () => {
    const dataDir = await makeTempDir('o-agent-mod4-l3-');
    const server = new HarnessServerApp({
      dataDir,
      runtimeId: 'test-l3',
      runtimeName: 'Test L3',
      runtimeKind: 'local',
      masterSecret: 'secret-mod4-l3',
    });
    await server.init();

    // Prepare a real file inside the tool sandbox workspace
    const sandboxWs = path.join(server.getDefaultWorkspacesRoot(), '_tool_sandbox');
    await fs.mkdir(sandboxWs, { recursive: true });
    await fs.writeFile(path.join(sandboxWs, 'hello.txt'), 'line1\nline2\nline3', 'utf8');

    const createRes = await server.app.request('/api/v2/tools/create', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'count_file_lines',
        description: 'Count lines of a workspace file via broker',
        tier: 'L3_RELEASE',
        sourceCode: `async (input, broker) => {
          const text = await broker.fs.read(String(input.path));
          return { lines: text.split(/\\r?\\n/).length };
        }`,
        sampleInput: { path: 'hello.txt' },
        permissions: { fsReadPaths: ['.'], fsWritePaths: [], netHttpsHosts: [] },
      }),
    });
    expect(createRes.status).toBe(200);
    const created = (await createRes.json()) as {
      tool: { id: string };
      sampleOutput: { lines: number };
    };
    expect(created.sampleOutput.lines).toBe(3);

    // Path traversal outside workspace MUST be blocked by HostResourceBroker
    const escapeRes = await server.app.request(`/api/v2/tools/${created.tool.id}/test`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ input: { path: '../../etc/passwd' } }),
    });
    expect(escapeRes.status).toBe(400);

    await server.kernel.shutdown();
    server.store.close();
  });
});
