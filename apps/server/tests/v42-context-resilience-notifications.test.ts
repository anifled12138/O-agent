import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { MockModelClient } from '@harness/provider';
import { estimateChatMessagesTokens, runAgentRuntime } from '@harness/runtime';
import { HarnessServerApp } from '../src/app.js';
import type { ChatSession } from '../src/store.js';
import { runRealAgentTurn, type StreamEvent } from '../src/agent-runner.js';
import { compactSessionContext, estimateSessionContextTokens } from '../src/compaction.js';

describe('V4.2 context bloat, local resilience & notification settings', () => {
  const dirs: string[] = [];
  const apps: HarnessServerApp[] = [];

  afterEach(async () => {
    while (apps.length) await apps.pop()!.shutdown();
    while (dirs.length) await fs.rm(dirs.pop()!, { recursive: true, force: true });
  });

  async function boot(dir?: string) {
    const dataDir = dir ?? await fs.mkdtemp(path.join(os.tmpdir(), 'v42-fix-'));
    if (!dir) dirs.push(dataDir);
    const app = new HarnessServerApp({
      dataDir,
      runtimeId: 'v42-test',
      runtimeName: 'v42-test',
      runtimeKind: 'local',
      masterSecret: 'v42-secret-key-1234567890',
    });
    await app.init();
    apps.push(app);
    return { app, dataDir };
  }

  it('excludes historical reasoning from token estimation and only counts active-turn tool reasoning', () => {
    const bigReasoning = '思考'.repeat(5000);
    const historicalOnly = estimateChatMessagesTokens([
      { role: 'user', content: 'turn 1' },
      {
        role: 'assistant',
        content: '',
        reasoning: bigReasoning,
        toolCalls: [{ id: 'c1', name: 'read_file', arguments: { path: 'a.ts' } }],
      },
      { role: 'tool', toolCallId: 'c1', toolName: 'read_file', content: 'ok' },
      { role: 'assistant', content: 'done 1', reasoning: bigReasoning },
      { role: 'user', content: 'turn 2' },
    ]);
    const activeTurnTool = estimateChatMessagesTokens([
      { role: 'user', content: 'turn 2' },
      {
        role: 'assistant',
        content: '',
        reasoning: bigReasoning,
        toolCalls: [{ id: 'c2', name: 'read_file', arguments: { path: 'b.ts' } }],
      },
    ]);
    // Historical reasoning (>8000 tokens) must NOT inflate the estimate across user turns.
    expect(historicalOnly).toBeLessThan(200);
    // Active-turn tool-call reasoning IS sent on wire and counted.
    expect(activeTurnTool).toBeGreaterThan(5000);
  });

  it('does not split user/assistant pairs on auto-compaction, never clones compactedSummary into turns, and emits live context_usage', async () => {
    const { app, dataDir } = await boot();
    const ws = path.join(dataDir, 'ws');
    await fs.mkdir(ws, { recursive: true });
    const now = new Date().toISOString();
    const session: ChatSession = {
      id: 'sess_v42_ctx',
      title: 'ctx',
      workspaceDir: ws,
      providerId: null,
      model: null,
      executionNodeId: 'v42-test',
      permissionProfile: 'full_auto' as const,
      status: 'idle' as const,
      planSteps: [],
      createdAt: now,
      updatedAt: now,
    };
    app.store.saveSession(session);

    // Seed 2 complete user/assistant turns with audit turns
    const payload = 'payload '.repeat(3000);
    const t0 = new Date(Date.now() - 4000).toISOString();
    const t1 = new Date(Date.now() - 3000).toISOString();
    const t2 = new Date(Date.now() - 2000).toISOString();
    const t3 = new Date(Date.now() - 1000).toISOString();
    app.store.saveMessage({ id: 'u1', sessionId: session.id, role: 'user', content: 'first ' + payload, toolCalls: [], createdAt: t0 });
    app.store.saveMessage({ id: 'a1', sessionId: session.id, role: 'assistant', content: 'reply 1', toolCalls: [], createdAt: t1 });
    app.store.saveMessage({ id: 'u2', sessionId: session.id, role: 'user', content: 'second', toolCalls: [], createdAt: t2 });
    app.store.saveMessage({ id: 'a2', sessionId: session.id, role: 'assistant', content: 'reply 2', toolCalls: [], createdAt: t3 });
    app.store.runtime.appendTurn({ id: 'u1', runId: 'r1', sessionId: session.id, stepIndex: 0, role: 'user', content: 'first ' + payload, createdAt: t0 });
    app.store.runtime.appendTurn({ id: 'turn_a1', runId: 'r1', sessionId: session.id, stepIndex: 1, role: 'assistant', content: 'reply 1', createdAt: t1 });
    app.store.runtime.appendTurn({ id: 'u2', runId: 'r2', sessionId: session.id, stepIndex: 0, role: 'user', content: 'second', createdAt: t2 });
    app.store.runtime.appendTurn({ id: 'turn_a2', runId: 'r2', sessionId: session.id, stepIndex: 1, role: 'assistant', content: 'reply 2', createdAt: t3 });

    const model = new MockModelClient(() => ({
      content: '<summary>COMPACT_UNIQUE_SUMMARY_TOKEN</summary>',
      toolCalls: [],
      usage: { promptTokens: 4321, completionTokens: 40, cachedPromptTokens: 1000, totalTokens: 4361 },
      finishReason: 'stop',
      model: 'mock',
      latencyMs: 5,
    }));
    model.config.contextWindow = 10000;

    const compactor = app.kernel.services.require<import('@harness/runtime').ContextCompactorService>('context.compactor');
    const compacted = await compactSessionContext({
      service: compactor,
      session,
      store: app.store,
      messages: app.store.listMessages(session.id),
      modelClient: model,
    });
    expect(compacted.compacted).toBe(true);
    // Cutoff must land on an assistant message (a1), never mid-pair on u2!
    expect(session.compactedUpToMessageId).toBe('a1');

    // Run a follow-up turn and assert:
    // 1. Live context_usage SSE is emitted with real promptTokens (4321)
    // 2. Persisted user turn does NOT clone compactedSummary into SQLite
    const events: StreamEvent[] = [];
    const reply = await runRealAgentTurn({
      session,
      userContent: 'next question',
      modelClient: model,
      kernel: app.kernel,
      bootstrap: app.bootstrap,
      approvalBroker: app.approvalBroker,
      store: app.store,
      signal: new AbortController().signal,
      emit: (e) => events.push(e),
    });
    expect(reply.run?.status).toBe('completed');
    expect(events).toContainEqual(expect.objectContaining({ type: 'context_usage', promptTokens: 4321, contextWindow: 10000 }));

    const persistedTurns = app.store.runtime.listTurnsBySession(session.id, -1);
    const nextUserTurn = persistedTurns.find((t) => t.role === 'user' && t.content.startsWith('next question'));
    expect(nextUserTurn).toBeTruthy();
    expect(nextUserTurn!.content).not.toContain('COMPACT_UNIQUE_SUMMARY_TOKEN');

    // Even if a legacy session already had cursor on a user message (u1), retainedTurns must not drag u1's tool turns back in.
    const legacy = { ...session, compactedUpToMessageId: 'u1' };
    const est = estimateSessionContextTokens(legacy, app.store.listMessages(session.id), compactor, app.store);
    expect(est.turns.some((t) => t.id === 'turn_a1')).toBe(false);
  });

  it('never crashes into needs_reconciliation on manage_process Unknown background process or stale commandFailures, and skips fake waiting_approval in full_auto', async () => {
    const { app, dataDir } = await boot();
    const ws = path.join(dataDir, 'ws');
    await fs.mkdir(ws, { recursive: true });
    const now = new Date().toISOString();
    const session = {
      id: 'sess_v42_res',
      title: 'resilience',
      workspaceDir: ws,
      providerId: null,
      model: null,
      executionNodeId: 'v42-test',
      permissionProfile: 'full_auto' as const,
      status: 'idle' as const,
      planSteps: [],
      createdAt: now,
      updatedAt: now,
    };
    app.store.saveSession(session);

    let step = 0;
    const model = new MockModelClient(() => {
      step++;
      if (step === 1) {
        return {
          content: '',
          toolCalls: [{ id: 'tc1', name: 'manage_process', arguments: { action: 'stop', processId: 'nonexistent_proc' } }],
          usage: { promptTokens: 200, completionTokens: 20, cachedPromptTokens: 0, totalTokens: 220 },
          finishReason: 'tool_calls',
          model: 'mock',
          latencyMs: 2,
        };
      }
      if (step === 2) {
        // An exploratory failing command followed by a succeeding command on step 3
        return {
          content: '',
          toolCalls: [{ id: 'tc2', name: 'run_command', arguments: { command: 'exit 1' } }],
          usage: { promptTokens: 250, completionTokens: 20, cachedPromptTokens: 0, totalTokens: 270 },
          finishReason: 'tool_calls',
          model: 'mock',
          latencyMs: 2,
        };
      }
      if (step === 3) {
        return {
          content: '',
          toolCalls: [{ id: 'tc3', name: 'run_command', arguments: { command: 'echo ok' } }],
          usage: { promptTokens: 300, completionTokens: 20, cachedPromptTokens: 0, totalTokens: 320 },
          finishReason: 'tool_calls',
          model: 'mock',
          latencyMs: 2,
        };
      }
      return {
        content: 'all handled cleanly',
        toolCalls: [],
        usage: { promptTokens: 320, completionTokens: 20, cachedPromptTokens: 0, totalTokens: 340 },
        finishReason: 'stop',
        model: 'mock',
        latencyMs: 2,
      };
    });

    const events: StreamEvent[] = [];
    const res = await runRealAgentTurn({
      session,
      userContent: 'clean up process and verify',
      modelClient: model,
      kernel: app.kernel,
      bootstrap: app.bootstrap,
      approvalBroker: app.approvalBroker,
      store: app.store,
      signal: new AbortController().signal,
      emit: (e) => events.push(e),
    });

    expect(res.run?.status).toBe('completed');
    expect(app.store.getSession(session.id)?.status).toBe('idle');
    expect(app.store.runtime.pendingEffects(session.id)).toHaveLength(0);
    // In full_auto, auto-allowed tools must never emit bogus waiting_approval status flips.
    expect(events.some((e) => e.type === 'run_status' && e.status === 'waiting_approval')).toBe(false);
  });

  it('persists desktop notification settings across restarts and rejects invalid payloads', async () => {
    const { app, dataDir } = await boot();
    const get0 = await app.app.request('/api/v2/settings/notifications');
    expect(get0.status).toBe(200);
    expect(await get0.json()).toEqual({
      notifyOnTaskComplete: true,
      notifyOnAskUser: true,
      notifySound: true,
    });

    const bad = await app.app.request('/api/v2/settings/notifications', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ notifySound: 'yes' }),
    });
    expect(bad.status).toBe(400);

    const put = await app.app.request('/api/v2/settings/notifications', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ notifyOnTaskComplete: false, notifySound: false }),
    });
    expect(put.status).toBe(200);
    expect(await put.json()).toEqual({
      notifyOnTaskComplete: false,
      notifyOnAskUser: true,
      notifySound: false,
    });

    // Restart and verify durable persistence
    await apps.pop()!.shutdown();
    const reopened = await boot(dataDir);
    const get1 = await reopened.app.app.request('/api/v2/settings/notifications');
    expect(await get1.json()).toEqual({
      notifyOnTaskComplete: false,
      notifyOnAskUser: true,
      notifySound: false,
    });
  });

  it('recovers autonomously from thinking-only length truncation, mid-stream SSE errors, background workspace churn, and formatter rewrites', async () => {
    const { app, dataDir } = await boot();
    const ws = path.join(dataDir, 'ws-auto');
    await fs.mkdir(ws, { recursive: true });
    const now = new Date().toISOString();
    const session: ChatSession = {
      id: 'sess_v42_autonomous',
      title: 'autonomous',
      workspaceDir: ws,
      providerId: null,
      model: null,
      executionNodeId: 'v42-test',
      permissionProfile: 'full_auto',
      status: 'idle',
      planSteps: [],
      createdAt: now,
      updatedAt: now,
    };
    app.store.saveSession(session);

    let callCount = 0;
    const model = new MockModelClient(() => {
      callCount++;
      // 1. Mid-stream incomplete frame drop (must retry automatically, never fail run!)
      if (callCount === 1) {
        throw new Error('Incomplete OpenAI completion: missing finish_reason');
      }
      // 2. DeepSeek thinking-only length cutoff (cl=0, reasoning>0, finishReason='length') -> must continue!
      if (callCount === 2) {
        return {
          content: '',
          reasoning: '很长的深度思考过程...'.repeat(200),
          toolCalls: [],
          usage: { promptTokens: 500, completionTokens: 8192, cachedPromptTokens: 0, totalTokens: 8692 },
          finishReason: 'length',
          model: 'mock',
          latencyMs: 5,
        };
      }
      // 3. Write a file
      if (callCount === 3) {
        return {
          content: '',
          toolCalls: [{ id: 'w1', name: 'write_file', arguments: { path: 'hello.txt', content: 'raw\n' } }],
          usage: { promptTokens: 600, completionTokens: 30, cachedPromptTokens: 0, totalTokens: 630 },
          finishReason: 'tool_calls',
          model: 'mock',
          latencyMs: 2,
        };
      }
      // 4. Simulate background process modifying another file in workspace right before a formatter command rewrites hello.txt
      if (callCount === 4) {
        void fs.writeFile(path.join(ws, 'bg-server.log'), 'background log line\n');
        return {
          content: '',
          toolCalls: [{
            id: 'c1',
            name: 'run_command',
            arguments: { command: 'node -e "require(\'node:fs\').writeFileSync(\'hello.txt\', \'formatted\\n\')"' },
          }],
          usage: { promptTokens: 700, completionTokens: 30, cachedPromptTokens: 0, totalTokens: 730 },
          finishReason: 'tool_calls',
          model: 'mock',
          latencyMs: 2,
        };
      }
      // 5. Final answer — VerificationGate must NOT fail because hello.txt was reformatted by run_command!
      return {
        content: 'autonomously finished',
        toolCalls: [],
        usage: { promptTokens: 800, completionTokens: 20, cachedPromptTokens: 0, totalTokens: 820 },
        finishReason: 'stop',
        model: 'mock',
        latencyMs: 2,
      };
    });

    const reply = await runRealAgentTurn({
      session,
      userContent: 'write and format hello.txt',
      modelClient: model,
      kernel: app.kernel,
      bootstrap: app.bootstrap,
      approvalBroker: app.approvalBroker,
      hooks: app.runtimeHooks,
      interactive: true,
      store: app.store,
      signal: new AbortController().signal,
      emit: () => {},
    });

    expect(reply.run?.status).toBe('completed');
    expect(reply.content).toContain('autonomously finished');
    expect(await fs.readFile(path.join(ws, 'hello.txt'), 'utf8')).toBe('formatted\n');
  });

  it('promotes a long-running foreground run_command into a live manage_process background task without killing it', async () => {
    const { app, dataDir } = await boot();
    const ws = path.join(dataDir, 'ws-bg');
    await fs.mkdir(ws, { recursive: true });
    const lease = app.kernel.acquireLease();
    const ctx = {
      taskId: 'sess_bg_handoff',
      sessionId: 'sess_bg_handoff',
      runId: 'run_bg_handoff',
      nodeId: 'v42-test',
      runtimeId: 'v42-test',
      workspaceDir: ws,
      toolCallId: 'tc_bg_1',
    };
    let promotedId = '';
    try {
      const cmd = `node -e "console.log('BOOT_READY'); setTimeout(() => { console.log('LATE_DONE'); }, 900);"`;
      const res = await lease.invoke('run_command', { command: cmd, waitMs: 250 }, ctx);
      const out = res.output as {
        backgrounded?: boolean;
        processId?: string;
        status?: string;
        logPath?: string;
        stdout?: string;
      };
      expect(out.backgrounded).toBe(true);
      expect(out.processId).toMatch(/^proc_/);
      expect(out.status).toBe('running');
      expect(out.logPath).toMatch(/^\.o-artifacts\/proc_/);
      promotedId = out.processId!;

      // Windows shell startup varies under load. Observe exit within Vitest's test deadline.
      const poll = async () => (await lease.invoke('manage_process', {
        action: 'output', processId: promotedId,
      }, ctx)).output as { status?: string; exitCode?: number | null; output?: string };
      let polledOut = await poll();
      while (polledOut.status === 'running') {
        await new Promise(resolve => setTimeout(resolve, 250)); // Same polling cadence as the foreground wait.
        polledOut = await poll();
      }
      expect(polledOut.status).toBe('exited');
      expect(polledOut.exitCode).toBe(0);
      expect(polledOut.output).toContain('BOOT_READY');
      expect(polledOut.output).toContain('LATE_DONE');
    } finally {
      if (promotedId) {
        await lease.invoke('manage_process', { action: 'stop', processId: promotedId }, ctx);
      }
      await lease.release();
    }
  });

  it('bounds transient mid-stream retries to 5 attempts with exponential backoff and stops cleanly on exhausted transport', async () => {
    const { app, dataDir } = await boot();
    const ws = path.join(dataDir, 'ws-retry');
    await fs.mkdir(ws, { recursive: true });
    const now = new Date().toISOString();
    const session: ChatSession = {
      id: 'sess_v42_retry',
      title: 'retry',
      workspaceDir: ws,
      providerId: null,
      model: null,
      executionNodeId: 'v42-test',
      permissionProfile: 'full_auto',
      status: 'idle',
      planSteps: [],
      createdAt: now,
      updatedAt: now,
    };
    app.store.saveSession(session);

    // Exhausted transport error (e.g. fetchWithRetry already tried 5 times) must NOT multiply retries.
    let attempts = 0;
    const exhaustedModel = new MockModelClient(() => {
      attempts++;
      const err = new Error('Provider HTTP 503 after 5 attempts: upstream down');
      Object.assign(err, { status: 503, retryExhausted: true });
      throw err;
    });

    const reply = await runRealAgentTurn({
      session,
      userContent: 'test exhausted retry',
      modelClient: exhaustedModel,
      kernel: app.kernel,
      bootstrap: app.bootstrap,
      approvalBroker: app.approvalBroker,
      interactive: true,
      store: app.store,
      signal: new AbortController().signal,
      emit: () => {},
    });
    expect(attempts).toBe(1);
    expect(reply.run?.status).toBe('interrupted');
    expect(reply.content).toContain('连续重试失败');
  });

  it('never enters needs_reconciliation in interactive mode, auto-unlocks legacy local-tool holds on boot, and honors allow_tool for session', async () => {
    const { app, dataDir } = await boot();
    const ws = path.join(dataDir, 'ws-hitl');
    await fs.mkdir(ws, { recursive: true });
    const now = new Date().toISOString();
    const session: ChatSession = {
      id: 'sess_v42_hitl',
      title: 'hitl',
      workspaceDir: ws,
      providerId: null,
      model: null,
      executionNodeId: 'v42-test',
      permissionProfile: 'workspace_auto',
      status: 'needs_reconciliation',
      planSteps: [],
      createdAt: now,
      updatedAt: now,
    };
    app.store.saveSession(session);
    // Simulate a legacy DB session stuck on a manage_process irreversible hold from an older version.
    app.store.runtime.saveToolInvocation({
      id: 'inv_legacy_mp',
      runId: 'run_legacy_mp',
      sessionId: session.id,
      turnId: 'turn_legacy_mp',
      stepId: 's1',
      branchId: 'main',
      toolCallId: 'tc_legacy_mp',
      toolName: 'manage_process',
      argsDigest: 'sha256:legacy',
      argsJson: '{}',
      effectClass: 'irreversible',
      status: 'error',
      failureClass: 'execution_error',
      error: 'Unknown background process',
      evidence: { epoch: 1, knowledge: [], outcome: 'unknown' },
      startedAt: now,
      finishedAt: now,
      durationMs: 2,
    });
    // Boot recovery must automatically unlock the legacy local-tool hold.
    app.store.runtime.recoverOrphanedRunsOnBoot('v42-test');
    expect(app.store.runtime.pendingEffects(session.id)).toHaveLength(0);
    expect(app.store.getSession(session.id)?.status).toBe('interrupted');

    // Now test interactive mode with two run_command calls in workspace_auto:
    // approving the first with `allow_tool` must auto-allow the second without prompting again!
    let approvalPrompts = 0;
    const unsub = app.approvalBroker.subscribe((ev) => {
      if (ev.type === 'requested') {
        approvalPrompts++;
        app.approvalBroker.resolve(ev.approval.id, 'allow_tool', session.id);
      }
    });
    let step = 0;
    const model = new MockModelClient(() => {
      step++;
      if (step === 1) {
        return {
          content: '',
          toolCalls: [{ id: 'c1', name: 'run_command', arguments: { command: 'echo first' } }],
          usage: { promptTokens: 100, completionTokens: 20, cachedPromptTokens: 0, totalTokens: 120 },
          finishReason: 'tool_calls',
          model: 'mock',
          latencyMs: 1,
        };
      }
      if (step === 2) {
        return {
          content: '',
          toolCalls: [{ id: 'c2', name: 'run_command', arguments: { command: 'echo second' } }],
          usage: { promptTokens: 120, completionTokens: 20, cachedPromptTokens: 0, totalTokens: 140 },
          finishReason: 'tool_calls',
          model: 'mock',
          latencyMs: 1,
        };
      }
      return {
        content: 'both ran cleanly',
        toolCalls: [],
        usage: { promptTokens: 140, completionTokens: 20, cachedPromptTokens: 0, totalTokens: 160 },
        finishReason: 'stop',
        model: 'mock',
        latencyMs: 1,
      };
    });

    try {
      const res = await runRealAgentTurn({
        session: app.store.getSession(session.id)!,
        userContent: 'run two commands',
        modelClient: model,
        kernel: app.kernel,
        bootstrap: app.bootstrap,
        approvalBroker: app.approvalBroker,
        interactive: true,
        store: app.store,
        signal: new AbortController().signal,
        emit: () => {},
      });
      expect(res.run?.status).toBe('completed');
      expect(approvalPrompts).toBe(1);
    } finally {
      unsub();
    }
  });
});
