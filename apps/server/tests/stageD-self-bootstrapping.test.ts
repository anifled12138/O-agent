import os from 'node:os';
import path from 'node:path';
import { promises as fs } from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import type { ModelClient } from '@harness/provider';
import { HarnessServerApp } from '../src/app.js';
import { runRealAgentTurn, type StreamEvent } from '../src/agent-runner.js';

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
});

describe('Stage D: Full Agent Self-Bootstrapping Closed Loop (L1->Self-Heal->L2, Approved L3, Skills, Cron)', () => {
  it('runs a complete multi-step self-bootstrapping loop with live approval gates for L3 & Cron', async () => {
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'o-agent-stageD-'));
    const server = new HarnessServerApp({
      dataDir,
      runtimeId: 'test-stageD',
      runtimeName: 'Test Stage D',
      runtimeKind: 'local',
      masterSecret: 'secret-stageD',
    });
    await server.init();
    cleanups.push(async () => {
      server.scheduler.stop();
      await server.kernel.shutdown();
      server.store.close();
      await fs.rm(dataDir, { recursive: true, force: true }).catch(() => {});
    });

    // Verify core:bootstrap plugin is registered & toggleable
    expect(server.pluginCenter.listPlugins().some((p) => p.id === 'core:bootstrap' && p.enabled)).toBe(true);

    const createSess = await server.app.request('/api/v2/sessions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Self-Bootstrap Closed Loop' }),
    });
    const { session } = (await createSess.json()) as { session: { id: string; workspaceDir: string } };
    const fullSession = server.store.getSession(session.id)!;

    // Seed a real file inside session workspace for our Agent-bootstrapped L3 plugin to read
    await fs.writeFile(path.join(fullSession.workspaceDir, 'scores.csv'), 'alice,80\nbob,95\ncarol,70', 'utf8');

    // Deterministic scripted ModelClient driving the full 7-step self-bootstrapping sequence!
    let turnStep = 0;
    const scriptedClient: ModelClient = {
      config: {
        id: 'scripted_d',
        name: 'Scripted Bootstrap Model',
        kind: 'mock',
        baseUrl: 'http://mock',
        model: 'mock-bootstrap',
        contextWindow: 64000,
      },
      async complete() {
        turnStep++;
        const usage = { promptTokens: 50, completionTokens: 20, cachedPromptTokens: 0, totalTokens: 70 };
        if (turnStep === 1) {
          // Step 1: Agent forges L1 pure tool `parse_scores`
          return {
            content: '',
            toolCalls: [
              {
                id: 'tc_1',
                name: 'create_tool',
                arguments: {
                  name: 'parse_scores',
                  description: 'Parse CSV name,score rows',
                  tier: 'L1_FRAGMENT',
                  sourceCode: `(input) => {
                    const rows = String(input.csv || '').trim().split(/\\r?\\n/).map(l => Number(l.split(',')[1]));
                    return { count: rows.length, sum: rows.reduce((a, b) => a + b, 0) };
                  }`,
                  sampleInput: { csv: 'a,10\nb,20' },
                },
              },
            ],
            usage,
            finishReason: 'tool_calls' as const,
            latencyMs: 5,
            model: 'mock-bootstrap',
          };
        }
        if (turnStep === 2) {
          // Step 2: Agent inspects its own tool, then self-heals/upgrades it to also return `avg` and `max`!
          return {
            content: '',
            toolCalls: [
              { id: 'tc_2a', name: 'inspect_tool', arguments: { nameOrId: 'parse_scores' } },
              {
                id: 'tc_2b',
                name: 'update_tool',
                arguments: {
                  nameOrId: 'parse_scores',
                  note: 'Add avg and max fields',
                  sourceCode: `(input) => {
                    const rows = String(input.csv || '').trim().split(/\\r?\\n/).filter(Boolean).map(l => Number(l.split(',')[1]));
                    const sum = rows.reduce((a, b) => a + b, 0);
                    return { count: rows.length, sum, avg: rows.length ? sum / rows.length : 0, max: rows.length ? Math.max(...rows) : 0 };
                  }`,
                },
              },
            ],
            usage,
            finishReason: 'tool_calls' as const,
            latencyMs: 5,
            model: 'mock-bootstrap',
          };
        }
        if (turnStep === 3) {
          // Step 3: Agent promotes verified `parse_scores` from L1 -> L2 via multi-case functional assertions
          return {
            content: '',
            toolCalls: [
              {
                id: 'tc_3',
                name: 'promote_tool',
                arguments: {
                  nameOrId: 'parse_scores',
                  assertions: [
                    { input: { csv: 'a,10\nb,20' }, expected: { count: 2, sum: 30, avg: 15, max: 20 } },
                    { input: { csv: 'x,5\ny,15\nz,25' }, expected: { count: 3, sum: 45, avg: 15, max: 25 } },
                  ],
                },
              },
            ],
            usage,
            finishReason: 'tool_calls' as const,
            latencyMs: 5,
            model: 'mock-bootstrap',
          };
        }
        if (turnStep === 4) {
          // Step 4: Agent proposes an L3 Brokered workspace plugin (MUST trigger live user approval!)
          return {
            content: '',
            toolCalls: [
              {
                id: 'tc_4',
                name: 'create_tool',
                arguments: {
                  name: 'read_csv_stats',
                  description: 'Read a workspace CSV file via broker and count lines',
                  tier: 'L3_RELEASE',
                  sourceCode: `async (input, broker) => {
                    const raw = await broker.fs.read(String(input.path));
                    const lines = raw.trim().split(/\\r?\\n/).filter(Boolean);
                    return { path: input.path, rows: lines.length };
                  }`,
                  sampleInput: { path: 'scores.csv' },
                  permissions: { fsReadPaths: ['.'], fsWritePaths: [], netHttpsHosts: [] },
                },
              },
            ],
            usage,
            finishReason: 'tool_calls' as const,
            latencyMs: 5,
            model: 'mock-bootstrap',
          };
        }
        if (turnStep === 5) {
          // Step 5: Agent invokes its newly approved & hot-mounted L3 tool `read_csv_stats`!
          return {
            content: '',
            toolCalls: [{ id: 'tc_5', name: 'read_csv_stats', arguments: { path: 'scores.csv' } }],
            usage,
            finishReason: 'tool_calls' as const,
            latencyMs: 5,
            model: 'mock-bootstrap',
          };
        }
        if (turnStep === 6) {
          // Step 6: Agent crystallizes the workflow into a Skill AND registers a Cron automation (MUST trigger approval!)
          return {
            content: '',
            toolCalls: [
              {
                id: 'tc_6a',
                name: 'save_skill',
                arguments: {
                  name: 'csv-score-audit',
                  description: 'Audit student CSV score sheets using parse_scores and read_csv_stats',
                  instructions: '# CSV Score Audit\n1. Call read_csv_stats\n2. Call parse_scores',
                  scope: 'workspace',
                },
              },
              {
                id: 'tc_6b',
                name: 'register_automation',
                arguments: {
                  name: 'Weekly Score Audit',
                  cronExpression: '0 9 * * 1',
                  prompt: 'Use read_csv_stats on scores.csv and report summary',
                },
              },
            ],
            usage,
            finishReason: 'tool_calls' as const,
            latencyMs: 5,
            model: 'mock-bootstrap',
          };
        }
        return {
          content: '已完成全链路能力自举闭环！',
          toolCalls: [],
          usage,
          finishReason: 'stop' as const,
          latencyMs: 5,
          model: 'mock-bootstrap',
        };
      },
    };

    const approvalsTriggered: string[] = [];
    const events: StreamEvent[] = [];
    const abort = new AbortController();

    const assistantMsg = await runRealAgentTurn({
      session: fullSession,
      userContent: '帮我搭建一整套成绩单分析与定时巡检自举流水线',
      modelClient: scriptedClient,
      kernel: server.kernel,
      bootstrap: server.bootstrap,
      toolManager: server.toolManager,
      scheduler: server.scheduler,
      approvalBroker: server.approvalBroker,
      interactionBroker: server.interactionBroker,
      interactionEnabled: true,
      subagentEnabled: true,
      bootstrapEnabled: true,
      globalDataDir: dataDir,
      store: server.store,
      signal: abort.signal,
      emit: (ev) => {
        events.push(ev);
        if (ev.type === 'approval_required') {
          approvalsTriggered.push(`${ev.approval.toolName}:${ev.approval.reason}`);
          // Simulate user approving L3 plugin & Cron automation in UI
          setTimeout(() => {
            server.approvalBroker.resolve(ev.approval.id, 'allow');
          }, 10);
        }
      },
    });

    expect(assistantMsg.content).toContain('已完成全链路能力自举闭环');

    // Verify 3 security approval gates fired: L3 create_tool, independent L3 tool invocation, and register_automation
    expect(approvalsTriggered.length).toBe(3);
    expect(approvalsTriggered[0]).toContain('create_tool');
    expect(approvalsTriggered[0]).toContain('L3');
    expect(approvalsTriggered[1]).toContain('read_csv_stats');
    expect(approvalsTriggered[2]).toContain('register_automation');

    // Verify `parse_scores` evolved v1 -> v2 (self-healed) -> L2_CAPSULE with version history preserved
    const parseTool = server.toolManager.listPublishedTools().find(t => t.id === 'parse_scores' || t.name === 'parse_scores')!;
    expect(parseTool.tier).toBe('L2_CAPSULE');
    expect(parseTool.versions.length).toBe(2);
    expect(parseTool.sourceCode).toContain('avg');

    // Verify `read_csv_stats` L3 tool was persisted & executed cleanly (rows === 3)
    const l3Tool = server.toolManager.listPublishedTools().find(t => t.id === 'read_csv_stats' || t.name === 'read_csv_stats')!;
    expect(l3Tool.tier).toBe('L3_RELEASE');
    const l3Trace = assistantMsg.toolCalls.find((t) => t.name === 'read_csv_stats');
    expect(l3Trace?.status).toBe('done');
    expect((l3Trace?.output as { rows: number }).rows).toBe(3);

    // Verify Skill was crystallized into workspace & auto-discovered by workspace-context API!
    const ctxRes = await server.app.request(`/api/v2/sessions/${session.id}/workspace-context`);
    const ctx = (await ctxRes.json()) as { skills: Array<{ name: string }> };
    expect(ctx.skills.some((s) => s.name === 'csv-score-audit')).toBe(true);

    // Verify Automation was registered in SQLite scheduler!
    const jobs = server.store.listScheduledJobs();
    expect(jobs.some((j) => j.name === 'Weekly Score Audit' && j.cronExpression === '0 9 * * 1')).toBe(true);
  });
});
