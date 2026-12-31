import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { MockModelClient, type CompletionResponse } from '@harness/provider';
import { createInitialTaskState, runAgentRuntime, type RuntimeTaskState } from '@harness/runtime';
import { HarnessServerApp } from '../src/app.js';
import { runRealAgentTurn } from '../src/agent-runner.js';
import type { ChatSession } from '../src/store.js';

const plan = [
  { id: 's1', title: 'Inspect inputs', status: 'done' as const },
  { id: 's2', title: 'Review output', status: 'in_progress' as const },
];

function reply(content: string, toolCalls: CompletionResponse['toolCalls'] = []): CompletionResponse {
  return { model: 'mock', content, toolCalls, finishReason: toolCalls.length ? 'tool_calls' : 'stop',
    latencyMs: 0, usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2, cachedPromptTokens: 0 } };
}

async function open(dataDir: string) {
  const server = new HarnessServerApp({ dataDir, runtimeId: 'v8', runtimeName: 'test',
    runtimeKind: 'local', masterSecret: 'test-only' });
  await server.init({ readOnly: true });
  return server;
}

it('finishes the persisted session plan after a status update with only one user turn', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'plan-'));
  const server = await open(dir);
  try {
    const response = await server.app.request('/api/v2/sessions', { method: 'POST',
      headers: { 'Content-Type': 'application/json' }, body: '{}' });
    const { session } = await response.json() as { session: ChatSession };
    const requests: string[] = [];
    const modelClient = new MockModelClient((req, index) => {
      requests.push(req.messages.at(-1)!.content);
      switch (index) {
        case 0: return reply('', [{ id: 'start', name: 'update_plan', arguments: { steps: plan } }]);
        case 1: return reply('Inputs inspected. Review remains.');
        case 2: return reply('', [{ id: 'inspect', name: 'list_files', arguments: { path: '.' } }]);
        case 3: return reply('', [{ id: 'finish', name: 'update_plan', arguments: { steps: [{ id: 's2', status: 'done' }] } }]);
        default: return reply('Reviewed');
      }
    });
    const message = await runRealAgentTurn({ session, modelClient, store: server.store, kernel: server.kernel,
      bootstrap: server.bootstrap, approvalBroker: server.approvalBroker, interactionBroker: server.interactionBroker,
      userContent: 'Review the workspace', signal: new AbortController().signal, emit: () => {} });
    expect(requests).toHaveLength(5);
    expect(requests[2]).toContain('s2');
    expect(requests[2]).toContain('Review output');
    expect(requests[2]).not.toContain('s1');
    const run = server.store.runtime.getRun(message.run!.id)!;
    expect(run.status).toBe('completed');
    const saved = server.store.getSession(session.id)!.planSteps;
    expect(saved.map(s => s.status)).toEqual(['done', 'done']);
    expect((run.taskState as RuntimeTaskState).plan).toEqual(saved.map(({ id, title, status }) => ({ id, title, status })));
    expect(server.store.runtime.listTurnsByRun(run.id).filter(t => t.role === 'user')).toHaveLength(1);
    expect(server.store.runtime.listToolInvocationsByRun(run.id).map(t => t.status)).toEqual(['done', 'done', 'done']);
  } finally {
    await server.shutdown();
    await rm(dir, { recursive: true, force: true });
  }
});

it('reopens a stalled checkpoint and consumes the plan, evidence and write constraint on resume', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'resume-'));
  let server = await open(dir);
  try {
    const options = () => ({ kernel: server.kernel, persistence: server.store.runtime, workspaceDir: dir,
      sessionId: 'resume', systemPrompt: 'stable', userPrompt: 'review', interactive: true });
    const initialTaskState = { ...createInitialTaskState('review'), plan, forbidWriteConstraint: '只读',
      verifiedModifiedFiles: ['a'], unverifiedModifiedFiles: ['b'], artifacts: ['.o-artifacts/report.txt'] };
    const result = await runAgentRuntime({ ...options(), initialTaskState,
      modelClient: new MockModelClient(() => reply('Review remains.')) });
    expect(result.run.status).toBe('interrupted');
    await server.shutdown();
    server = await open(dir);
    const prior = server.store.runtime.getRun(result.run.id)!.taskState as RuntimeTaskState;
    expect(prior.resumeSummary).toEqual({ remainingSteps: [plan[1]], constraints: [], forbidWriteConstraint: '只读',
      verifiedModifiedFiles: ['a'], unverifiedModifiedFiles: ['b'], artifactPaths: ['.o-artifacts/report.txt'] });
    const execute = async () => { throw Error('write reached executor'); };
    const resumed = await runAgentRuntime({ ...options(), initialTaskState: prior, priorMessages: [], toolExecutor: execute,
      modelClient: new MockModelClient((req, index) => {
        if (index) return reply('Which output should I review?');
        const suffix = req.messages.at(-1)!.content;
        for (const item of ['只读', 'Review output', 'done', '.o-artifacts/report.txt']) expect(suffix).toContain(item);
        return reply('', [{ id: 'blocked', name: 'write_file', arguments: { path: 'b', content: 'overwrite' } }]);
      }) });
    expect(resumed.invocations[0].failureClass).toBe('permission_denied');
    expect(resumed.run.status).toBe('interrupted');
  } finally {
    await server.shutdown();
    await rm(dir, { recursive: true, force: true });
  }
});
