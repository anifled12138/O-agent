import type { TurnRecord } from '@harness/protocol';
import { expect, it } from 'vitest';
import { checkpointPrefix, hydrateTurnsToMessages, restoredAnchor } from '../src/context-manager.js';

type Turn = Omit<TurnRecord, 'id' | 'runId' | 'sessionId' | 'stepIndex' | 'createdAt'> & { id?: string };

function hydrate(...turns: Turn[]) {
  return hydrateTurnsToMessages(turns.map((turn, stepIndex) => ({
    id: `turn-${stepIndex}`, runId: 'run', sessionId: 'session', stepIndex,
    createdAt: '2026-01-01T00:00:00Z', ...turn,
  })));
}

const a = { id: 'a', name: 'read_file', arguments: { path: 'a.ts' }, providerMetadata: { signature: 'sig' } };
const b = { id: 'b', name: 'inspect', arguments: {} };
const assistant = {
  role: 'assistant' as const, content: 'Checking files', reasoning: 'Compare both files',
  attachments: [{ id: 'file', name: 'a.ts', mimeType: 'text/plain', size: 1, kind: 'file' as const, relPath: 'a.ts' }],
  providerMetadata: { trace: 'assistant' },
};
const resultA = {
  role: 'tool' as const, toolCallId: a.id, toolName: a.name, content: 'first', providerMetadata: { trace: 'read' },
};
const resultB = { role: 'tool' as const, toolCallId: b.id, toolName: b.name, content: 'inspection' };
const done = { role: 'assistant' as const, content: 'Done' };

it('preserves call order, reverse result order, metadata and the next assistant', () => {
  const batch = { ...assistant, toolCalls: [a, b] };
  expect(hydrate(batch, resultB, resultA, done)).toEqual([batch, resultB, resultA, done]);
});

it('drops an early result and the later empty assistant with no adjacent result', () => {
  expect(hydrate(resultA, { role: 'assistant', content: '', toolCalls: [a] })).toEqual([]);
});

it('keeps only the first matching result and ignores unrelated IDs and missing calls', () => {
  const unrelated = { ...resultB, toolCallId: 'other' };
  expect(hydrate({ ...assistant, toolCalls: [a, b] }, unrelated, resultA, { ...resultA, content: 'retry' }))
    .toEqual([{ ...assistant, toolCalls: [a] }, resultA]);
});

it('keeps assistant text and metadata when a user separates the call from its result', () => {
  const user = { role: 'user' as const, content: 'Change direction' };
  const messages = hydrate({ ...assistant, toolCalls: [a] }, user, resultA);
  expect(messages).toEqual([assistant, user]);
  expect(messages[0]).not.toHaveProperty('toolCalls');
});

it('does not carry a pending call across another assistant batch', () => {
  const next = { ...done, toolCalls: [b] };
  expect(hydrate({ ...assistant, toolCalls: [a] }, next, resultA, resultB)).toEqual([assistant, next, resultB]);
});

it('restores the checkpoint anchor and pairs a saved call with the first resumed result', () => {
  const id = checkpointPrefix + 'resume';
  const saved = [{ role: 'user', content: 'Summary' }, { ...assistant, toolCalls: [a] }];
  const messages = hydrate(
    { role: 'user', content: 'Old history' },
    { id, role: 'guidance', content: JSON.stringify(saved) },
    resultA, done,
  );
  expect(messages).toEqual([...saved, resultA, done]);
  expect(restoredAnchor(messages)).toBe(id);
});
