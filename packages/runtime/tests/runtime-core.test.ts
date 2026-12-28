import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { createWorkspaceFsPlugin, Microkernel } from '@harness/kernel';
import { MockModelClient } from '@harness/provider';
import {
  classifyToolFailure,
  hydrateTurnsToMessages,
  runAgentRuntime,
  RuntimeHookRegistry,
  RunStateMachine,
  SteeringQueue,
} from '../src/index.js';

describe('@harness/runtime core behavior (H01, H04, H05, H09, H10)', () => {
  it('enforces valid state transitions in RunStateMachine', () => {
    const sm = new RunStateMachine('created');
    sm.transition('running');
    sm.transition('verifying');
    sm.transition('completed');
    expect(sm.isTerminal).toBe(true);
    expect(() => sm.transition('running')).toThrow(/Invalid run state transition/);
  });

  it('H01: transitions to budget_exhausted (never task.completed) when maxSteps is reached', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'rt-h01-'));
    try {
      await fs.writeFile(path.join(tmp, 'a.txt'), 'hello', 'utf8');
      const kernel = new Microkernel('rt_h01');
      await kernel.mountPlugin(createWorkspaceFsPlugin());

      const model = new MockModelClient((_req, idx) => ({
        content: `Step ${idx + 1}`,
        toolCalls: [{ id: `tc_${idx}`, name: 'list_files', arguments: { path: '.' } }],
        usage: { promptTokens: 50, completionTokens: 15, cachedPromptTokens: 0, totalTokens: 65 },
        finishReason: 'tool_calls',
        model: 'mock',
        latencyMs: 1,
      }));

      const res = await runAgentRuntime({
        sessionId: 'sess_h01',
        workspaceDir: tmp,
        userPrompt: 'Keep inspecting forever',
        systemPrompt: 'You are a test agent.',
        modelClient: model,
        kernel,
        budget: { maxSteps: 3, maxModelRequests: 10 },
      });

      expect(res.run.status).toBe('budget_exhausted');
      expect(res.run.budgetExhaustionReason).toBe('max_steps');
      expect(res.run.usage.steps).toBe(3);
      expect(res.finalText).toContain('budget_exhausted');

      const eventKinds = kernel.events.getTaskEvents('sess_h01').map((e) => e.kind);
      expect(eventKinds).toContain('task.budget_exhausted');
      expect(eventKinds).not.toContain('task.completed');

      await kernel.shutdown();
    } finally {
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  it('H04: injects real-time Steering constraints mid-run and preserves them in TaskState', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'rt-h04-'));
    try {
      await fs.writeFile(path.join(tmp, 'README.md'), 'init', 'utf8');
      const kernel = new Microkernel('rt_h04');
      await kernel.mountPlugin(createWorkspaceFsPlugin());
      const steering = new SteeringQueue();
      const seenMessagesPerCall: string[][] = [];

      const model = new MockModelClient((req, idx) => {
        seenMessagesPerCall.push(req.messages.map((m) => `${m.role}:${m.content}`));
        if (idx === 0) {
          // Simulate user injecting a steering constraint right after step 1 starts
          steering.enqueue({
            sessionId: 'sess_h04',
            mode: 'steer',
            content: '不要修改数据库表结构，只更新文档',
          });
          return {
            content: '先查看文件',
            toolCalls: [{ id: 'tc_list', name: 'list_files', arguments: { path: '.' } }],
            usage: { promptTokens: 40, completionTokens: 10, cachedPromptTokens: 0, totalTokens: 50 },
            finishReason: 'tool_calls',
            model: 'mock',
            latencyMs: 1,
          };
        }
        return {
          content: '收到新约束，不修改数据库表结构。',
          toolCalls: [],
          usage: { promptTokens: 60, completionTokens: 15, cachedPromptTokens: 0, totalTokens: 75 },
          finishReason: 'stop',
          model: 'mock',
          latencyMs: 1,
        };
      });

      const res = await runAgentRuntime({
        sessionId: 'sess_h04',
        workspaceDir: tmp,
        userPrompt: '重构登录模块',
        systemPrompt: 'Test agent',
        modelClient: model,
        kernel,
        steeringQueue: steering,
      });

      expect(res.run.status).toBe('completed');
      expect(seenMessagesPerCall).toHaveLength(2);
      expect(seenMessagesPerCall[1].some((m) => m.includes('不要修改数据库表结构'))).toBe(true);
      expect(res.run.taskState?.constraints).toContain('不要修改数据库表结构，只更新文档');
      expect(kernel.events.getTaskEvents('sess_h04').some((e) => e.kind === 'run.steered')).toBe(true);

      await kernel.shutdown();
    } finally {
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  it('H05: spills oversized tool output to .o-artifacts and triggers dynamic in-turn compaction', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'rt-h05-'));
    try {
      const hugeText = `HEADER_MARKER\n${'LINE_PAYLOAD_0123456789\n'.repeat(1200)}FOOTER_MARKER`;
      await fs.writeFile(path.join(tmp, 'big.log'), hugeText, 'utf8');

      const kernel = new Microkernel('rt_h05');
      await kernel.mountPlugin(createWorkspaceFsPlugin());
      const events: string[] = [];

      const model = new MockModelClient((req, idx) => {
        // Compaction summary call uses system prompt containing '上下文压缩器'
        if (req.messages[0]?.content.includes('上下文压缩器')) {
          return {
            content: '摘要：已读取 big.log 并将完整输出落盘，保留后续约束。',
            toolCalls: [],
            usage: { promptTokens: 50, completionTokens: 20, cachedPromptTokens: 0, totalTokens: 70 },
            finishReason: 'stop',
            model: 'mock',
            latencyMs: 1,
          };
        }
        if (idx < 4) {
          return {
            content: `读取第 ${idx + 1} 次`,
            toolCalls: [{ id: `tc_read_${idx}`, name: 'read_file', arguments: { path: 'big.log', startLine: 1, endLine: 1000 } }],
            usage: { promptTokens: 200, completionTokens: 20, cachedPromptTokens: 0, totalTokens: 220 },
            finishReason: 'tool_calls',
            model: 'mock',
            latencyMs: 1,
          };
        }
        return {
          content: '读取与压缩完成',
          toolCalls: [],
          usage: { promptTokens: 100, completionTokens: 20, cachedPromptTokens: 0, totalTokens: 120 },
          finishReason: 'stop',
          model: 'mock',
          latencyMs: 1,
        };
      });
      // Set tight contextWindow to trigger in-turn compaction deterministically
      model.config.contextWindow = 3200;

      const res = await runAgentRuntime({
        sessionId: 'sess_h05',
        workspaceDir: tmp,
        userPrompt: '分析 big.log',
        systemPrompt: 'Test agent',
        modelClient: model,
        kernel,
        emit: (ev) => events.push(ev.type),
      });

      expect(res.run.status).toBe('completed');
      expect(res.artifacts.length).toBeGreaterThanOrEqual(1);
      const artPath = path.join(tmp, res.artifacts[0].relPath);
      const savedFull = await fs.readFile(artPath, 'utf8');
      expect(savedFull).toContain('HEADER_MARKER');
      expect(events).toContain('artifact_created');
      expect(events).toContain('context_compacted');

      await kernel.shutdown();
    } finally {
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  it('H09: detects repeated identical failing tool invocations and halts fruitless loop', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'rt-h09-'));
    try {
      const kernel = new Microkernel('rt_h09');
      await kernel.mountPlugin(createWorkspaceFsPlugin());

      const model = new MockModelClient((_req, idx) => ({
        content: `尝试读取不存在文件 #${idx + 1}`,
        toolCalls: [{ id: `tc_miss_${idx}`, name: 'read_file', arguments: { path: 'missing.ts' } }],
        usage: { promptTokens: 30, completionTokens: 10, cachedPromptTokens: 0, totalTokens: 40 },
        finishReason: 'tool_calls',
        model: 'mock',
        latencyMs: 1,
      }));

      const res = await runAgentRuntime({
        sessionId: 'sess_h09',
        workspaceDir: tmp,
        userPrompt: '读取 missing.ts',
        systemPrompt: 'Test agent',
        modelClient: model,
        kernel,
        budget: { maxSteps: 20, maxConsecutiveFailures: 10, maxNoProgressSteps: 10 },
      });

      expect(res.run.status).toBe('budget_exhausted');
      expect(res.run.budgetExhaustionReason).toBe('max_no_progress');
      expect(res.invocations).toHaveLength(3);
      expect(res.invocations[0].failureClass).toBe('not_found');
      expect(classifyToolFailure('ENOENT: no such file')).toBe('not_found');

      await kernel.shutdown();
    } finally {
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  it('H10: catches false completion via VerificationGate, feeds failure back, and completes only after fix passes', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'rt-h10-'));
    try {
      const kernel = new Microkernel('rt_h10');
      await kernel.mountPlugin(createWorkspaceFsPlugin());
      const seenFeedback: string[] = [];

      const model = new MockModelClient((req, idx) => {
        const lastMsg = req.messages[req.messages.length - 1]?.content ?? '';
        seenFeedback.push(lastMsg);

        if (idx === 0) {
          return {
            content: '写入坏版本',
            toolCalls: [
              { id: 'tc_w1', name: 'write_file', arguments: { path: 'result.txt', content: 'BROKEN' } },
            ],
            usage: { promptTokens: 30, completionTokens: 10, cachedPromptTokens: 0, totalTokens: 40 },
            finishReason: 'tool_calls',
            model: 'mock',
            latencyMs: 1,
          };
        }
        if (idx === 1) {
          // Model prematurely claims completion!
          return {
            content: '已修复完成！',
            toolCalls: [],
            usage: { promptTokens: 40, completionTokens: 10, cachedPromptTokens: 0, totalTokens: 50 },
            finishReason: 'stop',
            model: 'mock',
            latencyMs: 1,
          };
        }
        if (idx === 2) {
          // After receiving verification failure, model writes the fixed file
          return {
            content: '根据验证失败提示修正 result.txt',
            toolCalls: [
              { id: 'tc_w2', name: 'write_file', arguments: { path: 'result.txt', content: 'VALID_OK' } },
            ],
            usage: { promptTokens: 60, completionTokens: 15, cachedPromptTokens: 0, totalTokens: 75 },
            finishReason: 'tool_calls',
            model: 'mock',
            latencyMs: 1,
          };
        }
        return {
          content: '修正完成并已验证通过。',
          toolCalls: [],
          usage: { promptTokens: 70, completionTokens: 15, cachedPromptTokens: 0, totalTokens: 85 },
          finishReason: 'stop',
          model: 'mock',
          latencyMs: 1,
        };
      });

      const res = await runAgentRuntime({
        sessionId: 'sess_h10',
        workspaceDir: tmp,
        userPrompt: '生成合法的 result.txt',
        systemPrompt: 'Test agent',
        modelClient: model,
        kernel,
        verifiers: [
          {
            id: 'check_valid_content',
            name: '校验 result.txt 内容包含 VALID_OK',
            kind: 'custom',
            run: async ({ workspaceDir }) => {
              const content = await fs.readFile(path.join(workspaceDir, 'result.txt'), 'utf8');
              const passed = content.includes('VALID_OK');
              return {
                passed,
                summary: passed ? '内容校验通过' : `期望 VALID_OK，实际为 "${content}"`,
              };
            },
          },
        ],
      });

      expect(res.run.status).toBe('completed');
      expect(res.verification?.status).toBe('passed');
      expect(res.verification?.attempt).toBe(2);
      expect(seenFeedback.some((m) => m.includes('独立验证未通过'))).toBe(true);
      expect(await fs.readFile(path.join(tmp, 'result.txt'), 'utf8')).toBe('VALID_OK');

      await kernel.shutdown();
    } finally {
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  it('supports RuntimeHookRegistry policy blocking and scrubs orphan tool calls during hydration', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'rt-hooks-'));
    try {
      const kernel = new Microkernel('rt_hooks');
      await kernel.mountPlugin(createWorkspaceFsPlugin());
      const hooks = new RuntimeHookRegistry();
      hooks.register({
        id: 'deny-write',
        beforeToolCall: ({ toolCall }) =>
          toolCall.name === 'write_file'
            ? { action: 'deny', reason: '冻结窗口期禁止写文件' }
            : { action: 'allow' },
      });

      const model = new MockModelClient((_req, idx) =>
        idx === 0
          ? {
              content: '尝试写入',
              toolCalls: [{ id: 'tc_w', name: 'write_file', arguments: { path: 'x.txt', content: '1' } }],
              usage: { promptTokens: 20, completionTokens: 10, cachedPromptTokens: 0, totalTokens: 30 },
              finishReason: 'tool_calls',
              model: 'mock',
              latencyMs: 1,
            }
          : {
              content: '被钩子拦截，已放弃写入。',
              toolCalls: [],
              usage: { promptTokens: 30, completionTokens: 10, cachedPromptTokens: 0, totalTokens: 40 },
              finishReason: 'stop',
              model: 'mock',
              latencyMs: 1,
            },
      );

      const res = await runAgentRuntime({
        sessionId: 'sess_hooks',
        workspaceDir: tmp,
        userPrompt: '写文件',
        systemPrompt: 'Test agent',
        modelClient: model,
        kernel,
        hooks,
      });

      expect(res.invocations[0].status).toBe('denied');
      expect(res.invocations[0].error).toContain('冻结窗口期禁止写文件');
      await expect(fs.stat(path.join(tmp, 'x.txt'))).rejects.toThrow();

      // Verify orphan tool_call / tool_result scrubbing on hydration
      const hydrated = hydrateTurnsToMessages([
        {
          id: 't1',
          runId: 'r1',
          sessionId: 's1',
          stepIndex: 0,
          role: 'user',
          content: 'hi',
          createdAt: new Date().toISOString(),
        },
        {
          id: 't2',
          runId: 'r1',
          sessionId: 's1',
          stepIndex: 1,
          role: 'assistant',
          content: 'calling',
          toolCalls: [{ id: 'orphan_call', name: 'read_file', arguments: { path: 'a.ts' } }],
          createdAt: new Date().toISOString(),
        },
        {
          id: 't3',
          runId: 'r1',
          sessionId: 's1',
          stepIndex: 1,
          role: 'tool',
          toolCallId: 'stray_tool_result',
          toolName: 'read_file',
          content: '{}',
          createdAt: new Date().toISOString(),
        },
      ]);
      expect(hydrated.every((m) => !m.toolCalls?.length && m.role !== 'tool')).toBe(true);

      await kernel.shutdown();
    } finally {
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });
});
