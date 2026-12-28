import { expect, it } from 'vitest';
import { Microkernel } from '@harness/kernel';
import { MockModelClient } from '@harness/provider';
import { normalizeRunBudget, runAgentRuntime, RuntimeHookRegistry } from '../src/index.js';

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
    expect(result.run.budgetExhaustionReason).toBe(finishReason === 'length' ? 'model_output_limit' : 'max_no_progress');
    expect(result.invocations).toHaveLength(finishReason === 'length' ? 0 : 3);
  } finally {
    await kernel.shutdown();
  }
});

it('validates budget limits and keeps independent model and step caps', () => {
  for (const maxSteps of [0, -1, 1.2, Infinity, NaN]) {
    expect(() => normalizeRunBudget({ maxSteps })).toThrow();
  }
  expect(normalizeRunBudget({ maxSteps: 60 })).toMatchObject({ maxSteps: 60, maxModelRequests: 40 });
});

it('accounts for a failed command and verification without repeating tool execution', async () => {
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
      toolCalls: i ? [] : [{ id: 'cmd', name: 'run_command', arguments: { command: 'test' } }],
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
