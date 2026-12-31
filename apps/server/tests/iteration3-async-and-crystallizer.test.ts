import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { newId } from '@harness/protocol';
import { HarnessServerApp } from '../src/app.js';

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
});

async function createTestServer(prefix: string): Promise<{ server: HarnessServerApp; tmp: string }> {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  const server = new HarnessServerApp({
    dataDir: path.join(tmp, 'data'),
    runtimeId: `rt_${prefix}`,
    runtimeName: `Test ${prefix}`,
    runtimeKind: 'local',
    masterSecret: 'secret-iter3-0123456789',
  });
  await server.init();
  cleanups.push(async () => {
    await server.shutdown();
    await fs.rm(tmp, { recursive: true, force: true }).catch(() => {});
  });
  return { server, tmp };
}

describe('Iteration 3: Async Task Reactive Wakeup, Preset Scripts & ROI Trace Crystallizer', () => {
  it('auto-backgrounds slow commands, triggers reactive wakeup without polling, cancels conditional timers, and recovers orphans on boot', async () => {
    const { server } = await createTestServer('o-iter3-async-');

    const sessRes = await server.app.request('/api/v2/sessions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Async Reactive Wakeup' }),
    });
    const { session } = (await sessRes.json()) as { session: { id: string; workspaceDir: string } };

    // 1. Fast command completes synchronously within waitMsBeforeAsync
    const syncRes = await server.asyncCoordinator.runAsyncCommand({
      sessionId: session.id,
      workspaceDir: session.workspaceDir,
      command: `node -e "console.log('SYNC_FAST_OK')"`,
      waitMsBeforeAsync: 5000,
    });
    expect(syncRes.backgrounded).toBe(false);
    expect(syncRes.status).toBe('completed');
    expect(syncRes.exitCode).toBe(0);
    expect(syncRes.output).toContain('SYNC_FAST_OK');
    expect(syncRes.logRelPath).toMatch(/^\.o-artifacts\/task_/);

    // 2. Slow command auto-backgrounds and triggers reactive wakeup + cancels conditional timer
    const wakeups: Array<{ sessionId: string; prompt: string }> = [];
    let resolveWakeup!: () => void;
    const wakeupDone = new Promise<void>((r) => {
      resolveWakeup = r;
    });
    server.asyncCoordinator.setWakeupDispatcher((sid, prompt) => {
      wakeups.push({ sessionId: sid, prompt });
      resolveWakeup();
    });

    const conditionalTimer = server.asyncCoordinator.scheduleTimer({
      sessionId: session.id,
      durationSeconds: 30,
      prompt: '不应该触发的条件定时器',
      cancelOn: 'any',
    });

    const bgRes = await server.asyncCoordinator.runAsyncCommand({
      sessionId: session.id,
      workspaceDir: session.workspaceDir,
      command: `node -e "setTimeout(() => console.log('BG_WAKEUP_OK'), 600)"`,
      waitMsBeforeAsync: 200,
      title: '模拟长构建任务',
    });
    expect(bgRes.backgrounded).toBe(true);
    expect(bgRes.status).toBe('running');

    await wakeupDone;
    expect(wakeups).toHaveLength(1);
    expect(wakeups[0].sessionId).toBe(session.id);
    expect(wakeups[0].prompt).toContain('BG_WAKEUP_OK');

    // Conditional timer was automatically cancelled when the command finished first
    expect(server.store.async.getTask(conditionalTimer.id)?.status).toBe('killed');

    // 3. Honest restart orphan recovery
    const orphanId = newId('atask');
    const now = new Date().toISOString();
    server.store.async.saveTask({
      id: orphanId,
      sessionId: session.id,
      kind: 'command',
      title: '断电遗留进程',
      isDaemon: false,
      status: 'running',
      ownerRuntimeId: 'dead_runtime',
      ownerPid: 999999,
      createdAt: now,
      updatedAt: now,
    });
    const recovered = server.store.async.recoverOrphanedTasksOnBoot(server.config.runtimeId, () => false);
    expect(recovered.some((t) => t.id === orphanId && t.status === 'interrupted')).toBe(true);
    expect(server.store.async.listPendingInbox(session.id).some((e) => e.sourceTaskId === orphanId)).toBe(true);
  });

  it('coalesces parallel async subagents into a single wakeup and kills branch daemon tasks on branch abort', async () => {
    const { server } = await createTestServer('o-iter3-sub-');

    const sessRes = await server.app.request('/api/v2/sessions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Parallel Subagents & Branch Scope' }),
    });
    const { session } = (await sessRes.json()) as { session: { id: string; workspaceDir: string } };

    // Mock parallel subagent executor completing in ~80ms
    server.asyncCoordinator.setSubagentExecutor(async ({ role, prompt }) => {
      await new Promise((r) => setTimeout(r, 80));
      return {
        reply: `[${role}] 调研完成：${prompt}`,
        history: [{ role: 'user', content: prompt }, { role: 'assistant', content: `完成 ${role}` }],
        toolCalls: 2,
      };
    });

    const wakeups: string[] = [];
    let resolveWakeup!: () => void;
    const wakeupDone = new Promise<void>((r) => {
      resolveWakeup = r;
    });
    server.asyncCoordinator.setWakeupDispatcher((_sid, prompt) => {
      wakeups.push(prompt);
      resolveWakeup();
    });

    // Launch 2 parallel subagents concurrently -> both finish ~80ms later -> coalesced into 1 wakeup!
    const [sub1, sub2] = await Promise.all([
      server.asyncCoordinator.launchSubagent({
        sessionId: session.id,
        workspaceDir: session.workspaceDir,
        role: '前端调研员',
        prompt: '检查组件树',
      }),
      server.asyncCoordinator.launchSubagent({
        sessionId: session.id,
        workspaceDir: session.workspaceDir,
        role: '后端调研员',
        prompt: '检查路由表',
      }),
    ]);
    expect(sub1.status).toBe('running');
    expect(sub2.status).toBe('running');

    await wakeupDone;
    expect(wakeups).toHaveLength(1);
    expect(wakeups[0]).toContain('前端调研员');
    expect(wakeups[0]).toContain('后端调研员');

    // Open an exploration branch and start a daemon task bound to that branch -> abort kills it atomically
    const openRes = await server.app.request(`/api/v2/sessions/${session.id}/branches`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: '后台服务隔离分支' }),
    });
    const { branch } = (await openRes.json()) as { branch: { id: string } };

    const daemon = await server.asyncCoordinator.runAsyncCommand({
      sessionId: session.id,
      branchId: branch.id,
      workspaceDir: session.workspaceDir,
      command: `node -e "setInterval(() => {}, 1000)"`,
      isDaemon: true,
      waitMsBeforeAsync: 200,
      title: '分支临时 dev server',
    });
    expect(daemon.status).toBe('running');

    const abortRes = await server.app.request(`/api/v2/sessions/${session.id}/branches/${branch.id}/abort`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ reason: '放弃分支并清理后台进程' }),
    });
    expect(abortRes.status).toBe(200);
    expect(server.store.async.getTask(daemon.taskId)?.status).toBe('killed');
  });

  it('runs deterministic workspace presets and crystallizes positive-ROI recurring traces into presets and skills', async () => {
    const { server } = await createTestServer('o-iter3-crys-');

    const sessRes = await server.app.request('/api/v2/sessions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Presets & ROI Crystallizer' }),
    });
    const { session } = (await sessRes.json()) as { session: { id: string; workspaceDir: string } };

    // 1. Declarative workspace preset runs deterministically via REST API
    await fs.mkdir(path.join(session.workspaceDir, '.o-agent'), { recursive: true });
    await fs.writeFile(
      path.join(session.workspaceDir, '.o-agent', 'presets.json'),
      JSON.stringify({
        presets: [
          {
            name: 'smoke_echo',
            description: '快速确定性冒烟输出',
            command: `node -e "console.log('PRESET_DETERMINISTIC_OK')"`,
            category: 'verify',
            async: false,
          },
        ],
      }),
      'utf8',
    );

    const listRes = await server.app.request(`/api/v2/sessions/${session.id}/presets`);
    const { presets } = (await listRes.json()) as { presets: Array<{ name: string }> };
    expect(presets.map((p) => p.name)).toContain('smoke_echo');

    const runRes = await server.app.request(`/api/v2/sessions/${session.id}/presets/smoke_echo/run`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    expect(runRes.status).toBe(200);
    const runBody = (await runRes.json()) as { ok: boolean; result: { output: string; status: string } };
    expect(runBody.ok).toBe(true);
    expect(runBody.result.status).toBe('completed');
    expect(runBody.result.output).toContain('PRESET_DETERMINISTIC_OK');

    // 2. Seed durable tool_invocations across 3 runs:
    //    - repeated non-trivial command ("npm run verify:all") -> should propose `preset_script`
    //    - repeated trivial command ("git status") -> must be filtered out
    //    - repeated 2-step sequence (grep_search -> read_file) -> should propose `skill`
    for (let i = 0; i < 3; i++) {
      const runId = newId('run');
      const baseTime = Date.now() + i * 1000;
      const now = new Date(baseTime).toISOString();
      server.store.runtime.saveRun({
        id:runId, sessionId:session.id, workspaceDir:session.workspaceDir, ownerRuntimeId:'test',
        ownerPid:process.pid, status:'completed', userPrompt:'test', createdAt:now, updatedAt:now,
        budget:{maxConsecutiveFailures:4,maxNoProgressSteps:5},
        usage:{steps:1,modelRequests:1,promptTokens:1,completionTokens:1,cachedPromptTokens:0,
          totalTokens:2,elapsedMs:1,consecutiveFailures:0,noProgressSteps:0},
      });
      const saveInv = (toolName: string, args: Record<string, unknown>, offsetMs: number) => {
        server.store.runtime.saveToolInvocation({
          id: newId('inv'),
          runId,
          sessionId: session.id,
          toolCallId: newId('tc'),
          toolName,
          argsDigest: `d_${i}_${offsetMs}`,
          argsJson: JSON.stringify(args),
          effectClass: 'read_only',
          status: 'done',
          durationMs: 120,
          startedAt: new Date(baseTime + offsetMs).toISOString(),
          finishedAt: new Date(baseTime + offsetMs + 120).toISOString(),
        });
      };
      saveInv('run_command', { command: 'npm run verify:all' }, 10);
      saveInv('run_command', { command: 'git status' }, 20);
      saveInv('run_command', { command: 'echo "a  b"', cwd:'src' }, 21);
      saveInv('run_command', { command: 'echo "a  b"', cwd:'other'+i }, 22);
      saveInv('grep_search', { query: 'AuthController' }, 30);
      saveInv('read_file', { path: 'src/auth.ts' }, 40);
    }

    const scanRes = await server.app.request('/api/v2/crystallizer/scan', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionId: session.id, minOccurrences: 3 }),
    });
    expect(scanRes.status).toBe(200);
    const { candidates } = (await scanRes.json()) as {
      candidates: Array<{
        id: string;
        recommendedForm: string;
        sampleCommand?: string;
        toolSequence: string[];
        roi: { netUtilityTokens: number };
        status: string;
      }>;
    };

    const presetCand = candidates.find(
      (c) => c.recommendedForm === 'preset_script' && c.sampleCommand === 'npm run verify:all',
    );
    const skillCand = candidates.find(
      (c) => c.recommendedForm === 'skill' && c.toolSequence.includes('grep_search') && c.toolSequence.includes('read_file'),
    );
    const trivialCand = candidates.find((c) => c.sampleCommand === 'git status');

    const exact = candidates.filter(c => c.sampleCommand === 'echo "a  b"');
    expect(exact).toHaveLength(1);
    expect(exact[0]).toMatchObject({sampleCwd:'src',occurrences:3});
    expect(presetCand).toBeDefined();
    expect(presetCand!.roi.netUtilityTokens).toBeGreaterThan(0);
    expect(skillCand).toBeDefined();
    expect(skillCand!.roi.netUtilityTokens).toBeGreaterThan(0);
    expect(trivialCand).toBeUndefined();

    // 3. Materialize both positive-ROI candidates and verify real files written on disk
    const matPreset = await server.app.request(`/api/v2/crystallizer/candidates/${presetCand!.id}/materialize`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionId: session.id, name: 'verify_all' }),
    });
    expect(matPreset.status).toBe(200);
    const updatedPresets = await server.crystallizer.listPresets(session.workspaceDir);
    expect(updatedPresets.some((p) => p.name === 'verify_all' && p.command === 'npm run verify:all')).toBe(true);

    const matSkill = await server.app.request(`/api/v2/crystallizer/candidates/${skillCand!.id}/materialize`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionId: session.id, name: 'search_and_read' }),
    });
    expect(matSkill.status).toBe(200);
    const skillContent = await fs.readFile(
      path.join(session.workspaceDir, '.oagent', 'skills', 'search_and_read', 'SKILL.md'),
      'utf8',
    );
    expect(skillContent).toContain('grep_search');
    expect(skillContent).toContain('read_file');
    const prior = server.store.runtime.listRunsBySession(session.id)[0];
    server.store.runtime.saveRun({...prior,status:'failed'});
    await expect(server.crystallizer.materializeCandidate(exact[0].id,session.workspaceDir,'obsolete'))
      .rejects.toThrow(/执行证据/);
    expect((await server.crystallizer.listPresets(session.workspaceDir)).some(p => p.name === 'obsolete')).toBe(false);
  });

  it('supports hot-toggling core:async-tasks and core:trace-crystallizer plugins cleanly', async () => {
    const { server } = await createTestServer('o-iter3-toggle-');

    expect(server.kernel.listActiveCapabilities().some((c) => c.name === 'run_async_command')).toBe(true);
    expect(server.kernel.listActiveCapabilities().some((c) => c.name === 'run_preset')).toBe(true);

    const offAsync = await server.app.request('/api/v2/plugins/core%3Aasync-tasks/toggle', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled: false }),
    });
    expect(offAsync.status).toBe(200);
    expect(server.kernel.listActiveCapabilities().some((c) => c.name === 'run_async_command')).toBe(false);

    const offCrys = await server.app.request('/api/v2/plugins/core%3Atrace-crystallizer/toggle', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled: false }),
    });
    expect(offCrys.status).toBe(200);
    expect(server.kernel.listActiveCapabilities().some((c) => c.name === 'run_preset')).toBe(false);

    const onAsync = await server.app.request('/api/v2/plugins/core%3Aasync-tasks/toggle', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled: true }),
    });
    expect(onAsync.status).toBe(200);
    expect(server.kernel.listActiveCapabilities().some((c) => c.name === 'run_async_command')).toBe(true);
  });
});
