import { afterEach, expect, it, vi } from 'vitest';
import { BudgetTracker } from '@harness/runtime';
import {
  applyGeneration, catalog, constrain, defaultWindow, HttpModelClient, inferModelDefaults,
  requestBudget, resolveCompressAt, type ProviderConfig, type ProviderKind,
} from '../src/index.js';

afterEach(() => vi.restoreAllMocks());

function config(kind: ProviderKind, model: string): ProviderConfig {
  return { id: model, name: model, kind, model, contextWindow: 128000, baseUrl: 'http://localhost/v1' };
}
const input = { messages: [{ role: 'user' as const, content: 'test' }] };
const usage = new BudgetTracker().usage;

it.each(['localhost', '127.0.0.1', '[::1]', 'remote.example'])('uses discovered context on %s', host => {
  const base = 'http://' + host + '/v1';
  const option = { id: 'unknown', enabled: true, supportsVision: false, contextWindow: 0 };
  expect(defaultWindow('openai-compatible', base)).toBe(128000);
  expect(defaultWindow('ollama', base)).toBe(8192);
  for (const kind of ['openai-compatible', 'ollama'] as const) {
    expect(constrain(option, kind, base, { native: 256000 }).contextWindow).toBe(256000);
    expect(constrain(option, kind, base, { native: 256000, deployed: 160000 }).contextWindow).toBe(160000);
    expect(constrain({ ...option, contextWindow: 32000 }, kind, base, { native: 256000 }).contextWindow).toBe(32000);
    expect(constrain(option, kind, base, { output: 50000 }).maxTokens).toBeUndefined();
  }
});

it('derives model defaults from the same vendor catalog as generation', () => {
  for (const id of ['o1', 'o3', 'o3-mini', 'o4-mini-2025-04-16']) {
    expect(catalog('openai', id)).toMatchObject({ native: 200000, output: 100000 });
    expect(inferModelDefaults(id)).toMatchObject({ contextWindow: 200000, supportsReasoning: true });
  }
  for (const id of ['claude-3-7-sonnet-latest', 'claude-opus-4', 'claude-sonnet-4-0', 'claude-opus-4-1', 'claude-haiku-4-5-20251001']) {
    expect(catalog('anthropic', id)).toMatchObject({ native: 200000, output: 64000, thinkingMode: 'budget' });
    expect(inferModelDefaults(id)).toMatchObject({ contextWindow: 200000, supportsReasoning: true });
  }
  expect(inferModelDefaults('gpt-5').contextWindow).toBe(400000);
  expect(inferModelDefaults('proxy-gpt-5').supportsReasoning).toBe(false);
  expect(resolveCompressAt()).toBe(85);
  expect([1, 10, 92, 95, 99, 100].map(n => resolveCompressAt(n))).toEqual([10, 10, 92, 95, 99, 99]);
  expect(resolveCompressAt(null, 95)).toBe(95);
});

it.each([
  ['openai', 'gpt-5'], ['openai-compatible', 'o3'], ['openai-compatible', 'relay'],
  ['deepseek', 'deepseek-chat'], ['gemini', 'gemini-2.5-flash'], ['ollama', 'local'],
] as const)('keeps an unset output limit off the wire for %s %s', async (kind, id) => {
  const model = config(kind, id);
  const options = constrain({ id, enabled: true, supportsVision: false, contextWindow: model.contextWindow }, kind, model.baseUrl);
  const client = new HttpModelClient({ ...model, ...options });
  const send = vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({
    choices: [{ finish_reason: 'stop', message: { content: 'ok' } }],
    candidates: [{ finishReason: 'STOP', content: { parts: [{ text: 'ok' }] } }],
    done: true, message: { content: 'ok' },
  }));
  const budget = requestBudget(client.config, usage, 100);
  expect(budget.maxTokens).toBeUndefined();
  await client.complete({ ...input, maxTokens: budget.maxTokens });
  const body = JSON.parse(String(send.mock.calls[0][1]?.body));
  for (const key of ['max_tokens', 'max_completion_tokens', 'generationConfig.maxOutputTokens', 'options.num_predict']) {
    expect(body).not.toHaveProperty(key);
  }
  if (kind === 'ollama') expect(body.options.num_ctx).toBe(128000);
});

it.each(['gpt-5', 'gpt-5.2', 'o1', 'o3-mini', 'openai/o4-mini'])('uses modern parameters for compatible %s', model => {
  const body = { temperature: 0.5 };
  applyGeneration(body, config('openai-compatible', model), 12000);
  expect(body).toEqual({ max_completion_tokens: 12000 });
});

it('signals compaction without deriving a generation cap from estimated free space', () => {
  const model = config('openai', 'gpt-5');
  for (const input of [127950, 128000, 128050]) {
    expect(requestBudget(model, usage, input)).toMatchObject({ needsCompaction: true, maxTokens: undefined });
    expect(requestBudget({ ...model, maxTokens: 10000 }, usage, input))
      .toMatchObject({ needsCompaction: true, maxTokens: 10000 });
  }
  expect(requestBudget({ ...model, contextWindow: 10000, maxTokens: 4096 }, usage, 8500))
    .toMatchObject({ maxTokens: 1500, needsCompaction: true });
  expect(requestBudget(model, usage, 500, 500000).maxTokens).toBeUndefined();
  expect(requestBudget(model, usage, 500, 600).maxTokens).toBe(100);
  expect(requestBudget(model, usage, 600, 600).reason).toBe('max_total_tokens');
});

it.each([
  ['anthropic', 'claude-sonnet-4-5'], ['gemini', 'gemini-2.5-pro'], ['gemini', 'gemini-2.5-flash'],
] as const)('scales %s %s budgets and leaves a visible response', (kind, id) => {
  const model = config(kind, id);
  const limits = catalog(kind, id);
  for (const maxTokens of [2048, 10000, undefined]) {
    const tiers = ['low', 'medium', 'high'].map(effort => {
      const body: { thinking?: { budget_tokens: number }; generationConfig?: { thinkingConfig: { thinkingBudget: number } } } = {};
      applyGeneration(body, { ...model, limits, effort, maxTokens });
      return body.thinking?.budget_tokens ?? body.generationConfig!.thinkingConfig.thinkingBudget;
    });
    expect(tiers[0]).toBeLessThanOrEqual(tiers[1]);
    expect(tiers[1]).toBeLessThan(tiers[2]);
    expect(tiers[2]).toBeLessThanOrEqual((maxTokens ?? limits.output!) * 0.75);
    if (kind === 'gemini') expect(tiers[2]).toBeLessThanOrEqual(id.endsWith('pro') ? 32768 : 24576);
  }
});

it('merges Gemini user parts, skips empty messages and reports malformed calls without dispatch', async () => {
  const send = vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({
    candidates: [{ finishReason: 'MALFORMED_FUNCTION_CALL', content: {
      parts: [{ text: 'partial' }, { functionCall: { name: 'unsafe' } }],
    } }],
  }));
  const client = new HttpModelClient(config('gemini', 'gemini-2.5-pro'));
  const response = await client.complete({ messages: [
    ...input.messages, { role: 'assistant', content: '' }, { role: 'user', content: 'next' },
  ] });
  expect(JSON.parse(String(send.mock.calls[0][1]?.body)).contents)
    .toEqual([{ role: 'user', parts: [{ text: 'test' }, { text: 'next' }] }]);
  expect(response).toMatchObject({ finishReason: 'length', providerFinishReason: 'MALFORMED_FUNCTION_CALL',
    content: 'partial', toolCalls: [] });
  await expect(client.complete({ messages: [{ role: 'user', content: '' }] })).rejects.toThrow(/non-empty/);
  expect(send).toHaveBeenCalledOnce();
});
