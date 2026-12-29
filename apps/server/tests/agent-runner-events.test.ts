import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { Microkernel } from '@harness/kernel';
import { MockModelClient } from '@harness/provider';
import { runAgentRuntime } from '@harness/runtime';
import { saveAssistantMessage } from '../src/agent-runner-events.js';
import { HarnessStore, type StoredMessage } from '../src/store.js';

it('rolls back a lost final message link and reads back the retried answer after restart', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'agent-events-'));
  const db = join(dir, 'test.sqlite');
  const kernel = new Microkernel('test');
  let store = new HarnessStore(db);
  try {
    const sessionId = 'session';
    const modelClient = new MockModelClient(() => ({
      model: 'mock', latencyMs: 1, content: 'answer', toolCalls: [], finishReason: 'stop',
      usage: { promptTokens: 3, completionTokens: 1, totalTokens: 4, cachedPromptTokens: 0 },
    }));
    const { run, finalText } = await runAgentRuntime({
      kernel, modelClient, persistence: store.runtime, workspaceDir: dir, sessionId,
      userPrompt: 'question', systemPrompt: 'test',
    });
    const message: StoredMessage = {
      id: 'answer', sessionId, role: 'assistant', content: finalText, toolCalls: [], createdAt: new Date().toISOString(),
    };
    const write = vi.spyOn(store.runtime, 'saveRun').mockImplementationOnce(() => undefined);
    expect(() => saveAssistantMessage(store, message, run)).toThrow(/link persistence/);
    expect(store.listMessages(sessionId)).toEqual([]);
    expect(store.runtime.getRun(run.id)?.finalMessageId).toBeUndefined();
    expect(run.finalMessageId).toBeUndefined();
    write.mockRestore();
    saveAssistantMessage(store, message, run);
    store.close();
    store = new HarnessStore(db);
    const saved = store.runtime.getRun(run.id);
    expect(saved).toMatchObject({ status: 'completed', finalMessageId: message.id });
    expect(store.listMessages(sessionId)).toMatchObject([{ id: saved?.finalMessageId, content: 'answer' }]);
  } finally {
    store.close();
    await kernel.shutdown();
    await rm(dir, { recursive: true, force: true });
  }
});
