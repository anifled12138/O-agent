import { expect, it, vi } from 'vitest';
import type { ChatMessage } from '@harness/protocol';
import { MockModelClient } from '@harness/provider';
import { withoutMask } from '../../../benchmarks/thesis/no-mask.js';
import { auditCompactionContinuity, buildSessionHandoffDigest, createInitialTaskState,
  defaultContextCompactor, type RuntimeTaskState } from '../src/index.js';

const correction = 'switch to the release branch';
const ban = '别再改文件';
const evidence = '.o-artifacts/检查 results.json';
const required = [correction, ban, 'async-1', 'bg-2', 'src/main.ts', evidence];
const state: RuntimeTaskState = {
  ...createInitialTaskState('review'), constraints: [correction], forbidWriteConstraint: ban,
  activeAsyncTaskIds: ['async-1'], activeBackgroundTaskIds: ['bg-2'],
  unverifiedModifiedFiles: ['src/main.ts'], artifactPaths: [evidence],
};
const messages: ChatMessage[] = [
  { role: 'system', content: 'fixed' }, { role: 'user', content: 'review' },
  { role: 'assistant', content: '', toolCalls: [{ id: 'c', name: 'read_file', arguments: {} }] },
  { role: 'tool', toolCallId: 'c', content: 'log\n'.repeat(5000) },
  { role: 'user', content: 'continue' },
];

function request(content: string) {
  const respond = vi.fn(() => ({ content, model: 'mock', toolCalls: [], finishReason: 'stop' as const,
    latencyMs: 0, usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2, cachedPromptTokens: 0 } }));
  const modelClient = new MockModelClient(respond);
  return { respond, modelClient, taskState: structuredClone(state), force: true,
    contextWindow: modelClient.config.contextWindow, messages };
}

it('repairs every omission in a model fork without a second request or prefix mutation', async () => {
  const input = request('review async-10 bg-20 src/main.ts.bak ' + evidence + '.old');
  const original = structuredClone(messages);
  const result = await withoutMask().compact(input);
  expect(result.method).toBe('model');
  expect(result.audit).toEqual({ stage: 2, passed: true, missingBeforeRecovery: required, recoveredItems: required });
  expect(input.respond).toHaveBeenCalledOnce();
  expect(result.messages[0]).toBe(messages[0]);
  expect(messages).toEqual(original);
  for (const item of required) expect(result.messages[1].content).toContain(item);
  expect(auditCompactionContinuity(state, result.messages, state).suffix).toBe('');
});

it('does not append text to an already complete summary', async () => {
  const clean = required.join('\n');
  const result = await withoutMask().compact(request(clean));
  expect(result.audit).toEqual({ stage: 2, passed: true, missingBeforeRecovery: [], recoveredItems: [] });
  expect(result.summary).toBe(clean);
  expect(result.messages).toEqual([messages[0], { role: 'user', content: '[上下文动态压缩摘要]\n' + clean }, messages.at(-1)]);
});

it.each([1, 3])('verifies stage %i without model calls', async stage => {
  const input = request('unused');
  const result = await defaultContextCompactor.compact({ ...input, localOnly: true,
    messages: stage === 1 ? messages : messages.filter(m => m.role === 'user' || m.role === 'system') });
  expect(result.audit).toMatchObject({ stage, recoveredItems: required });
  expect(input.respond).not.toHaveBeenCalled();
  expect(result.messages.at(-1)).toBe(messages.at(-1));
  expect(auditCompactionContinuity(state, result.messages, state).suffix).toBe('');
});

it('merges concurrent additions and lost fields while recovering only gaps', () => {
  const after = { ...state, activeAsyncTaskIds: ['async-new'], forbidWriteConstraint: undefined };
  const check = auditCompactionContinuity(state, [{ role: 'user', content: required.slice(2).join('\n') }], after);
  expect(check.audit.recoveredItems).toEqual([correction, ban, 'async-new']);
  expect(check.suffix).not.toContain(evidence);
  expect(check.suffix).not.toContain('async-1');
});

it('retains resume-only evidence and keeps unverified changes out of verified files', () => {
  const resumeSummary = { remainingSteps: [], constraints: [ban], verifiedModifiedFiles: ['a', 'b'],
    unverifiedModifiedFiles: ['b'], artifactPaths: [evidence, evidence] };
  expect(buildSessionHandoffDigest({ resumeSummary })).toMatchObject({
    constraints: [ban], verifiedModifiedFiles: ['a'], unverifiedModifiedFiles: ['b'], evidencePaths: [evidence],
  });
});
