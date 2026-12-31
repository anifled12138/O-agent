import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { Microkernel } from '@harness/kernel';
import { MockModelClient } from '@harness/provider';
import { normalizeRunBudget, runAgentRuntime, runVerificationGate, RuntimeHookRegistry } from '../src/index.js';

it.each(['length', 'tool_calls'] as const)('stops truncated or stagnant batches (%s)', async (finishReason) => {
  const kernel = new Microkernel('rt_limits');
  const modelClient = new MockModelClient((_req, index) => ({
    content: '',
    toolCalls: [{ id: 'call_' + index, name: 'list_files', arguments: {} }],
    usage: { promptTokens: 10, completionTokens: 5, cachedPromptTokens: 0, totalTokens: 15 },
    finishReason, model: 'mock', latencyMs: 1,
  }));
  try {
    const result = await runAgentRuntime({
      kernel, modelClient, workspaceDir: process.cwd(), sessionId: 'limits',
      systemPrompt: 'Test', userPrompt: 'test', budget: { maxNoProgressSteps: 2 },
      toolExecutor: async () => ({ output: { entries: [] } }),
    });
    expect(result.run.budgetExhaustionReason).toBe('max_no_progress');
    expect(result.invocations).toHaveLength(finishReason === 'length' ? 0 : 3);
  } finally {
    await kernel.shutdown();
  }
});

it('validates budget limits and keeps independent model and step caps', () => {
  for (const maxSteps of [0, -1, 1.2, Infinity, NaN]) {
    expect(() => normalizeRunBudget({ maxSteps })).toThrow();
  }
  expect(normalizeRunBudget({ maxSteps: 60 })).toMatchObject({ maxSteps: 60, maxModelRequests: 160 });
});

it.each(['run_command','run_async_command','run_preset'])('accounts for failed %s without repeating execution', async commandTool => {
  const kernel = new Microkernel('rt_command');
  const hooks = new RuntimeHookRegistry();
  let executions = 0;
  let imageSeen = false;
  hooks.register({
    id: 'duplicate',
    aroundToolExecution: async (_ctx, next) => {
      const result = await next();
      await expect(next()).rejects.toThrow(/twice/);
      return result;
    },
  });
  const modelClient = new MockModelClient((req, i) => {
    if (!i) imageSeen = req.messages.at(-1)?.attachments?.[0]?.name === 'screen.png';
    return {
      content: 'done',
      toolCalls: i ? [] : [{ id: 'cmd', name: commandTool, arguments: { command: 'test' } }],
      usage: { promptTokens: 10, completionTokens: 5, cachedPromptTokens: 0, totalTokens: 15 },
      finishReason: i ? 'stop' : 'tool_calls',
      model: 'mock',
      latencyMs: 1,
    };
  });
  try {
    const res = await runAgentRuntime({
      kernel, modelClient, hooks, workspaceDir: process.cwd(), sessionId: 'commands',
      systemPrompt: 'Test', userPrompt: 'test', budget: { maxSteps: 2 },
      userMessage: { role: 'user', content: 'test', attachments: [{
        kind: 'image', id: 'image', name: 'screen.png', relPath: 'screen.png', mimeType: 'image/png', size: 1,
      }] },
      toolExecutor: async () => {
        executions++;
        return { output: { exitCode: 1, stderr: 'test failure' } };
      },
    });
    expect(executions).toBe(1);
    expect(imageSeen).toBe(true);
    expect(res.invocations[0]).toMatchObject({ status: 'error', error: expect.stringContaining('test failure') });
    expect(res.verification?.status).toBe('failed');
    expect(res.run.status).toBe('budget_exhausted');
    expect(res.run.budgetExhaustionReason).toBe('max_steps');
  } finally {
    await kernel.shutdown();
  }
});

it.each([true,false])('distinguishes background acceptance from unknown command termination (%s)',async backgrounded => {
  const kernel = new Microkernel('command_status');
  try {
    const result = await runAgentRuntime({
      kernel, workspaceDir:process.cwd(), sessionId:'status', systemPrompt:'test', userPrompt:'test',
      modelClient:new MockModelClient((_req,i) => ({
        content:'', toolCalls:i ? [] : [{id:'cmd',name:'run_async_command',arguments:{command:'test'}}],
        finishReason:i ? 'stop' : 'tool_calls', model:'mock',latencyMs:1,
        usage:{promptTokens:1,completionTokens:1,totalTokens:2,cachedPromptTokens:0},
      })),
      budget:{maxSteps:2},
      toolExecutor:async () => ({output:{taskId:'t',status:backgrounded?'running':'failed',backgrounded}}),
    });
    expect(result.invocations[0].evidence?.outcome).toBe(backgrounded?'accepted':'unknown');
    if (!backgrounded) expect(result.run.status).toBe('needs_reconciliation');
  } finally { await kernel.shutdown(); }
});

it('accepts absolute workspace paths and rejects external absolute and relative paths', async () => {
  const wsDir = await mkdtemp(path.join(os.tmpdir(), 'oagent-vg-ws-'));
  const extDir = await mkdtemp(path.join(os.tmpdir(), 'oagent-vg-ext-'));
  try {
    const outsideFile = path.join(extDir, 'entry.mjs');
    await writeFile(outsideFile, 'export function activate() {}\n', 'utf8');

    const outsideReport = await runVerificationGate({
      runId: 'run-abs-ok',
      sessionId: 'sess-abs-ok',
      attempt: 1,
      workspaceDir: wsDir,
      mutatedPaths: [outsideFile],
      hasMutations: true,
    });
    expect(outsideReport.status).toBe('failed');
    const okReport = await runVerificationGate({
      runId: 'inside', sessionId: 'inside', attempt: 1, workspaceDir: extDir,
      mutatedPaths: [outsideFile], hasMutations: true,
    });
    expect(okReport.status).toBe('passed');
    expect(okReport.checks[0]?.passed).toBe(true);

    const badTraversal = await runVerificationGate({
      runId: 'run-rel-bad',
      sessionId: 'sess-rel-bad',
      attempt: 1,
      workspaceDir: wsDir,
      mutatedPaths: ['../escaped.txt'],
      hasMutations: true,
    });
    expect(badTraversal.status).toBe('failed');
  } finally {
    await rm(wsDir, { recursive: true, force: true });
    await rm(extDir, { recursive: true, force: true });
  }
});
