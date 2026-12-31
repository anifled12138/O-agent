import { expect, it } from 'vitest';
import { MockModelClient } from '@harness/provider';
import type { ChatMessage } from '@harness/protocol';
import { classifySteeringIntent, compactInTurnMessages, createInitialTaskState, writeBlock } from '../src/index.js';
import type { RunAgentParams } from '../src/runner.js';

it.each(['先告诉我做到哪了', '现在做到哪了', '进度怎么样？', '目前进展', "what's the status", 'where are we at',
  '鍏堝憡璇夋垜鍋氬埌鍝簡', '鐜板湪鍋氬埌鍝簡', '杩涘害鎬庝箞鏍?', '鐩墠杩涘睍'])('isolates %s', text => {
  expect(classifySteeringIntent(text)).toBe('status_inquiry');
});

it.each(['别再改文件', '不要再修改文件', '停止改代码', '不要改任何文件', 'stop editing files',
  'do not modify files', 'read only from now on', '鍒啀鏀规枃浠?', '涓嶈鍐嶄慨鏀规枃浠?', '鍋滄鏀逛唬鐮?', '涓嶈鏀逛换浣曟枃浠?'])('recognizes %s', text => {
  expect(classifySteeringIntent(text)).toBe('forbid_constraint');
});

it('preserves mixed requests and allows reads under a write ban', () => {
  expect(classifySteeringIntent('目前进展？再编辑文件')).toBe('supplement');
  expect(classifySteeringIntent("what's the status? switch to docs")).toBe('direction_change');
  expect(classifySteeringIntent('现在做到哪了？不要再修改文件')).toBe('forbid_constraint');
  const state = createInitialTaskState('work');
  const params = {} as RunAgentParams;
  expect(writeBlock(params, state, 'write_file')).toBeUndefined();
  state.forbidWriteConstraint = '别再改文件';
  for (const name of ['write_file', 'edit_file', 'apply_patch', 'delete_file'])
    expect(writeBlock(params, state, name)).toBeDefined();
  for (const effect of ['workspace_write', 'external_side_effect'])
    expect(writeBlock(params, state, 'custom', effect)).toBeDefined();
  expect(writeBlock(params, state, 'read_file', 'read_only')).toBeUndefined();
});

it.each(['mask', 'model', 'local', 'fallback'])('recovers authoritative evidence during %s', async method => {
  const state = { ...createInitialTaskState('work'), constraints: ['preserve layout'],
    forbidWriteConstraint: '别再改文件', activeAsyncTaskIds: ['async-1'], activeBackgroundTaskIds: ['process-2'],
    unverifiedModifiedFiles: ['src/a.ts'] };
  const messages: ChatMessage[] = [
    { role: 'system', content: 'stable' }, { role: 'user', content: 'start' },
    { role: 'assistant', content: '', toolCalls: [{ id: 'c', name: 'read_file', arguments: { path: 'x' } }] },
    { role: 'tool', toolCallId: 'c', content: method === 'mask' ? 'line\n'.repeat(1000) : 'ok' },
    { role: 'user', content: 'continue' },
  ];
  const original = structuredClone(messages);
  const modelClient = new MockModelClient(() => {
    if (method === 'fallback') throw new Error('offline');
    return { content: 'summary omitting all evidence', toolCalls: [], finishReason: 'stop', latencyMs: 0,
      model: 'test', usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2, cachedPromptTokens: 0 } };
  });
  const result = await compactInTurnMessages({ modelClient, messages, contextWindow: modelClient.config.contextWindow,
    force: true, localOnly: method === 'local', taskState: state, recovery: 'stale' });
  expect(result.method).toBe(method);
  expect(result.messages[0]).toEqual(messages[0]);
  expect(result.messages.at(-1)).toEqual(messages.at(-1));
  expect(messages).toEqual(original);
  for (const value of ['preserve layout', '别再改文件', 'async-1', 'process-2', 'src/a.ts'])
    expect(result.messages.some(m => m.role === 'user' && m.content.includes(value))).toBe(true);
});
