import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { ChatMessage, ContextRecoveryReport } from '@harness/protocol';
import { MockModelClient } from '@harness/provider';
import { HarnessServerApp } from '../src/app.js';
import { runRealAgentTurn } from '../src/agent-runner.js';
import { reconstructContextForRecovery } from '../src/plugins/workspace-attribution.js';

const cleanups: Array<() => Promise<void>> = [];

it('keeps recovery prompts and repository sources free of middle dots', async () => {
  const root = path.resolve(import.meta.dirname, '../../..');
  const matches: string[] = [];
  async function scan(dir: string, extensions: RegExp) {
    for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory() && !['node_modules', 'dist'].includes(entry.name)) {
        await scan(file, extensions);
      } else if (entry.isFile() && extensions.test(entry.name) && (await fs.readFile(file, 'utf8')).includes('\u00b7')) {
        matches.push(path.relative(root, file));
      }
    }
  }
  await Promise.all([
    scan(path.join(root, 'packages'), /\.ts$/),
    scan(path.join(root, 'apps/server/src'), /\.ts$/),
    scan(path.join(root, 'apps/web/src'), /\.tsx?$/),
    scan(path.join(root, 'apps/desktop'), /\.(?:[cm]?js|ts)$/),
  ]);
  expect(matches).toEqual([]);
});

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
});

describe('Iteration 1: Pluggable Workspace Attribution & Selective Joint Recovery', () => {
  it('automatically attributes real Agent interleaved DAG file ops and performs joint file + selective context recovery', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'o-iter1-e2e-'));
    const server = new HarnessServerApp({
      dataDir: path.join(tmp, 'data'),
      runtimeId: 'rt_iter1',
      runtimeName: 'Iter1 Test',
      runtimeKind: 'local',
      masterSecret: 'secret-iter1-0123456789',
    });
    await server.init();
    cleanups.push(async () => {
      await server.shutdown();
      await fs.rm(tmp, { recursive: true, force: true }).catch(() => {});
    });

    // Verify core:workspace-attribution plugin is mounted and hook is active
    expect(server.pluginCenter.isEnabled('core:workspace-attribution')).toBe(true);
    expect(server.runtimeHooks.listIds()).toContain('plugin:workspace-attribution');

    const sessRes = await server.app.request('/api/v2/sessions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Interleaved DAG Joint Recovery' }),
    });
    const { session } = (await sessRes.json()) as { session: { id: string; workspaceDir: string } };
    const fullSession = server.store.getSession(session.id)!;

    // Real multi-step Agent turn executing interleaved DAG: A -> C1 (dirty) -> B (clean login.ts) -> C2 (bad register.ts)
    const dirtyNoise = 'DIRTY_C_FAILED_REASONING_'.repeat(120);
    const scriptedTurn1 = new MockModelClient((_req, idx) => {
      const usage = { promptTokens: 50, completionTokens: 20, cachedPromptTokens: 0, totalTokens: 70 };
      if (idx === 0) {
        return {
          content: '初始化计划并开始步骤 A',
          toolCalls: [
            {
              id: 'tc_plan_a',
              name: 'update_plan',
              arguments: {
                steps: [
                  { id: 'A', title: '初始化基础配置', status: 'in_progress' },
                  { id: 'B', title: '实现登录模块', status: 'pending', dependsOn: ['A'] },
                  { id: 'C', title: '实现注册模块', status: 'pending', dependsOn: ['A'] },
                  { id: 'D', title: '集成测试', status: 'pending', dependsOn: ['B', 'C'] },
                ],
              },
            },
          ],
          usage,
          finishReason: 'tool_calls',
          model: 'mock',
          latencyMs: 1,
        };
      }
      if (idx === 1) {
        return {
          content: '执行步骤 A：写入 base.ts',
          toolCalls: [
            { id: 'tc_write_a', name: 'write_file', arguments: { path: 'base.ts', content: 'export const BASE = 1;' } },
          ],
          usage,
          finishReason: 'tool_calls',
          model: 'mock',
          latencyMs: 1,
        };
      }
      if (idx === 2) {
        // Complete A and start C FIRST (interleaved execution!)
        return {
          content: '完成 A，切入步骤 C（第一次尝试）',
          toolCalls: [
            {
              id: 'tc_plan_c1',
              name: 'update_plan',
              arguments: {
                steps: [
                  { id: 'A', title: '初始化基础配置', status: 'done', summary: '创建了 base.ts' },
                  { id: 'B', title: '实现登录模块', status: 'pending', dependsOn: ['A'] },
                  { id: 'C', title: '实现注册模块', status: 'in_progress', dependsOn: ['A'] },
                  { id: 'D', title: '集成测试', status: 'pending', dependsOn: ['B', 'C'] },
                ],
              },
            },
          ],
          usage,
          finishReason: 'tool_calls',
          model: 'mock',
          latencyMs: 1,
        };
      }
      if (idx === 3) {
        return {
          content: `步骤 C 错误探索：${dirtyNoise}`,
          toolCalls: [
            {
              id: 'tc_write_c1',
              name: 'write_file',
              arguments: { path: 'src/register.ts', content: 'export const broken = true;' },
            },
          ],
          usage,
          finishReason: 'tool_calls',
          model: 'mock',
          latencyMs: 1,
        };
      }
      if (idx === 4) {
        // Interleave into sibling branch B!
        return {
          content: '先切换去完成独立分支 B（登录模块）',
          toolCalls: [
            {
              id: 'tc_plan_b',
              name: 'update_plan',
              arguments: {
                steps: [
                  { id: 'A', title: '初始化基础配置', status: 'done', summary: '创建了 base.ts' },
                  { id: 'B', title: '实现登录模块', status: 'in_progress', dependsOn: ['A'] },
                  { id: 'C', title: '实现注册模块', status: 'pending', dependsOn: ['A'] },
                  { id: 'D', title: '集成测试', status: 'pending', dependsOn: ['B', 'C'] },
                ],
              },
            },
          ],
          usage,
          finishReason: 'tool_calls',
          model: 'mock',
          latencyMs: 1,
        };
      }
      if (idx === 5) {
        return {
          content: '执行步骤 B：读取 base.ts 并写入 src/login.ts',
          toolCalls: [
            { id: 'tc_read_b', name: 'read_file', arguments: { path: 'base.ts' } },
            {
              id: 'tc_write_b',
              name: 'write_file',
              arguments: { path: 'src/login.ts', content: 'export const login = () => "ok";' },
            },
          ],
          usage,
          finishReason: 'tool_calls',
          model: 'mock',
          latencyMs: 1,
        };
      }
      if (idx === 6) {
        // Mark B done, switch back to C
        return {
          content: 'B 已完成，切回步骤 C',
          toolCalls: [
            {
              id: 'tc_plan_c2',
              name: 'update_plan',
              arguments: {
                steps: [
                  { id: 'A', title: '初始化基础配置', status: 'done', summary: '创建了 base.ts' },
                  { id: 'B', title: '实现登录模块', status: 'done', dependsOn: ['A'], summary: '完成了 src/login.ts' },
                  { id: 'C', title: '实现注册模块', status: 'in_progress', dependsOn: ['A'] },
                  { id: 'D', title: '集成测试', status: 'pending', dependsOn: ['B', 'C'] },
                ],
              },
            },
          ],
          usage,
          finishReason: 'tool_calls',
          model: 'mock',
          latencyMs: 1,
        };
      }
      if (idx === 7) {
        return {
          content: `步骤 C 再次错误写入：${dirtyNoise}`,
          toolCalls: [
            {
              id: 'tc_write_c2',
              name: 'write_file',
              arguments: { path: 'src/register.ts', content: 'export const brokenV2 = true;' },
            },
          ],
          usage,
          finishReason: 'tool_calls',
          model: 'mock',
          latencyMs: 1,
        };
      }
      if (idx === 8) {
        return {
          content: '标记 C 结束',
          toolCalls: [
            {
              id: 'tc_plan_done',
              name: 'update_plan',
              arguments: {
                steps: [
                  { id: 'A', title: '初始化基础配置', status: 'done', summary: '创建了 base.ts' },
                  { id: 'B', title: '实现登录模块', status: 'done', dependsOn: ['A'], summary: '完成了 src/login.ts' },
                  {
                    id: 'C',
                    title: '实现注册模块',
                    status: 'done',
                    dependsOn: ['A'],
                    failureReason: '使用了错误的表单校验方案',
                  },
                  { id: 'D', title: '集成测试', status: 'pending', dependsOn: ['B', 'C'] },
                ],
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
        content: '第一轮执行结束。',
        toolCalls: [],
        usage,
        finishReason: 'stop',
        model: 'mock',
        latencyMs: 1,
      };
    });

    await runRealAgentTurn({
      session: fullSession,
      userContent: '按 A -> B,C -> D 实现登录与注册',
      modelClient: scriptedTurn1,
      kernel: server.kernel,
      bootstrap: server.bootstrap,
      approvalBroker: server.approvalBroker,
      hooks: server.runtimeHooks,
      store: server.store,
      signal: new AbortController().signal,
      emit: () => {},
    });

    // 1. Assert WorkspaceStore AUTOMATICALLY recorded real file evidence for A, B, C via the plugin!
    const wsHistory = server.store.workspace.history(session.id);
    expect(wsHistory.some((h) => h.stepId === 'A' && h.evidence?.writes.includes('base.ts'))).toBe(true);
    expect(wsHistory.some((h) => h.stepId === 'B' && h.evidence?.writes.includes('src/login.ts'))).toBe(true);
    expect(wsHistory.some((h) => h.stepId === 'C' && h.evidence?.writes.includes('src/register.ts'))).toBe(true);

    // 2. Verify external user edit right before rewrite triggers HTTP 409 Conflict & preserves user file!
    await fs.writeFile(path.join(fullSession.workspaceDir, 'src/register.ts'), 'manual-user-fix', 'utf8');
    const conflictRes = await server.app.request(`/api/v2/sessions/${session.id}/steps/C/rewrite`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ instruction: '改用 Zod 校验重写注册模块' }),
    });
    expect(conflictRes.status).toBe(409);
    expect(await fs.readFile(path.join(fullSession.workspaceDir, 'src/register.ts'), 'utf8')).toBe('manual-user-fix');

    // Restore agent's recorded file state so rewrite proceeds cleanly
    await fs.writeFile(path.join(fullSession.workspaceDir, 'src/register.ts'), 'export const brokenV2 = true;', 'utf8');

    // 3. Intercept the exact LLM messages during `/steps/C/rewrite` by registering a mock provider & spying!
    const capturedRewriteMessages: ChatMessage[] = [];
    const origResolve = (server as unknown as { resolveModelClient: (...args: unknown[]) => unknown }).resolveModelClient;
    (server as unknown as { resolveModelClient: (...args: unknown[]) => unknown }).resolveModelClient = () =>
      new MockModelClient((req) => {
        capturedRewriteMessages.push(...req.messages);
        return {
          content: '收到！已保留 B 的 src/login.ts，正在按 Zod 重写 C。',
          toolCalls: [],
          usage: { promptTokens: 40, completionTokens: 15, cachedPromptTokens: 0, totalTokens: 55 },
          finishReason: 'stop',
          model: 'mock-rewrite',
          latencyMs: 1,
        };
      });

    try {
      const rewriteRes = await server.app.request(`/api/v2/sessions/${session.id}/steps/C/rewrite`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          instruction: '改用 Zod 校验重写注册模块',
          recoveryPolicy: 'policy:selective-joint',
        }),
      });
      expect(rewriteRes.status).toBe(200);
      const sseText = await rewriteRes.text();
      expect(sseText).toContain('event: recovery_applied');
      expect(sseText).toContain('event: done');

      const recLine = sseText
        .split('\n')
        .find((l) => l.startsWith('data:') && l.includes('"recovery_applied"'));
      expect(recLine).toBeTruthy();
      const recEvent = JSON.parse(recLine!.slice(5).trim()) as { report: ContextRecoveryReport };

      // Joint Invariant 1: Disk files — A (base.ts) and sibling B (src/login.ts) 100% preserved, C (src/register.ts) removed!
      expect(await fs.readFile(path.join(fullSession.workspaceDir, 'base.ts'), 'utf8')).toBe('export const BASE = 1;');
      expect(await fs.readFile(path.join(fullSession.workspaceDir, 'src/login.ts'), 'utf8')).toBe(
        'export const login = () => "ok";',
      );
      await expect(fs.stat(path.join(fullSession.workspaceDir, 'src/register.ts'))).rejects.toThrow();

      // Joint Invariant 2: Context Pruning — C's dirty reasoning completely absent from LLM input!
      const joinedRewritePrompt = capturedRewriteMessages.map((m) => m.content).join('\n');
      expect(joinedRewritePrompt).not.toContain('DIRTY_C_FAILED_REASONING_');

      // Joint Invariant 3: Prefix A preserved + Sibling B cognitive anchor injected!
      expect(joinedRewritePrompt).toContain('base.ts');
      expect(joinedRewritePrompt).toContain('src/login.ts');
      expect(joinedRewritePrompt).toContain('选择性恢复 / 已保留独立步骤成果');
      expect(joinedRewritePrompt).toContain('失败反约束 / 已剪除失败分支');

      // Joint Invariant 4: Measurable Token Savings + Immutable SQLite Audit Preserved!
      expect(recEvent.report.prunedTurns).toBeGreaterThan(0);
      expect(recEvent.report.savedTokens).toBeGreaterThan(0);
      expect(recEvent.report.preservedFiles).toContain('src/login.ts');

      const activeAfter = server.store.runtime.listTurnsBySession(session.id, 300);
      const allAuditAfter = server.store.runtime.listTurnsBySession(session.id, 300, {
        includeSuperseded: true,
      });
      expect(allAuditAfter.length).toBeGreaterThan(activeAfter.length);
      expect(allAuditAfter.some((t) => t.content.includes('DIRTY_C_FAILED_REASONING_'))).toBe(true);
      expect(activeAfter.some((t) => t.content.includes('DIRTY_C_FAILED_REASONING_'))).toBe(false);
    } finally {
      (server as unknown as { resolveModelClient: (...args: unknown[]) => unknown }).resolveModelClient = origResolve;
    }

    // 4. Verify between-turn manual user edit syncs smoothly without crashing Turn 2!
    await fs.writeFile(path.join(fullSession.workspaceDir, 'user-note.md'), 'user manual note', 'utf8');
    const turn2Model = new MockModelClient((_req, idx) =>
      idx === 0
        ? {
            content: '读取用户新建的笔记',
            toolCalls: [{ id: 'tc_read_note', name: 'read_file', arguments: { path: 'user-note.md' } }],
            usage: { promptTokens: 30, completionTokens: 10, cachedPromptTokens: 0, totalTokens: 40 },
            finishReason: 'tool_calls',
            model: 'mock',
            latencyMs: 1,
          }
        : {
            content: '已读取 user-note.md。',
            toolCalls: [],
            usage: { promptTokens: 40, completionTokens: 10, cachedPromptTokens: 0, totalTokens: 50 },
            finishReason: 'stop',
            model: 'mock',
            latencyMs: 1,
          },
    );
    const turn2Res = await runRealAgentTurn({
      session: server.store.getSession(session.id)!,
      userContent: '读取我刚建的 user-note.md',
      modelClient: turn2Model,
      kernel: server.kernel,
      bootstrap: server.bootstrap,
      approvalBroker: server.approvalBroker,
      hooks: server.runtimeHooks,
      store: server.store,
      signal: new AbortController().signal,
      emit: () => {},
    });
    expect(turn2Res.run?.status).toBe('completed');
  });

  it('supports pluggable ablation policies (checkpoint-only vs selective-joint vs full-restart) and clean plugin unmount', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'o-iter1-ablation-'));
    const server = new HarnessServerApp({
      dataDir: path.join(tmp, 'data'),
      runtimeId: 'rt_abl',
      runtimeName: 'Ablation',
      runtimeKind: 'local',
      masterSecret: 'secret-abl-0123456789',
    });
    await server.init();
    cleanups.push(async () => {
      await server.shutdown();
      await fs.rm(tmp, { recursive: true, force: true }).catch(() => {});
    });

    // Unmounting core:workspace-attribution cleanly detaches its RuntimeHook!
    expect(server.runtimeHooks.listIds()).toContain('plugin:workspace-attribution');
    await server.pluginCenter.togglePlugin('core:workspace-attribution', false);
    expect(server.runtimeHooks.listIds()).not.toContain('plugin:workspace-attribution');
    await server.pluginCenter.togglePlugin('core:workspace-attribution', true);
    expect(server.runtimeHooks.listIds()).toContain('plugin:workspace-attribution');

    // Ablation policy comparison on identical interleaved turn trace
    const now = new Date().toISOString();
    const turns = [
      { id: 't1', runId: 'r1', sessionId: 's', stepIndex: 0, stepId: 'A', role: 'user' as const, content: '开始任务', createdAt: now },
      { id: 't2', runId: 'r1', sessionId: 's', stepIndex: 1, stepId: 'A', role: 'assistant' as const, content: '完成 A 初始化', createdAt: now },
      { id: 't3', runId: 'r1', sessionId: 's', stepIndex: 2, stepId: 'C', role: 'assistant' as const, content: 'C 脏推理 '.repeat(200), createdAt: now },
      { id: 't4', runId: 'r1', sessionId: 's', stepIndex: 3, stepId: 'B', role: 'assistant' as const, content: '完成 B 登录模块', createdAt: now },
      { id: 't5', runId: 'r1', sessionId: 's', stepIndex: 4, stepId: 'C', role: 'steering' as const, content: '用户约束：禁止改动数据库表', createdAt: now },
    ];
    const steps = [
      { id: 'A', title: '初始化', status: 'done' as const },
      { id: 'B', title: '登录模块', status: 'done' as const, dependsOn: ['A'], summary: 'login ok' },
      { id: 'C', title: '注册模块', status: 'done' as const, dependsOn: ['A'] },
    ];
    const filesMap = new Map<string, string[]>([['B', ['src/login.ts']]]);

    const ckptOnly = reconstructContextForRecovery({
      policyId: 'policy:checkpoint-only',
      turns,
      planSteps: steps,
      targetStepId: 'C',
      invalidatedStepIds: ['C'],
      preservedStepIds: ['A', 'B'],
      preservedFilesByStep: filesMap,
      instruction: '重写 C',
    });
    const joint = reconstructContextForRecovery({
      policyId: 'policy:selective-joint',
      turns,
      planSteps: steps,
      targetStepId: 'C',
      invalidatedStepIds: ['C'],
      preservedStepIds: ['A', 'B'],
      preservedFilesByStep: filesMap,
      instruction: '重写 C',
    });
    const fullRestart = reconstructContextForRecovery({
      policyId: 'policy:full-restart',
      turns,
      planSteps: steps,
      targetStepId: 'C',
      invalidatedStepIds: ['C'],
      preservedStepIds: ['A', 'B'],
      preservedFilesByStep: filesMap,
      instruction: '重写 C',
    });

    expect(ckptOnly.report.savedTokens).toBe(0);
    expect(joint.report.savedTokens).toBeGreaterThan(0);
    expect(joint.report.afterEstimatedTokens).toBeLessThan(ckptOnly.report.afterEstimatedTokens);
    expect(joint.messages.some((m) => m.content.includes('禁止改动数据库表'))).toBe(true);
    expect(joint.messages.some((m) => m.content.includes('src/login.ts'))).toBe(true);
    expect(fullRestart.messages).toHaveLength(0);
  });
});
