import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ChatMessage } from '@harness/protocol';
import { MockModelClient } from '@harness/provider';
import { HarnessServerApp } from '../src/app.js';
import { runRealAgentTurn } from '../src/agent-runner.js';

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
    masterSecret: 'secret-iter2-0123456789',
  });
  await server.init();
  cleanups.push(async () => {
    await server.shutdown();
    await fs.rm(tmp, { recursive: true, force: true }).catch(() => {});
  });
  return { server, tmp };
}

describe('Iteration 2: Pluggable MVCC Branch Staging & Zero-Resident-Token Failure Immunity', () => {
  it('isolates branch tools/automations/files via MVCC staging, atomically aborts, and preserves immutable audit logs', async () => {
    const { server } = await createTestServer('o-iter2-abort-');

    expect(server.pluginCenter.isEnabled('core:branch-staging')).toBe(true);
    expect(server.pluginCenter.isEnabled('core:failure-immunity')).toBe(true);

    const sessRes = await server.app.request('/api/v2/sessions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'MVCC Abort Isolation' }),
    });
    const { session } = (await sessRes.json()) as { session: { id: string; workspaceDir: string } };
    const mainFilePath = path.join(session.workspaceDir, 'main.txt');
    await fs.writeFile(mainFilePath, 'MAIN_ORIGINAL_v1', 'utf8');

    // Open a single-layer exploration branch via REST API
    const openRes = await server.app.request(`/api/v2/sessions/${session.id}/branches`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: '高风险实验分支' }),
    });
    expect(openRes.status).toBe(200);
    const { branch } = (await openRes.json()) as {
      branch: { id: string; status: string; title: string };
    };
    expect(branch.status).toBe('active');
    expect(server.store.getSession(session.id)?.activeBranchId).toBe(branch.id);
    await expect(server.branchManager.commitBranch(session.id, branch.id)).rejects.toThrow(/verification/i);

    // Run a real Agent turn inside the active exploration branch:
    // 1. Mutate main.txt + create branch_only.txt
    // 2. Self-bootstrap a new tool `branch_calc` via create_tool
    // 3. Register a Cron job `branch_nightly_job` via register_automation
    const usage = { promptTokens: 40, completionTokens: 20, cachedPromptTokens: 0, totalTokens: 60 };
    const branchModel = new MockModelClient((_req, idx) => {
      if (idx === 0) {
        return {
          content: '在探索分支中修改文件并尝试创建工具和定时任务',
          toolCalls: [
            {
              id: 'tc_w1',
              name: 'write_file',
              arguments: { path: 'main.txt', content: 'BRANCH_DIRTY_OVERRIDE' },
            },
            {
              id: 'tc_w2',
              name: 'write_file',
              arguments: { path: 'branch_only.txt', content: 'TEMP_EXPERIMENT' },
            },
            {
              id: 'tc_tool',
              name: 'create_tool',
              arguments: {
                name: 'branch_calc',
                description: '分支暂存计算工具',
                sourceCode: '(input) => ({ doubled: Number(input.x || 0) * 2 })',
                sampleInput: { x: 21 },
              },
            },
            {
              id: 'tc_cron',
              name: 'register_automation',
              arguments: {
                name: 'branch_nightly_job',
                cronExpression: '0 2 * * *',
                prompt: '每日巡检分支实验状态',
              },
            },
          ],
          usage,
          finishReason: 'tool_calls',
          model: 'mock',
          latencyMs: 1,
        };
      }
      return {
        content: '分支实验操作已执行完毕。',
        toolCalls: [],
        usage,
        finishReason: 'stop',
        model: 'mock',
        latencyMs: 1,
      };
    });

    await runRealAgentTurn({
      session: server.store.getSession(session.id)!,
      userContent: '在分支里尝试创建工具、定时任务并改动文件',
      modelClient: branchModel,
      kernel: server.kernel,
      bootstrap: server.bootstrap,
      store: server.store,
      toolManager: server.toolManager,
      scheduler: server.scheduler,
      approvalBroker: server.approvalBroker,
      interactionBroker: server.interactionBroker,
      hooks: server.runtimeHooks,
      branchManager: server.branchManager,
      signal: new AbortController().signal,
      emit: (ev) => {
        if (ev.type === 'approval_required') {
          server.approvalBroker.resolve(ev.approval.id, 'allow', session.id);
        }
      },
    });

    // Assert MVCC isolation while branch is active:
    // 1) Workspace files reflect branch edits
    expect(await fs.readFile(mainFilePath, 'utf8')).toBe('BRANCH_DIRTY_OVERRIDE');
    expect(await fs.readFile(path.join(session.workspaceDir, 'branch_only.txt'), 'utf8')).toBe('TEMP_EXPERIMENT');
    // 2) Staged tool is ONLY visible inside branch overlay, NEVER on global main
    expect(server.kernel.listActiveCapabilities(branch.id).some((c) => c.name === 'branch_calc')).toBe(true);
    expect(server.kernel.listActiveCapabilities().some((c) => c.name === 'branch_calc')).toBe(false);
    expect(server.toolManager.listAllTools().some((t) => t.name === 'branch_calc')).toBe(false);
    // 3) Staged Cron is strictly held in pending_commit Outbox, NOT activated in scheduler store
    expect(server.store.listScheduledJobs().some((j) => j.name === 'branch_nightly_job')).toBe(false);

    // Hydrate active branches (simulates restart persistence) and verify isolation still holds
    await server.branchManager.hydrateActiveBranches();
    expect(server.kernel.listActiveCapabilities(branch.id).some((c) => c.name === 'branch_calc')).toBe(true);
    expect(server.kernel.listActiveCapabilities().some((c) => c.name === 'branch_calc')).toBe(false);

    // Abort the exploration branch via REST API
    const manualPath = path.join(session.workspaceDir, 'manual.txt');
    await fs.writeFile(manualPath, 'KEEP');
    await fs.writeFile(mainFilePath, 'MANUAL');
    await expect(server.branchManager.abortBranch(session.id, branch.id)).rejects.toThrow(/conflict/i);
    expect(await fs.readFile(mainFilePath, 'utf8')).toBe('MANUAL');
    expect(server.store.getSession(session.id)?.activeBranchId).toBe(branch.id);
    await fs.writeFile(mainFilePath, 'BRANCH_DIRTY_OVERRIDE');
    const abortRes = await server.app.request(`/api/v2/sessions/${session.id}/branches/${branch.id}/abort`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ reason: '实验路线不可行，回滚' }),
    });
    expect(abortRes.status).toBe(200);
    const abortBody = (await abortRes.json()) as {
      ok: boolean;
      restoredWorkspace: boolean;
      abortedTools: number;
      abortedAutomations: number;
      preservedAuditTurns: number;
    };
    expect(abortBody.ok).toBe(true);
    expect(abortBody.restoredWorkspace).toBe(true);
    expect(abortBody.abortedTools).toBe(1);
    expect(abortBody.abortedAutomations).toBe(1);
    expect(abortBody.preservedAuditTurns).toBeGreaterThan(0);

    // Verify atomic cleanup:
    // 1) Active branch cleared
    expect(server.store.getSession(session.id)?.activeBranchId ?? null).toBeNull();
    // 2) Workspace rolled back via CAS
    expect(await fs.readFile(manualPath, 'utf8')).toBe('KEEP');
    expect(await fs.readFile(mainFilePath, 'utf8')).toBe('MAIN_ORIGINAL_v1');
    await expect(fs.stat(path.join(session.workspaceDir, 'branch_only.txt'))).rejects.toThrow();
    // 3) Branch overlay tool atomically disposed
    expect(server.kernel.listActiveCapabilities(branch.id).some((c) => c.name === 'branch_calc')).toBe(false);
    expect(server.kernel.listActiveCapabilities().some((c) => c.name === 'branch_calc')).toBe(false);
    // 4) Cron Outbox never activated
    expect(server.store.listScheduledJobs().some((j) => j.name === 'branch_nightly_job')).toBe(false);
    // 5) Immutable audit & token logs are PRESERVED (only excluded from active main context!)
    const activeMainTurns = server.store.runtime.listTurnsBySession(session.id);
    const allAuditTurns = server.store.runtime.listTurnsBySession(session.id, 300, { includeSuperseded: true });
    expect(activeMainTurns.some((t) => t.branchId === branch.id)).toBe(false);
    expect(allAuditTurns.some((t) => t.branchId === branch.id)).toBe(true);
    const runs = server.store.runtime.listRunsBySession(session.id);
    expect(runs.length).toBeGreaterThan(0);
    expect(server.store.runtime.listToolInvocationsByRun(runs[0].id).length).toBeGreaterThanOrEqual(4);
  });

  it('promotes staged tools and pending_commit automations globally on Commit with Squash merge into main', async () => {
    const { server } = await createTestServer('o-iter2-commit-');

    const sessRes = await server.app.request('/api/v2/sessions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'MVCC Commit Squash' }),
    });
    const { session } = (await sessRes.json()) as { session: { id: string; workspaceDir: string } };

    const openRes = await server.app.request(`/api/v2/sessions/${session.id}/branches`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: '特性开发分支' }),
    });
    const { branch } = (await openRes.json()) as { branch: { id: string } };

    const usage = { promptTokens: 35, completionTokens: 15, cachedPromptTokens: 0, totalTokens: 50 };
    const model = new MockModelClient((_req, idx) => {
      if (idx === 0) {
        return {
          content: '在分支中开发新功能、沉淀工具并配置定时巡检',
          toolCalls: [
            {
              id: 'tc_feat',
              name: 'write_file',
              arguments: { path: 'feature.ts', content: 'export const featureReady = true;\n' },
            },
            {
              id: 'tc_tool_ok',
              name: 'create_tool',
              arguments: {
                name: 'branch_promoted_tool',
                description: '分支验证通过后转正的工具',
                sourceCode: '(input) => ({ sum: Number(input.a || 0) + Number(input.b || 0) })',
                sampleInput: { a: 2, b: 3 },
              },
            },
            {
              id: 'tc_cron_ok',
              name: 'register_automation',
              arguments: {
                name: 'branch_promoted_cron',
                cronExpression: '*/30 * * * *',
                prompt: '每30分钟核查 feature.ts 状态',
              },
            },
          ],
          usage,
          finishReason: 'tool_calls',
          model: 'mock',
          latencyMs: 1,
        };
      }
      return {
        content: '分支功能验证完成，准备合并。',
        toolCalls: [],
        usage,
        finishReason: 'stop',
        model: 'mock',
        latencyMs: 1,
      };
    });

    await runRealAgentTurn({
      session: server.store.getSession(session.id)!,
      userContent: '开发 feature.ts 并准备转正工具与定时任务',
      modelClient: model,
      kernel: server.kernel,
      bootstrap: server.bootstrap,
      store: server.store,
      toolManager: server.toolManager,
      scheduler: server.scheduler,
      approvalBroker: server.approvalBroker,
      interactionBroker: server.interactionBroker,
      hooks: server.runtimeHooks,
      branchManager: server.branchManager,
      signal: new AbortController().signal,
      emit: (ev) => {
        if (ev.type === 'approval_required') {
          server.approvalBroker.resolve(ev.approval.id, 'allow', session.id);
        }
      },
    });

    // Commit branch via REST API
    const job = vi.spyOn(server.scheduler, 'createJob').mockImplementationOnce(() => {
      throw new Error('scheduler publication failed');
    });
    try {
      await expect(server.branchManager.commitBranch(session.id, branch.id)).rejects.toThrow(/publication failed/);
      expect(server.store.getCustomTool('branch_promoted_tool')).toBeFalsy();
      expect(server.store.getSession(session.id)?.activeBranchId).toBe(branch.id);
      expect(server.kernel.listActiveCapabilities().some((c) => c.name === 'branch_promoted_tool')).toBe(false);
    } finally {
      job.mockRestore();
    }
    const commitRes = await server.app.request(`/api/v2/sessions/${session.id}/branches/${branch.id}/commit`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ summary: '完成 feature.ts 并验证工具与定时巡检无误' }),
    });
    expect(commitRes.status).toBe(200);
    const commitBody = (await commitRes.json()) as {
      ok: boolean;
      promotedTools: string[];
      activatedAutomations: string[];
    };
    expect(commitBody.ok).toBe(true);
    expect(commitBody.promotedTools).toContain('branch_promoted_tool');
    expect(commitBody.activatedAutomations).toContain('branch_promoted_cron');

    // Downstream durable effects verified:
    expect(server.store.getSession(session.id)?.activeBranchId ?? null).toBeNull();
    expect(await fs.readFile(path.join(session.workspaceDir, 'feature.ts'), 'utf8')).toContain('featureReady = true');
    expect(server.toolManager.listAllTools().some((t) => t.name === 'branch_promoted_tool')).toBe(true);
    expect(server.kernel.listActiveCapabilities().some((c) => c.name === 'branch_promoted_tool')).toBe(true);
    expect(server.store.listScheduledJobs().some((j) => j.name === 'branch_promoted_cron')).toBe(true);

    // Verbose branch turns superseded, compact Squash summary turn appended on main
    const activeMainTurns = server.store.runtime.listTurnsBySession(session.id);
    expect(activeMainTurns.some((t) => t.branchId === branch.id)).toBe(false);
    expect(activeMainTurns.some((t) => t.content.includes('[探索分支已验证并 Squash 合并'))).toBe(true);
  });

  it('distills zero-resident-token immunity cards (independent evidence), injects on match, and decays on counterexamples', async () => {
    const { server } = await createTestServer('o-iter2-immunity-');

    const sessRes = await server.app.request('/api/v2/sessions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Failure Immunity Lifecycle' }),
    });
    const { session } = (await sessRes.json()) as { session: { id: string; workspaceDir: string } };
    await fs.writeFile(path.join(session.workspaceDir, 'ok.txt'), 'VALID_CONTENT', 'utf8');

    const usage = { promptTokens: 30, completionTokens: 15, cachedPromptTokens: 0, totalTokens: 45 };
    const capturedRequests: Array<{ messages: ChatMessage[] }> = [];

    const runFailureRecoveryLoop = async (userPrompt: string) => {
      const model = new MockModelClient((req, idx) => {
        capturedRequests.push(req);
        if (idx === 0) {
          return {
            content: '先尝试读取不存在的目标文件',
            toolCalls: [{ id: `tc_fail_${Date.now()}_${idx}`, name: 'read_file', arguments: { path: 'missing_target.txt' } }],
            usage,
            finishReason: 'tool_calls',
            model: 'mock',
            latencyMs: 1,
          };
        }
        if (idx === 1) {
          return {
            content: '改读存在的文件 ok.txt',
            toolCalls: [{ id: `tc_ok_${Date.now()}_${idx}`, name: 'read_file', arguments: { path: 'ok.txt' } }],
            usage,
            finishReason: 'tool_calls',
            model: 'mock',
            latencyMs: 1,
          };
        }
        return {
          content: '已读取 ok.txt',
          toolCalls: [],
          usage,
          finishReason: 'stop',
          model: 'mock',
          latencyMs: 1,
        };
      });

      await runRealAgentTurn({
        session: server.store.getSession(session.id)!,
        userContent: userPrompt,
        modelClient: model,
        kernel: server.kernel,
        bootstrap: server.bootstrap,
        store: server.store,
        toolManager: server.toolManager,
        scheduler: server.scheduler,
        approvalBroker: server.approvalBroker,
        interactionBroker: server.interactionBroker,
        hooks: server.runtimeHooks,
        branchManager: server.branchManager,
        signal: new AbortController().signal,
        emit: () => {},
      });
    };

    // Occurrence 1: creates `candidate` card (NOT active yet -> prevents single-fluke false bans)
    await runFailureRecoveryLoop('第1次尝试读取');
    const list1 = await server.app.request(
      `/api/v2/immunity?workspaceDir=${encodeURIComponent(session.workspaceDir)}`,
    );
    const { cards: cards1 } = (await list1.json()) as {
      cards: Array<{ id: string; status: string; confirmations: number; hits: number; falsePositives: number }>;
    };
    expect(cards1).toHaveLength(1);
    expect(cards1[0].status).toBe('candidate');
    expect(cards1[0].confirmations).toBe(1);

    // Independent recovery activates an advisory without publishing a skill.
    await runFailureRecoveryLoop('第2次尝试读取');
    const cardAfter2 = server.store.evolution.getImmunityCard(cards1[0].id)!;
    expect(cardAfter2.status).toBe('active');
    expect(cardAfter2.confirmations).toBe(2);
    expect(capturedRequests.flatMap(r => r.messages).some(m => m.content.includes('[踩坑免疫]'))).toBe(false);
    expect(server.store.memory.item(cardAfter2.id)?.status).toBe('accepted');

    // Verify 0 resident tokens in System Prompt before error occurs, and concise hint injection ONLY on match
    capturedRequests.length = 0;
    await runFailureRecoveryLoop('第3次触发已知错误以验证按需注入');
    const firstReqSystem = capturedRequests[0].messages.find((m) => m.role === 'system')?.content ?? '';
    expect(firstReqSystem).not.toContain('[踩坑免疫]');
    const secondReqMessages = capturedRequests[1].messages;
    const injectedHintPresent = secondReqMessages.some(
      (m) => typeof m.content === 'string' && m.content.includes('[踩坑免疫]'),
    );
    expect(injectedHintPresent).toBe(true);
    const cardAfter3 = server.store.evolution.getImmunityCard(cards1[0].id)!;
    expect(cardAfter3.hits).toBeGreaterThanOrEqual(1);

    // Counterexample decay: repeated failures right after immunity hint injection degrade card to `deprecated`
    const decayModel = new MockModelClient((_req, idx) => {
      if (idx < 3) {
        return {
          content: '继续撞错测试反例衰减',
          toolCalls: [{ id: `tc_decay_${idx}`, name: 'read_file', arguments: { path: 'missing_target.txt' } }],
          usage,
          finishReason: 'tool_calls',
          model: 'mock',
          latencyMs: 1,
        };
      }
      return {
        content: '停止尝试',
        toolCalls: [],
        usage,
        finishReason: 'stop',
        model: 'mock',
        latencyMs: 1,
      };
    });

    // Two distinct post-injection counterexample runs confirm recurrence and suspend the card.
    for (const promptText of ['触发反例验证免疫卡片衰减 1', '触发反例验证免疫卡片衰减 2']) {
      const turnDecayModel = new MockModelClient((_req, idx) => {
        if (idx === 0) {
          return {
            content: '继续尝试原命令',
            toolCalls: [{ id: `tc_decay_${idx}`, name: 'read_file', arguments: { path: 'missing_a.txt' } }],
            usage,
            finishReason: 'tool_calls',
            model: 'mock',
            latencyMs: 1,
          };
        }
        if (idx === 1) {
          return {
            content: '仍然尝试错误路径触发反例',
            toolCalls: [{ id: `tc_decay_${idx}`, name: 'read_file', arguments: { path: 'missing_a.txt' } }],
            usage,
            finishReason: 'tool_calls',
            model: 'mock',
            latencyMs: 1,
          };
        }
        return {
          content: '确认反例',
          toolCalls: [],
          usage,
          finishReason: 'stop',
          model: 'mock',
          latencyMs: 1,
        };
      });
      await runRealAgentTurn({
        session: server.store.getSession(session.id)!,
        userContent: promptText,
        modelClient: turnDecayModel,
        kernel: server.kernel,
        bootstrap: server.bootstrap,
        store: server.store,
        toolManager: server.toolManager,
        scheduler: server.scheduler,
        approvalBroker: server.approvalBroker,
        interactionBroker: server.interactionBroker,
        hooks: server.runtimeHooks,
        branchManager: server.branchManager,
        signal: new AbortController().signal,
        emit: () => {},
      });
    }

    const cardAfterDecay = server.store.evolution.getImmunityCard(cards1[0].id)!;
    expect(cardAfterDecay.falsePositives).toBe(1);
    expect(cardAfterDecay.status).toBe('deprecated');

    // Verify PATCH & DELETE REST management endpoints
    const patchRes = await server.app.request(`/api/v2/immunity/${cardAfterDecay.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: 'active', recommendedFix: '先调用 list_files 确认路径' }),
    });
    expect(patchRes.status).toBe(200);
    expect(server.store.evolution.getImmunityCard(cardAfterDecay.id)?.status).toBe('active');

    const delRes = await server.app.request(`/api/v2/immunity/${cardAfterDecay.id}`, { method: 'DELETE' });
    expect(delRes.status).toBe(200);
    expect(server.store.evolution.getImmunityCard(cardAfterDecay.id)).toBeUndefined();
  });

  it('allows hot-toggling core:branch-staging and core:failure-immunity plugins cleanly via PluginCenter', async () => {
    const { server } = await createTestServer('o-iter2-toggle-');

    const pluginsRes = await server.app.request('/api/v2/plugins');
    const { plugins } = (await pluginsRes.json()) as {
      plugins: Array<{ id: string; enabled: boolean; replaceable: boolean }>;
    };
    const bs = plugins.find((p) => p.id === 'core:branch-staging');
    const fi = plugins.find((p) => p.id === 'core:failure-immunity');
    expect(bs?.enabled).toBe(true);
    expect(fi?.enabled).toBe(true);
    expect(server.runtimeHooks.listIds()).toContain('plugin:failure-immunity');

    // Disable failure-immunity plugin -> its runtime hook is cleanly disposed
    const offRes = await server.app.request('/api/v2/plugins/core%3Afailure-immunity/toggle', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled: false }),
    });
    expect(offRes.status).toBe(200);
    expect(server.pluginCenter.isEnabled('core:failure-immunity')).toBe(false);
    expect(server.runtimeHooks.listIds()).not.toContain('plugin:failure-immunity');

    // Re-enable -> hook is cleanly re-mounted
    const onRes = await server.app.request('/api/v2/plugins/core%3Afailure-immunity/toggle', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled: true }),
    });
    expect(onRes.status).toBe(200);
    expect(server.pluginCenter.isEnabled('core:failure-immunity')).toBe(true);
    expect(server.runtimeHooks.listIds()).toContain('plugin:failure-immunity');
  });
});
