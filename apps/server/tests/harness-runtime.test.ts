import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { newId, type RunRecord, type ToolInvocationRecord } from '@harness/protocol';
import { MockModelClient } from '@harness/provider';
import { HarnessServerApp } from '../src/app.js';
import { runRealAgentTurn } from '../src/agent-runner.js';
import { exitCodeForRunStatus } from '../src/cli.js';
import { CronScheduler } from '../src/scheduler.js';

describe('Harness Runtime Durability & Semantics (H02, H14, H15, Cross-Turn Tool History, CLI Safety)', () => {
  it('preserves full tool_calls and tool_result history across separate user turns (no cross-turn amnesia)', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'srv-crossturn-'));
    const wsDir = path.join(tmp, 'ws');
    await fs.mkdir(wsDir, { recursive: true });
    await fs.writeFile(path.join(wsDir, 'secret-fact.txt'), 'EXACT_TOKEN=ALPHA_9981', 'utf8');

    const srv = new HarnessServerApp({
      dataDir: path.join(tmp, 'data'),
      runtimeId: 'srv_ct',
      runtimeName: 'Test Server',
      runtimeKind: 'local',
      masterSecret: 'test-secret-0123456789abcdef',
    });
    await srv.init();

    try {
      const now = new Date().toISOString();
      const session = {
        id: newId('sess'),
        title: 'Cross-turn Memory Test',
        providerId: null,
        model: null,
        executionNodeId: srv.config.runtimeId,
        workspaceDir: wsDir,
        permissionProfile: 'workspace_auto' as const,
        status: 'idle' as const,
        planSteps: [],
        createdAt: now,
        updatedAt: now,
      };
      srv.store.saveSession(session);

      // Turn 1: model calls read_file, then gives a vague final text without repeating the token
      const turn1Model = new MockModelClient((_req, idx) =>
        idx === 0
          ? {
              content: '我去读取 secret-fact.txt',
              toolCalls: [{ id: 'tc_read_secret', name: 'read_file', arguments: { path: 'secret-fact.txt' } }],
              usage: { promptTokens: 40, completionTokens: 15, cachedPromptTokens: 0, totalTokens: 55 },
              finishReason: 'tool_calls',
              model: 'mock',
              latencyMs: 1,
            }
          : {
              content: '已读取完毕。',
              toolCalls: [],
              usage: { promptTokens: 60, completionTokens: 10, cachedPromptTokens: 0, totalTokens: 70 },
              finishReason: 'stop',
              model: 'mock',
              latencyMs: 1,
            },
      );

      await runRealAgentTurn({
        session,
        userContent: '读一下 secret-fact.txt',
        modelClient: turn1Model,
        kernel: srv.kernel,
        bootstrap: srv.bootstrap,
        approvalBroker: srv.approvalBroker,
        store: srv.store,
        signal: new AbortController().signal,
        emit: () => {},
      });

      // Turn 2: inspect the exact messages passed to the LLM — MUST contain Turn 1's tool_call AND tool_result!
      let capturedTurn2Messages: Array<{ role: string; content: string; toolCallId?: string; toolCalls?: unknown[] }> = [];
      const turn2Model = new MockModelClient((req) => {
        capturedTurn2Messages = req.messages.map((m) => ({
          role: m.role,
          content: m.content,
          toolCallId: m.toolCallId,
          toolCalls: m.toolCalls,
        }));
        return {
          content: '上一轮工具结果里显示 EXACT_TOKEN=ALPHA_9981',
          toolCalls: [],
          usage: { promptTokens: 80, completionTokens: 15, cachedPromptTokens: 0, totalTokens: 95 },
          finishReason: 'stop',
          model: 'mock',
          latencyMs: 1,
        };
      });

      const msg2 = await runRealAgentTurn({
        session,
        userContent: '刚才文件里的 EXACT_TOKEN 是什么？',
        modelClient: turn2Model,
        kernel: srv.kernel,
        bootstrap: srv.bootstrap,
        approvalBroker: srv.approvalBroker,
        store: srv.store,
        signal: new AbortController().signal,
        emit: () => {},
      });

      expect(msg2.run?.status).toBe('completed');
      const hasAssistantToolCall = capturedTurn2Messages.some(
        (m) => m.role === 'assistant' && Array.isArray(m.toolCalls) && m.toolCalls.length === 1,
      );
      const hasToolResult = capturedTurn2Messages.some(
        (m) => m.role === 'tool' && m.toolCallId === 'tc_read_secret' && m.content.includes('ALPHA_9981'),
      );
      expect(hasAssistantToolCall).toBe(true);
      expect(hasToolResult).toBe(true);
    } finally {
      await srv.shutdown();
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  it('H02 & H14 & CLI Safety: marks dead/expired runs as interrupted on restart, enforces single lease, and never clobbers live runs from CLI', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'srv-h02-'));
    const dataDir = path.join(tmp, 'data');

    const srv1 = new HarnessServerApp({
      dataDir,
      runtimeId: 'node_primary',
      runtimeName: 'Primary',
      runtimeKind: 'local',
      masterSecret: 'test-secret-0123456789abcdef',
    });
    await srv1.init();

    const now = new Date().toISOString();
    const deadSessId = newId('sess');
    const liveSessId = newId('sess');

    // 1. Seed a crashed run owned by a dead PID + expired lease
    srv1.store.saveSession({
      id: deadSessId,
      title: 'Crashed Task',
      providerId: null,
      model: null,
      executionNodeId: 'node_primary',
      workspaceDir: tmp,
      permissionProfile: 'workspace_auto',
      status: 'running',
      planSteps: [],
      createdAt: now,
      updatedAt: now,
    });
    const deadRun: RunRecord = {
      id: 'run_crashed_1',
      sessionId: deadSessId,
      status: 'running',
      budget: {
        maxSteps: 30,
        maxModelRequests: 40,
        maxConsecutiveFailures: 4,
        maxNoProgressSteps: 5,
      },
      usage: {
        steps: 2,
        modelRequests: 2,
        promptTokens: 100,
        completionTokens: 20,
        cachedPromptTokens: 0,
        totalTokens: 120,
        elapsedMs: 1500,
        consecutiveFailures: 0,
        noProgressSteps: 0,
      },
      ownerRuntimeId: 'node_primary',
      ownerPid: 9999999,
      workspaceDir: tmp,
      userPrompt: 'Long task',
      createdAt: now,
      updatedAt: now,
    };
    srv1.store.runtime.saveRun(deadRun);
    const inFlightInv: ToolInvocationRecord = {
      id: 'inv_inflight_1',
      runId: deadRun.id,
      sessionId: deadSessId,
      toolCallId: 'tc_write_1',
      toolName: 'write_file',
      argsDigest: 'sha256:abc',
      argsJson: '{"path":"a.ts"}',
      effectClass: 'compensatable',
      status: 'running',
      startedAt: now,
    };
    srv1.store.runtime.saveToolInvocation(inFlightInv);

    // 2. Seed a LIVE run owned by another live process (current PID, unexpired lease)
    srv1.store.saveSession({
      id: liveSessId,
      title: 'Live Foreign Task',
      providerId: null,
      model: null,
      executionNodeId: 'node_live_server',
      workspaceDir: tmp,
      permissionProfile: 'workspace_auto',
      status: 'running',
      planSteps: [],
      createdAt: now,
      updatedAt: now,
    });
    srv1.store.runtime.saveRun({
      ...deadRun,
      id: 'run_live_foreign',
      sessionId: liveSessId,
      ownerRuntimeId: 'node_live_server',
      ownerPid: process.pid,
    });
    const acquired1 = srv1.store.runtime.acquireRunLease({
      runId: 'run_live_foreign',
      sessionId: liveSessId,
      ownerRuntimeId: 'node_live_server',
      ownerPid: process.pid,
      acquiredAt: now,
      heartbeatAt: now,
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    });
    expect(acquired1).toBe(true);

    // H14: second node trying to acquire lease for the SAME session must be rejected!
    const acquired2 = srv1.store.runtime.acquireRunLease({
      runId: 'run_competing_node',
      sessionId: liveSessId,
      ownerRuntimeId: 'node_second',
      ownerPid: process.pid,
      acquiredAt: now,
      heartbeatAt: now,
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    });
    expect(acquired2).toBe(false);

    // Simulate CLI opening the same DB in readOnly mode -> MUST NOT touch either session!
    const cliReadOnly = new HarnessServerApp({
      dataDir,
      runtimeId: 'cli_readonly',
      runtimeName: 'CLI',
      runtimeKind: 'local',
      masterSecret: 'test-secret-0123456789abcdef',
    });
    await cliReadOnly.init({ readOnly: true });
    expect(cliReadOnly.store.getSession(deadSessId)?.status).toBe('running');
    expect(cliReadOnly.store.getSession(liveSessId)?.status).toBe('running');
    await cliReadOnly.shutdown();

    // Simulate Primary server restarting -> dead run becomes `interrupted`, live foreign run stays `running`!
    await srv1.shutdown();
    const srv2 = new HarnessServerApp({
      dataDir,
      runtimeId: 'node_primary',
      runtimeName: 'Primary Restarted',
      runtimeKind: 'local',
      masterSecret: 'test-secret-0123456789abcdef',
    });
    await srv2.init();

    try {
      expect(srv2.store.runtime.getRun('run_crashed_1')?.status).toBe('interrupted');
      expect(srv2.store.getSession(deadSessId)?.status).toBe('interrupted');
      expect(srv2.store.runtime.listToolInvocationsByRun('run_crashed_1')[0].status).toBe('interrupted');

      // Live foreign session was NOT clobbered!
      expect(srv2.store.runtime.getRun('run_live_foreign')?.status).toBe('running');
      expect(srv2.store.getSession(liveSessId)?.status).toBe('running');

      // Verify /api/v2/sessions/:id/runs & /steer endpoints work end-to-end
      const runsRes = await srv2.app.request(`/api/v2/sessions/${deadSessId}/runs`);
      expect(runsRes.status).toBe(200);
      const runsData = (await runsRes.json()) as { runs: RunRecord[]; latestInvocations: ToolInvocationRecord[] };
      expect(runsData.runs[0].status).toBe('interrupted');
      expect(runsData.latestInvocations[0].status).toBe('interrupted');

      const steerRes = await srv2.app.request(`/api/v2/sessions/${deadSessId}/steer`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ content: '恢复时先核实 a.ts 是否已写入', mode: 'steer' }),
      });
      expect(steerRes.status).toBe(200);
      expect(await steerRes.json()).toMatchObject({ delivery: 'queued_for_resume' });
    } finally {
      await srv2.shutdown();
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  it('H15 & CLI exit codes: records budget_exhausted honestly on scheduled jobs and maps CLI exit codes', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'srv-h15-'));
    const srv = new HarnessServerApp({
      dataDir: path.join(tmp, 'data'),
      runtimeId: 'srv_h15',
      runtimeName: 'Cron Test',
      runtimeKind: 'local',
      masterSecret: 'test-secret-0123456789abcdef',
    });
    await srv.init();

    try {
      const scheduler = new CronScheduler(srv.store, async () => ({
        sessionId: 'sess_cron',
        summary: '达到步数上限',
        runStatus: 'budget_exhausted',
      }));
      const job = scheduler.createJob({
        name: 'Nightly Audit',
        cronExpression: '0 2 * * *',
        prompt: 'Audit repo',
      });
      const finished = await scheduler.runJob(job.id);
      expect(finished.lastStatus).toBe('budget_exhausted');
      expect(srv.store.getScheduledJob(job.id)?.lastStatus).toBe('budget_exhausted');

      expect(exitCodeForRunStatus('completed')).toBe(0);
      expect(exitCodeForRunStatus('budget_exhausted')).toBe(2);
      expect(exitCodeForRunStatus('waiting_approval')).toBe(3);
      expect(exitCodeForRunStatus('failed')).toBe(1);
    } finally {
      await srv.shutdown();
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });
});
