import os from 'node:os';
import path from 'node:path';
import { promises as fs } from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import { buildBwrapArgs } from '@harness/kernel';
import type { ModelClient } from '@harness/provider';
import { HarnessServerApp } from '../src/app.js';
import { runRealAgentTurn } from '../src/agent-runner.js';

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
});

describe('DeepSeek Harness Parity: bwrap Fail-Closed Sandbox, Persisted EventLog, UI Artifact & Profiles', () => {
  it('enforces Fail-Closed bwrap policy, renders UI artifacts, persists SHA-256 event chain, and exports/imports secret-free profiles', async () => {
    const dirA = await fs.mkdtemp(path.join(os.tmpdir(), 'o-agent-dshA-'));
    const serverA = new HarnessServerApp({
      dataDir: dirA,
      runtimeId: 'dsh-server-a',
      runtimeName: 'DSH Parity A',
      runtimeKind: 'local',
      masterSecret: 'secret-dsh-a',
    });
    await serverA.init();
    cleanups.push(async () => {
      serverA.scheduler.stop();
      await serverA.kernel.shutdown();
      serverA.store.close();
      await fs.rm(dirA, { recursive: true, force: true }).catch(() => {});
    });

    // 1. Verify bwrap args generator & Fail-Closed behavior when bwrap unavailable
    const args = buildBwrapArgs('echo hi', '/tmp/ws', true);
    expect(args).toContain('--unshare-pid');
    expect(args).toContain('--unshare-net');
    expect(args).toContain('--bind');
    expect(args).toContain('/tmp/ws');

    if (process.platform !== 'linux') {
      await serverA.app.request('/api/v2/plugins/terminal/settings', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sandboxMode: 'bwrap', failClosed: true }),
      });
      const lease = serverA.kernel.acquireLease();
      try {
        await expect(
          lease.invoke(
            'run_command',
            { command: 'echo should-fail-closed' },
            { taskId: 't1', nodeId: 'n1', toolCallId: 'c1', workspaceDir: dirA, runtimeId: 'r1' },
          ),
        ).rejects.toThrow(/SANDBOX_UNAVAILABLE/);
      } finally {
        await lease.release();
      }
      // Restore to auto mode
      await serverA.app.request('/api/v2/plugins/terminal/settings', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sandboxMode: 'auto', failClosed: false }),
      });
    }

    // 2. Test render_ui interactive UI artifact + SQLite persisted SHA-256 Event Log
    const sessRes = await serverA.app.request('/api/v2/sessions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'UI & EventLog Test' }),
    });
    const { session } = (await sessRes.json()) as { session: { id: string } };
    const fullSess = serverA.store.getSession(session.id)!;

    let step = 0;
    const uiClient: ModelClient = {
      config: {
        id: 'mock_ui',
        name: 'Mock UI',
        kind: 'mock',
        baseUrl: 'http://mock',
        model: 'mock-ui',
        contextWindow: 64000,
      },
      async complete() {
        step++;
        if (step === 1) {
          return {
            content: '',
            toolCalls: [
              {
                id: 'tc_ui',
                name: 'render_ui',
                arguments: {
                  title: 'Latency Benchmark Chart',
                  html: '<div id="chart"><h1>Latency: 12ms</h1></div>',
                  height: 280,
                },
              },
            ],
            usage: { promptTokens: 100, completionTokens: 40, cachedPromptTokens: 60, totalTokens: 140 },
            finishReason: 'tool_calls',
            latencyMs: 5,
            model: 'mock-ui',
          };
        }
        return {
          content: '已为你渲染交互式延迟图表。',
          toolCalls: [],
          usage: { promptTokens: 120, completionTokens: 20, cachedPromptTokens: 80, totalTokens: 140 },
          finishReason: 'stop',
          latencyMs: 5,
          model: 'mock-ui',
        };
      },
    };

    const msg = await runRealAgentTurn({
      session: fullSess,
      userContent: '画一个延迟图表',
      modelClient: uiClient,
      kernel: serverA.kernel,
      bootstrap: serverA.bootstrap,
      toolManager: serverA.toolManager,
      scheduler: serverA.scheduler,
      approvalBroker: serverA.approvalBroker,
      interactionBroker: serverA.interactionBroker,
      uiArtifactsEnabled: true,
      store: serverA.store,
      signal: new AbortController().signal,
      emit: () => {},
    });

    const uiTrace = msg.toolCalls.find((t) => t.name === 'render_ui');
    expect(uiTrace?.status).toBe('done');
    expect((uiTrace?.output as { uiArtifact: { title: string } }).uiArtifact.title).toBe('Latency Benchmark Chart');

    const evtRes = await serverA.app.request(`/api/v2/events?taskId=${session.id}`);
    expect(evtRes.status).toBe(200);
    const evtData = (await evtRes.json()) as {
      events: Array<{ kind: string; digest: string; prefixHash: string }>;
      chain: { totalEvents: number; valid: boolean };
      stats: { totalTokens: number; cacheHitRate: number };
    };
    expect(evtData.chain.valid).toBe(true);
    expect(evtData.events.map((e) => e.kind)).toEqual(
      expect.arrayContaining(['task.created', 'turn.tool.result', 'task.completed']),
    );
    expect(evtData.stats.totalTokens).toBe(280);
    expect(evtData.stats.cacheHitRate).toBeGreaterThan(0.5);
    const url = `/api/v2/events?taskId=${session.id}&limit=2&afterId=`;
    let cursor = 'start';
    const replayed: string[] = [];
    for (let i = 0; i <= evtData.events.length; i++) {
      const page = await (await serverA.app.request(url + cursor)).json() as {
        events: Array<{ digest: string }>; nextCursor: string; hasMore: boolean;
      };
      expect(page.events.length).toBeLessThanOrEqual(2);
      replayed.push(...page.events.map(e => e.digest));
      cursor = page.nextCursor;
      if (!page.hasMore) break;
    }
    expect(replayed).toEqual(evtData.events.map(e => e.digest));
    expect((await serverA.app.request(url + 'unknown')).status).toBe(400);
    expect((await serverA.app.request('/api/v2/events?afterId=start&limit=-1')).status).toBe(400);

    const plugin = 'core:progress-advisor';
    expect(serverA.runtimeHooks.listIds()).toContain(plugin);
    await serverA.pluginCenter.togglePlugin(plugin, false);
    expect(serverA.runtimeHooks.listIds()).not.toContain(plugin);
    await serverA.pluginCenter.togglePlugin(plugin, true);
    expect(serverA.runtimeHooks.listIds().filter(id => id === plugin)).toHaveLength(1);

    // 3. Declarative Profile Export (zero secrets) -> Import into clean Server B!
    serverA.store.saveProvider(
      {
        id: 'prov_secret_check',
        name: 'DeepSeek Secret Check',
        kind: 'deepseek',
        baseUrl: 'https://api.deepseek.com/v1',
        model: 'deepseek-chat',
        contextWindow: 128000,
      },
      serverA.vault.encrypt('sk_NEVER_EXPORT_THIS_SECRET_999'),
      true,
    );
    await serverA.toolManager.createTool({
      name: 'square_num',
      description: 'Square a number',
      sourceCode: '(input) => ({ squared: Number(input.x) * Number(input.x) })',
      sampleInput: { x: 4 },
    });
    serverA.store.saveNote({
      id: 'note_p1',
      title: 'TS Style Guide',
      tags: ['ts'],
      content: 'Always keep modules small.',
      enabled: true,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });
    serverA.scheduler.createJob({
      name: 'Morning Check',
      cronExpression: '0 8 * * *',
      prompt: 'Check health',
      enabled: false,
    });

    const expRes = await serverA.app.request('/api/v2/profile/export');
    expect(expRes.status).toBe(200);
    const expText = await expRes.text();
    // Critical security invariant: NO API key leaks into exported profile!
    expect(expText).not.toContain('sk_NEVER_EXPORT_THIS_SECRET_999');
    const { profile } = JSON.parse(expText) as { profile: unknown };

    const dirB = await fs.mkdtemp(path.join(os.tmpdir(), 'o-agent-dshB-'));
    const serverB = new HarnessServerApp({
      dataDir: dirB,
      runtimeId: 'dsh-server-b',
      runtimeName: 'DSH Parity B',
      runtimeKind: 'local',
      masterSecret: 'secret-dsh-b',
    });
    await serverB.init();
    cleanups.push(async () => {
      serverB.scheduler.stop();
      await serverB.kernel.shutdown();
      serverB.store.close();
      await fs.rm(dirB, { recursive: true, force: true }).catch(() => {});
    });

    const impRes = await serverB.app.request('/api/v2/profile/import', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ profile }),
    });
    expect(impRes.status).toBe(200);
    const impData = (await impRes.json()) as {
      importedTools: number;
      importedNotes: number;
      importedAutomations: number;
    };
    expect(impData.importedTools).toBe(1);
    expect(impData.importedNotes).toBe(1);
    expect(impData.importedAutomations).toBe(1);
    expect(serverB.toolManager.listPublishedTools().find(t => t.id === 'square_num' || t.name === 'square_num')).toBeDefined();
  });
});
