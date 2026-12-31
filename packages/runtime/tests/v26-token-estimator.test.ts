import type { CapabilityContract, ChatMessage } from '@harness/protocol';
import { describe, expect, it } from 'vitest';
import { estimateChatMessagesTokens, estimateTextTokens, schemaTokens } from '../src/token-estimator.js';

describe('estimateTextTokens', () => {
  it('preserves empty and ASCII estimates', () => {
    expect(estimateTextTokens('')).toBe(0);
    const ascii = 'Hello, world!\n12345';
    expect(estimateTextTokens(ascii)).toBe(Math.ceil(ascii.length / 3.8));
  });

  it.each([
    ['unified ideographs', '中文测试汉字'],
    ['punctuation', '，。！？（）【】'],
    ['kana', 'ひらがなカタカナ'],
    ['Hangul', '안녕하세요'],
    ['Extension A', '\u3400\u3401\u4dbe\u4dbf'],
    ['compatibility ideographs', '\uf900\uf901\uf902\uf903'],
    ['halfwidth and fullwidth forms', 'ＡＢ１２ｶﾅ'],
  ])('uses the CJK weight for %s', (_, text) => {
    expect(estimateTextTokens(text)).toBe(Math.ceil(text.length * 0.8));
  });

  it('includes block endpoints and excludes neighboring gaps', () => {
    // A single code unit rounds to one token under either weight.
    for (const char of '\u3000\u303f\u3040\u30ff\u3400\u4dbf\u4e00\u9fff\uac00\ud7af\uf900\ufaff\uff00\uffef') {
      expect(estimateTextTokens(char + char)).toBe(2);
    }
    for (const char of '\u2fff\u3100\u33ff\u4dc0\u4dff\ua000\uabff\ud7b0\uf8ff\ufb00\ufeff\ufff0') {
      expect(estimateTextTokens(char + char)).toBe(1);
    }
  });

  it('rounds once across mixed text', () => {
    expect(estimateTextTokens('ID：值。')).toBe(Math.ceil(3 * 0.8 + 2 / 3.8));
  });
});

describe('estimateChatMessagesTokens', () => {
  const call = { id: 'c', name: 'search', arguments: { query: '日本語、カナ。' } };

  it('counts only assistant tool-call reasoning after the last user message', () => {
    const messages: ChatMessage[] = [
      { role: 'user', content: 'start' },
      { role: 'assistant', content: '', reasoning: 'previous', toolCalls: [{ ...call, id: 'old' }] },
      { role: 'user', content: 'continue' },
      { role: 'assistant', content: '', reasoning: '推理过程。', toolCalls: [call] },
      { role: 'tool', content: 'result', toolCallId: call.id, reasoning: 'ignored' },
      { role: 'assistant', content: 'done', reasoning: 'no call' },
    ];
    const baseline = messages.map(message => ({ ...message, reasoning: undefined }));
    expect(estimateChatMessagesTokens(messages) - estimateChatMessagesTokens(baseline))
      .toBe(estimateTextTokens('推理过程。'));
  });

  it('counts the tool name, serialized arguments and both overheads', () => {
    expect(estimateChatMessagesTokens([{ role: 'assistant', content: '', toolCalls: [call] }]))
      .toBe(16 + 16 + estimateTextTokens(call.name) + estimateTextTokens(JSON.stringify(call.arguments)));
  });

  it.each([['image', 850], ['file', 40]] as const)('charges the %s attachment weight', (kind, weight) => {
    const mimeType = kind === 'image' ? 'image/png' : 'text/plain';
    const attachments = [{ id: 'a', name: 'sample', relPath: 'sample', size: 1, kind, mimeType }];
    expect(estimateChatMessagesTokens([{ role: 'user', content: '', attachments }])).toBe(16 + weight);
  });
});

it('estimates empty and populated capability schemas deterministically', () => {
  const tool: CapabilityContract = {
    id: 'search', name: 'search', version: '1', tier: 'BUILTIN', digest: 'fixture',
    runtimeScope: 'portable', effectClass: 'read_only', description: '検索します。', tags: [],
    inputSchema: { type: 'object' }, outputSchema: { type: 'string' },
    permissions: {
      fsReadPaths: [], fsWritePaths: [], netHttpsHosts: [], secretNames: [], trustedCommands: [],
      maxMemoryMb: 0, timeoutMs: 0,
    },
    status: 'active', evidenceCount: 0, createdAt: '', updatedAt: '',
  };
  expect(schemaTokens([])).toBe(0);
  const count = schemaTokens([tool]);
  expect(count).toBeGreaterThan(0);
  expect(schemaTokens([tool])).toBe(count);
});
