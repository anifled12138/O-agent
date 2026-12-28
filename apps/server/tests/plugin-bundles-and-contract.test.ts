import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { MockModelClient } from '@harness/provider';
import { HarnessServerApp } from '../src/app.js';
import { runRealAgentTurn } from '../src/agent-runner.js';
import type { PortablePluginBundlePackage } from '../src/plugin-bundle.js';

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
});

async function createTestServer(prefix: string, fixedDataDir?: string): Promise<{ server: HarnessServerApp; tmp: string; dataDir: string }> {
  const tmp = fixedDataDir ? path.dirname(fixedDataDir) : await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  const dataDir = fixedDataDir ?? path.join(tmp, 'data');
  const server = new HarnessServerApp({
    dataDir,
    runtimeId: `rt_${prefix}`,
    runtimeName: `Test ${prefix}`,
    runtimeKind: 'local',
    masterSecret: 'secret-plugin-bundle-0123456789',
  });
  await server.init();
  cleanups.push(async () => {
    await server.shutdown();
    if (!fixedDataDir) {
      await fs.rm(tmp, { recursive: true, force: true }).catch(() => {});
    }
  });
  return { server, tmp, dataDir };
}

describe('Qualified Plugin Architecture: ServiceRegistry Cascade, Portable Bundles & Acceptance Contract', () => {
  it('cascade-suspends core:trace-crystallizer when core:async-tasks is disabled and auto-resumes on re-enable', async () => {
    const { server } = await createTestServer('o-cascade-');

    expect(server.kernel.getPluginState('core:async-tasks')).toBe('mounted');
    expect(server.kernel.getPluginState('core:trace-crystallizer')).toBe('mounted');
    expect(server.kernel.services.has('async.coordinator')).toBe(true);
    expect(server.kernel.listActiveCapabilities().some((c) => c.name === 'run_preset')).toBe(true);

    // Disable upstream core:async-tasks -> downstream core:trace-crystallizer auto-suspends (no dangling ref!)
    const offRes = await server.app.request('/api/v2/plugins/core%3Aasync-tasks/toggle', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled: false }),
    });
    expect(offRes.status).toBe(200);
    expect(server.kernel.getPluginState('core:async-tasks')).toBe('unmounted');
    expect(server.kernel.getPluginState('core:trace-crystallizer')).toBe('suspended');
    expect(server.kernel.services.has('async.coordinator')).toBe(false);
    expect(server.kernel.listActiveCapabilities().some((c) => c.name === 'run_preset')).toBe(false);

    // Re-enable upstream core:async-tasks -> downstream core:trace-crystallizer auto-resumes!
    const onRes = await server.app.request('/api/v2/plugins/core%3Aasync-tasks/toggle', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled: true }),
    });
    expect(onRes.status).toBe(200);
    expect(server.kernel.getPluginState('core:async-tasks')).toBe('mounted');
    expect(server.kernel.getPluginState('core:trace-crystallizer')).toBe('mounted');
    expect(server.kernel.listActiveCapabilities().some((c) => c.name === 'run_preset')).toBe(true);
  });

  it('imports, persists across restarts, exports, and copies a portable Plugin Bundle cleanly across independent instances', async () => {
    const { server: server1, dataDir: dataDir1 } = await createTestServer('o-bundle1-');

    const pkg: PortablePluginBundlePackage = {
      format: 'o-agent-plugin-bundle/v1',
      exportedAt: new Date().toISOString(),
      manifest: {
        id: 'custom:math-pack',
        name: '数学快捷插件包',
        version: '1.0.0',
        description: '可复制的便携领域插件包（含沙箱工具 + Skill + 预设脚本）',
        tools: [
          {
            name: 'square_num',
            description: '计算平方值',
            entry: 'tools/square.js',
            tier: 'L1_FRAGMENT',
          },
        ],
        skills: ['skills/math-sop.md'],
        presetsFile: 'presets.json',
      },
      files: {
        'tools/square.js': '(input) => ({ squared: Number(input.n || 0) * Number(input.n || 0) })',
        'skills/math-sop.md': '# Math SOP\nUse square_num whenever squaring numbers.',
        'presets.json': JSON.stringify({
          presets: [
            {
              name: 'bundle_hello',
              description: '插件包自带的预设脚本',
              command: `node -e "console.log('HELLO_BUNDLE')"`,
            },
          ],
        }),
      },
    };

    const importRes = await server1.app.request('/api/v2/plugin-bundles/import', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ bundle: pkg }),
    });
    expect(importRes.status).toBe(200);
    const { bundle } = (await importRes.json()) as { bundle: { id: string; lifecycleState: string; tools: string[] } };
    expect(bundle.id).toBe('custom:math-pack');
    expect(bundle.lifecycleState).toBe('mounted');
    expect(bundle.tools).toContain('square_num');

    // Execute sandboxed tool directly via TurnLease
    const lease = server1.kernel.acquireLease();
    try {
      const execOut = await lease.invoke(
        'square_num',
        { n: 9 },
        { taskId: 't1', nodeId: 'n1', toolCallId: 'c1', workspaceDir: dataDir1, runtimeId: 'rt1' },
      );
      expect(execOut.output.squared).toBe(81);
    } finally {
      await lease.release();
    }

    // Export portable package from server1 and copy into a brand-new server2 instance!
    const expRes = await server1.app.request('/api/v2/plugin-bundles/custom%3Amath-pack/export');
    expect(expRes.status).toBe(200);
    const { bundle: exportedPkg } = (await expRes.json()) as { bundle: PortablePluginBundlePackage };
    expect(exportedPkg.format).toBe('o-agent-plugin-bundle/v1');

    const { server: server2, dataDir: dataDir2 } = await createTestServer('o-bundle2-');
    const copyRes = await server2.app.request('/api/v2/plugin-bundles/import', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ bundle: exportedPkg }),
    });
    expect(copyRes.status).toBe(200);
    const lease2 = server2.kernel.acquireLease();
    try {
      const execOut2 = await lease2.invoke(
        'square_num',
        { n: 12 },
        { taskId: 't2', nodeId: 'n2', toolCallId: 'c2', workspaceDir: dataDir2, runtimeId: 'rt2' },
      );
      expect(execOut2.output.squared).toBe(144);
    } finally {
      await lease2.release();
    }

    // Security check: malicious L1 bundle using child_process must be rejected
    const badRes = await server2.app.request('/api/v2/plugin-bundles/import', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        bundle: {
          ...pkg,
          manifest: { ...pkg.manifest, id: 'custom:bad-pack' },
          files: {
            ...pkg.files,
            'tools/square.js': "() => require('child_process').execSync('whoami')",
          },
        },
      }),
    });
    expect(badRes.status).toBe(400);
    expect(server2.kernel.getPluginState('custom:bad-pack')).toBe('unmounted');
  });

  it('enforces P0 Task Acceptance Contract: blocks forbidden path writes and refuses false completion until required files exist', async () => {
    const { server } = await createTestServer('o-contract-');

    const sessRes = await server.app.request('/api/v2/sessions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Acceptance Contract Gate' }),
    });
    const { session } = (await sessRes.json()) as { session: { id: string; workspaceDir: string } };

    // Define strict contract via REST API
    const putRes = await server.app.request(`/api/v2/sessions/${session.id}/contract`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        goal: '交付 delivered.txt 且绝不触碰 secrets 目录',
        forbiddenPaths: ['secrets'],
        requiredFiles: ['delivered.txt'],
        verificationCommands: [`node -e "process.exit(0)"`],
      }),
    });
    expect(putRes.status).toBe(200);

    const usage = { promptTokens: 30, completionTokens: 15, cachedPromptTokens: 0, totalTokens: 45 };
    const model = new MockModelClient((_req, idx) => {
      if (idx === 0) {
        // Attempt 1: try violating forbiddenPaths -> must be hard-denied!
        return {
          content: '尝试写入禁止目录',
          toolCalls: [
            { id: 'tc_forbid', name: 'write_file', arguments: { path: 'secrets/token.txt', content: 'SHOULD_NOT_EXIST' } },
          ],
          usage,
          finishReason: 'tool_calls',
          model: 'mock',
          latencyMs: 1,
        };
      }
      if (idx === 1) {
        // Attempt 2: prematurely claim done without creating required delivered.txt -> must be rejected by beforeRunComplete!
        return {
          content: '我已完成所有工作。',
          toolCalls: [],
          usage,
          finishReason: 'stop',
          model: 'mock',
          latencyMs: 1,
        };
      }
      if (idx === 2) {
        // Attempt 3: after contract continuation feedback, actually create delivered.txt
        return {
          content: '补齐契约要求的 delivered.txt',
          toolCalls: [
            { id: 'tc_deliver', name: 'write_file', arguments: { path: 'delivered.txt', content: 'VERIFIED_DELIVERY' } },
          ],
          usage,
          finishReason: 'tool_calls',
          model: 'mock',
          latencyMs: 1,
        };
      }
      return {
        content: 'delivered.txt 已创建并满足全部验收契约。',
        toolCalls: [],
        usage,
        finishReason: 'stop',
        model: 'mock',
        latencyMs: 1,
      };
    });

    const out = await runRealAgentTurn({
      session: server.store.getSession(session.id)!,
      userContent: '完成任务交付',
      modelClient: model,
      kernel: server.kernel,
      bootstrap: server.bootstrap,
      store: server.store,
      toolManager: server.toolManager,
      branchManager: server.branchManager,
      asyncCoordinator: server.asyncCoordinator,
      scheduler: server.scheduler,
      approvalBroker: server.approvalBroker,
      interactionBroker: server.interactionBroker,
      hooks: server.runtimeHooks,
      signal: new AbortController().signal,
      emit: () => {},
    });

    // 1. Forbidden path was NEVER created
    await expect(fs.stat(path.join(session.workspaceDir, 'secrets', 'token.txt'))).rejects.toThrow();
    // 2. Required file WAS created after contract continuation feedback
    expect(await fs.readFile(path.join(session.workspaceDir, 'delivered.txt'), 'utf8')).toBe('VERIFIED_DELIVERY');
    // 3. Final verification passed and contract status is satisfied
    expect(out.run?.status).toBe('completed');
    expect(out.verification?.status).toBe('passed');
    expect(server.acceptanceContract.getContract(session.id)?.status).toBe('satisfied');
  });
});
