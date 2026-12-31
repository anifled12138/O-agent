import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import type { ChatMessage } from '@harness/protocol';
import { MockModelClient, type CompletionResponse, type ModelClient } from '@harness/provider';
import { compactInTurnMessages } from '../src/context-manager.js';

const response: CompletionResponse = {
  content: '<summary>done</summary>', finishReason: 'stop', model: 'mock', toolCalls: [], latencyMs: 0,
  usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2, cachedPromptTokens: 0 },
};
const config = new MockModelClient(() => response).config;

it('streams a pre-masked fork with verified artifacts and isolated progress', async () => {
  const workspaceDir = await mkdtemp(join(tmpdir(), 'fork-'));
  try {
    const messages: ChatMessage[] = [
      { role: 'user', content: 'x'.repeat(6500) },
      { role: 'assistant', content: '', toolCalls: [{ id: 'c', name: 'inspect', arguments: {} }] },
      { role: 'tool', toolCallId: 'c', content: 'z'.repeat(1500) },
      { role: 'user', content: 'continue' },
    ];
    const original = structuredClone(messages);
    const progress = vi.fn();
    let artifact = '';
    const modelClient: ModelClient = {
      config, complete: vi.fn(),
      async streamComplete(request, callbacks) {
        expect(request.purpose).toBe('compaction');
        expect(request.effort).toBeUndefined();
        expect(request.messages.at(-1)?.content).not.toContain('<analysis>');
        expect(request.messages[2].content).toContain(artifact);
        expect(await readFile(join(workspaceDir, artifact), 'utf8')).toBe(original[2].content);
        callbacks.onReasoningDelta?.('private');
        callbacks.onTextDelta?.(response.content);
        return response;
      },
    };
    const result = await compactInTurnMessages({
      modelClient, messages, effort: 'high', contextWindow: 10000, workspaceDir, force: true,
      estimateInput: input => input.reduce((sum, m) => sum + m.content.length, 0),
      onArtifact: a => { artifact = a.relPath; }, onSummaryProgress: progress,
    });
    expect(result.method).toBe('model');
    expect(result.summary).toBe(response.content);
    expect(progress).toHaveBeenCalledExactlyOnceWith(response.content.length);
    expect(modelClient.complete).not.toHaveBeenCalled();
    expect(messages).toEqual(original);
  } finally {
    await rm(workspaceDir, { recursive: true, force: true });
  }
});

it.each(['429', 'timeout', 'length'])('recovers the full original prefix after %s', async failure => {
  const workspaceDir = await mkdtemp(join(tmpdir(), 'fallback-'));
  try {
    const messages: ChatMessage[] = [{ role: 'user', content: 'original' }, { role: 'user', content: 'latest' }];
    let artifact = '';
    const result = await compactInTurnMessages({
      messages, workspaceDir, contextWindow: config.contextWindow, force: true,
      modelClient: { config, async complete() {
        if (failure === 'length') return { ...response, finishReason: 'length' };
        throw new Error(failure);
      } },
      onArtifact: a => { artifact = a.relPath; },
    });
    expect(result.method).toBe('fallback');
    expect(result.error).toBeTruthy();
    expect(result.summary).toContain(artifact);
    expect(JSON.parse(await readFile(join(workspaceDir, artifact), 'utf8'))).toEqual(messages.slice(0, -1));
    expect(result.messages.at(-1)).toEqual(messages.at(-1));
  } finally {
    await rm(workspaceDir, { recursive: true, force: true });
  }
});
