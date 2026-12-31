import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { ChatMessage } from '@harness/protocol';
import { MockModelClient, type CompletionRequest, type ModelClient } from '@harness/provider';
import { compactInTurnMessages } from '../src/context-manager.js';

const pairs = 150;
const outputBytes = 50 * 1024; // Production stress fixture, 50 KiB per observation.
const config = new MockModelClient(() => { throw Error('unexpected completion'); }).config;
let workspaceDir: string;
beforeEach(async () => { workspaceDir = await mkdtemp(join(tmpdir(), 'v5-fork-')); });
afterEach(async () => { await rm(workspaceDir, { recursive: true, force: true }); });

function transcript(stream: boolean) {
  const messages: ChatMessage[] = [{ role: 'system', content: 'stable' }];
  for (let i = 0; i < pairs; i++) {
    const id = 'call-' + i;
    messages.push({ role: 'assistant', content: '', toolCalls: [{ id, name: 'read_file', arguments: { path: id } }] },
      { role: 'tool', toolCallId: id, toolName: 'read_file', content: id.padEnd(outputBytes, 'x') });
  }
  // In the streaming case the retained user consumes a window by itself. Only the closed fork fits.
  messages.push({ role: 'user', content: stream ? 'y'.repeat(config.contextWindow) : 'continue' });
  return messages;
}

const estimateInput = (messages: ChatMessage[]) => messages.reduce((n, m) => n + m.content.length, 0);

async function verifyPairs(view: ChatMessage[], original: ChatMessage[], paths: string[]) {
  expect(new Set(paths).size).toBe(pairs);
  expect(view).toHaveLength(original.length);
  expect(view[0]).toEqual(original[0]);
  for (const [i, path] of paths.entries()) {
    const index = 1 + i * 2;
    expect(view[index]).toEqual(original[index]);
    expect(path).toMatch(/^\.o-artifacts\/[\w.-]+\.txt$/);
    expect(view[index + 1]).toEqual({ ...original[index + 1], content: expect.stringContaining(path) });
    expect(view[index + 1].content.length).toBeLessThan(outputBytes);
    expect(await readFile(join(workspaceDir, path), 'utf8')).toBe(original[index + 1].content);
  }
}

it('commits the dry-run mask without a model request and preserves every paired result', async () => {
  const messages = transcript(false);
  const original = structuredClone(messages);
  const paths: string[] = [];
  const complete = vi.fn();
  const result = await compactInTurnMessages({ messages, workspaceDir, estimateInput,
    contextWindow: config.contextWindow, modelClient: { config, complete, streamComplete: complete },
    onArtifact: a => paths.push(a.relPath) });
  expect(result).toMatchObject({ compacted: true, method: 'mask', maskedCount: pairs });
  expect(result.afterTokens).toBeLessThan(result.beforeTokens);
  expect(complete).not.toHaveBeenCalled();
  await verifyPairs(result.messages, original, paths);
  expect(result.messages.at(-1)).toEqual(original.at(-1));
  expect(messages).toEqual(original);
});

it.each(['summary', 'abort', '429', '502'])('streams a pre-masked fork and preserves history on %s', async outcome => {
  const messages = transcript(true);
  const original = structuredClone(messages);
  const controller = new AbortController();
  const paths: string[] = [];
  const progress = vi.fn();
  const summary = '<summary>keep the result</summary>';
  const preamble = '<analysis>private</analysis>';
  const requests: CompletionRequest[] = [];
  const modelClient: ModelClient = {
    config, complete: vi.fn(),
    async streamComplete(request, callbacks) {
      requests.push(request);
      callbacks.onTextDelta?.(preamble);
      if (outcome === 'abort') {
        controller.abort();
        request.signal?.throwIfAborted();
      }
      if (outcome !== 'summary') throw Error('HTTP ' + outcome);
      callbacks.onTextDelta?.(summary);
      return { content: preamble + summary, finishReason: 'stop', toolCalls: [], model: config.model,
        latencyMs: 0, usage: { promptTokens: 1, completionTokens: 1, cachedPromptTokens: 0, totalTokens: 2 } };
    },
  };
  const pending = compactInTurnMessages({ messages, modelClient, workspaceDir, signal: controller.signal,
    estimateInput, contextWindow: config.contextWindow, onSummaryProgress: progress,
    onArtifact: a => paths.push(a.relPath) });
  if (outcome === 'abort') {
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    expect(paths).toHaveLength(pairs);
  } else {
    const result = await pending;
    expect(result.compacted).toBe(true);
    expect(result.messages.at(-1)).toEqual(original.at(-1));
    expect(result.messages[1].content).not.toContain('private');
    if (outcome === 'summary') {
      expect(result).toMatchObject({ method: 'model', summary });
      expect(progress).toHaveBeenLastCalledWith((preamble + summary).length);
    } else {
      expect(result).toMatchObject({ method: 'fallback', error: 'HTTP ' + outcome });
      const history = paths.pop()!;
      expect(history).toMatch(/^\.o-artifacts\/history[\w.-]+\.json$/);
      expect(result.messages[1].content).toContain(history);
      // System and retained user stay live, the entire intervening prefix must be recoverable.
      expect(JSON.parse(await readFile(join(workspaceDir, history), 'utf8'))).toEqual(original.slice(1, -1));
    }
  }
  expect(messages).toEqual(original);
  expect(requests).toHaveLength(1);
  expect(requests[0].purpose).toBe('compaction');
  expect(progress).toHaveBeenCalledWith(preamble.length);
  expect(modelClient.complete).not.toHaveBeenCalled();
  await verifyPairs(requests[0].messages, original, paths);
});
