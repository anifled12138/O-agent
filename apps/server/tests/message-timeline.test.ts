import { expect, it } from 'vitest';
import { MockModelClient } from '@harness/provider';
import { HarnessServerApp } from '../src/app.js';
import { runRealAgentTurn } from '../src/agent-runner.js';
import { messageTimeline } from '../../web/src/components/messageTimeline.js';
import type { StoredMessage } from '../src/store.js';

it('keeps tool batches between the original paragraphs during generation, after save and on legacy reads', async () => {
  const app = new HarnessServerApp({ dataDir: ':memory:', runtimeId: 'local', runtimeName: 'test',
    runtimeKind: 'local', masterSecret: 'test' });
  await app.init();
  try {
    const res = await app.app.request('/api/v2/sessions', { method: 'POST',
      headers: { 'Content-Type': 'application/json' }, body: '{}' });
    const { session } = await res.json() as { session: NonNullable<ReturnType<typeof app.store.getSession>> };
    const texts = ['检查目录 📂', '再次核实', '核实完成'];
    const modelClient = new MockModelClient((_, i) => ({
      content: texts[i] ?? '核实完成', reasoning: '分析' + i,
      toolCalls: i < 2 ? [{ id: 'call-' + i, name: 'list_files', arguments: { path: '.' } }] : [],
      model: 'mock', latencyMs: 1, finishReason: i < 2 ? 'tool_calls' : 'stop',
      usage: { promptTokens: 20, cachedPromptTokens: 0, completionTokens: 3, totalTokens: 23 },
    }));
    const draft: StoredMessage = { id: 'draft', sessionId: session.id, role: 'assistant', createdAt: '',
      content: '', reasoning: '', toolCalls: [] };
    const answer = await runRealAgentTurn({ session, userContent: '列出工作区文件', modelClient,
      kernel: app.kernel, store: app.store, bootstrap: app.bootstrap, approvalBroker: app.approvalBroker,
      hooks: app.runtimeHooks, signal: new AbortController().signal, emit(ev) {
        if (ev.type === 'text_delta') draft.content += ev.delta;
        if (ev.type === 'reasoning_delta') draft.reasoning += ev.delta;
        if (ev.type === 'tool_start') draft.toolCalls.push(ev.tool);
      } });
    const order = (message: StoredMessage, streaming = false) => {
      const { parts, final } = messageTimeline(message, streaming);
      return [parts.map(part => part.type === 'tools' ? part.calls.map(c => c.id) : part.value.trim()), final];
    };
    const steps = [texts[0], ['call-0'], texts[1], ['call-1']];
    const expected = [steps, texts[2]];
    expect(order(draft, true)).toEqual([[...steps, texts[2]], undefined]);
    expect(order({ ...draft, content: texts[0] + texts[1] })).toEqual([steps, undefined]);
    expect(order(answer)).toEqual(expected);
    const stored = app.store.listMessages(session.id).at(-1)!;
    expect(order(stored)).toEqual(expected);
    for (const t of stored.toolCalls) { delete t.position; delete t.startedAt; }
    app.store.saveMessage(stored);
    const read = async () => {
      const response = await app.app.request('/api/v2/sessions/' + session.id);
      return (await response.json() as { messages: StoredMessage[] }).messages.at(-1)!;
    };
    const restored = await read();
    expect(order(restored)).toEqual(expected);
    expect(restored.toolCalls.every(t => t.startedAt)).toBe(true);
    app.store.saveMessage({ ...stored, content: '已暂停' });
    expect(order(await read())).toEqual([['已暂停', ['call-0', 'call-1']], undefined]);
  } finally { await app.shutdown(); }
});
