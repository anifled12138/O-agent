import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { makeCoreContract, Microkernel } from '@harness/kernel';
import type { ChatMessage, RunRecord, ToolCallRequest, TurnRecord } from '@harness/protocol';
import { MockModelClient, type CompletionRequest, type CompletionResponse } from '@harness/provider';
import {
  checkpointPrefix, classifyToolFailure, compactInTurnMessages, createInitialTaskState,
  estimateChatMessagesTokens, recoveryBlock, runAgentRuntime, runDagTurn, runVerificationGate, RuntimeHookRegistry,
  type RunAgentParams, type RuntimePersistencePort,
} from '../src/index.js';
import { schemaTokens } from '../src/token-estimator.js';
import { TokenCalibration } from '../src/request-budget.js';

function reply(content: string, finishReason: CompletionResponse['finishReason'] = 'stop',
  toolCalls: ToolCallRequest[] = []): CompletionResponse {
  return { model: 'mock', latencyMs: 0, content, toolCalls, finishReason,
    usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0, cachedPromptTokens: 0 } };
}

function store(turns: TurnRecord[] = []): RuntimePersistencePort {
  const records = new Map<string, RunRecord>();
  return {
    getRun: id => records.get(id), saveRun: run => records.set(run.id, structuredClone(run)),
    listRunsBySession: () => [...records.values()], acquireRunLease: () => true,
    releaseRunLease: vi.fn(), heartbeatRunLease: vi.fn(),
    appendTurn: turn => turns.push(structuredClone(turn)), listTurnsByRun: id => turns.filter(t => t.runId === id),
    listTurnsBySession: (_, limit) => limit === -1 ? turns.slice() : turns.slice(-(limit ?? 300)),
    saveVerification: vi.fn(), listVerificationsByRun: () => [], saveArtifact: vi.fn(), listArtifactsBySession: () => [],
    saveToolInvocation: vi.fn(), listToolInvocationsByRun: () => [],
  };
}

let params: RunAgentParams & { persistence: RuntimePersistencePort };
let turns: TurnRecord[];
const tool = makeCoreContract({ name: 'inspect', id: 'test.inspect', description: 'Read',
  pluginId: 'test', effectClass: 'read_only', exposure: 'core', inputSchema: { type: 'object' } });
const call = { id: 'A', name: 'inspect', arguments: {} };
const cache = (req: CompletionRequest) => (req as CompletionRequest & { promptCacheKey: string }).promptCacheKey;
const user = (content: string): ChatMessage => ({ role: 'user', content });
const group = (id: string, content: string): ChatMessage[] => [
  { role: 'assistant', content: 'reason', toolCalls: [{ ...call, id }] },
  { role: 'tool', toolName: call.name, toolCallId: id, content },
];

beforeEach(async () => {
  turns = [];
  params = {
    kernel: new Microkernel('test'), sessionId: 's', persistence: store(turns), interactive: true,
    workspaceDir: await mkdtemp(join(tmpdir(), 'rt-continuation-')), userPrompt: 'go', systemPrompt: 'stable',
    modelClient: new MockModelClient(() => reply('done')), extraTools: [tool],
  };
});

afterEach(async () => {
  vi.useRealTimers();
  await params.kernel.shutdown();
  // Windows can retain a closing console's working directory briefly after the process exit.
  // Retry only that OS lock, under the test runner's own teardown deadline.
  for (;;) {
    try {
      await rm(params.workspaceDir, { recursive: true, force: true });
      break;
    } catch (error) {
      if (process.platform !== 'win32' || (error as NodeJS.ErrnoException).code !== 'EBUSY') throw error;
      await new Promise<void>(resolve => setImmediate(resolve));
    }
  }
});

it('masks old observations in one batch, preserves reasoning, then restores the exact checkpoint after restart', async () => {
  params.persistence.getTurnById = vi.fn((sessionId, turnId) =>
    turns.find(t => t.sessionId === sessionId && t.id === turnId));
  const output = 'ab\n'.repeat(2500);
  const history = [user('original'), ...group('old', output), ...group('protected', 'recent')];
  const requests: CompletionRequest[] = [];
  params.modelClient = new MockModelClient(req => { requests.push(req); return reply('done'); });
  params.modelClient.config.contextWindow = 2300;
  const first = await runAgentRuntime({ ...params, priorMessages: history });
  expect(requests).toHaveLength(1);
  expect(requests[0].messages[2]).toEqual(history[1]);
  expect(history[2].content).toBe(output);
  expect(params.persistence.getTurnById).toHaveBeenCalledWith('s', expect.stringContaining(checkpointPrefix));
  const artifact = first.artifacts[0];
  expect(requests[0].messages[3].content).toContain(artifact.relPath);
  expect(await readFile(join(params.workspaceDir, artifact.relPath), 'utf8')).toBe(output);
  expect(params.kernel.events.getTaskEvents('s').filter(e => e.kind === 'context.observation_masked')).toHaveLength(1);
  const restarted = store(JSON.parse(JSON.stringify(turns)));
  await runAgentRuntime({ ...params, persistence: restarted, userPrompt: 'continue' });
  expect(requests[1].messages.slice(0, requests[0].messages.length)).toEqual(requests[0].messages);
  expect(cache(requests[1])).toEqual(cache(requests[0]));
  expect(requests[1].messages.at(-1)?.content).toBe('continue');
});

it('masks a large summary fork when masking alone is insufficient, strips analysis and protects a whole tail group', async () => {
  const messages: ChatMessage[] = [{ role: 'system', content: 'system' }, user('X'.repeat(27000)),
    ...group('old', 'x'.repeat(500)), ...group('recent', 'y'.repeat(400))];
  const original = structuredClone(messages);
  const requests: CompletionRequest[] = [];
  const modelClient = new MockModelClient(req => {
    requests.push(req);
    return reply('<analysis>private</analysis>\n<summary>review</summary>');
  });
  const state = createInitialTaskState('goal'.repeat(500));
  state.constraints.push('must\npreserve', 'must\npreserve');
  const result = await compactInTurnMessages({ messages, modelClient, contextWindow: 8500, tools: [tool],
    taskState: state, workspaceDir: params.workspaceDir, keepRecentCount: 1, promptCacheKey: 'key' });
  expect(result.method).toBe('model');
  expect(messages).toEqual(original);
  expect(requests).toHaveLength(1);
  expect(requests[0]).toMatchObject({ tools: [tool], promptCacheKey: 'key' });
  expect(requests[0]).not.toHaveProperty('maxTokens');
  expect(requests[0].messages.slice(0, 3)).toEqual(original.slice(0, 3));
  expect(requests[0].messages[3].content).toContain('.o-artifacts/');
  expect(requests[0].messages.slice(4, -1)).toEqual(original.slice(4));
  expect(requests[0].messages.at(-1)?.content).toContain('TEXT ONLY, do NOT call tools');
  expect(result.messages.slice(-2)).toEqual(original.slice(-2));
  expect(result.summary).toBe('<summary>review</summary>\n' + recoveryBlock(state));
  expect(result.summary).toContain(state.goal);
  expect(result.summary?.match(/must\npreserve/g)).toHaveLength(1);
  expect(result.summary).not.toContain('private');
});

it('forks at the last closed prefix while a compaction tool is still running', async () => {
  const closed = [user('earlier'), ...group('finished', 'value')];
  const pending: ChatMessage = { role: 'assistant', content: '', toolCalls: [call] };
  const requests: CompletionRequest[] = [];
  const modelClient = new MockModelClient(req => {
    requests.push(req);
    return reply('<summary>earlier work</summary>');
  });
  const result = await compactInTurnMessages({ modelClient, contextWindow: modelClient.config.contextWindow,
    messages: [...closed, pending], force: true });
  expect(requests[0].messages.slice(0, -1)).toEqual(closed);
  expect(result.method).toBe('model');
  expect(result.messages.at(-1)).toEqual(pending);
});

it('meters budgeted forks after hooks and schemas and does not thrash on a small increment', async () => {
  const requests: CompletionRequest[] = [];
  params.hooks = new RuntimeHookRegistry();
  params.hooks.register({ id: 'append', beforeModelRequest({ messages, stepIndex }) {
    if (stepIndex === 1) messages.push(user('Y'.repeat(6400)));
  } });
  params.modelClient = new MockModelClient(req => {
    requests.push(req);
    if (req.messages.at(-1)?.content.startsWith('TEXT ONLY')) return reply('<summary>short</summary>');
    if (requests.length === 2) return reply('', 'tool_calls', [call]);
    return reply('done');
  });
  params.modelClient.config.contextWindow = 2100;
  params.toolExecutor = async () => ({ output: 'small' });
  const result = await runAgentRuntime({ ...params, budget: { maxTotalTokens: 10000 },
    priorMessages: [user('X'.repeat(700))] });
  expect(requests).toHaveLength(3);
  expect(requests[0].messages.at(-2)?.content).toBe('Y'.repeat(6400));
  expect(requests[0].tools).toEqual([tool]);
  expect(cache(requests[0])).not.toBe(cache(requests[1]));
  expect(cache(requests[1])).toBe(cache(requests[2]));
  expect(result.run.usage).toMatchObject({ estimated: true, modelRequests: 3 });
  expect(result.usage.totalTokens).toBeGreaterThan(5000);
  expect(result.run.status).toBe('completed');
});

it('calibrates incremental schema and message changes only from measured input', () => {
  const meter = new TokenCalibration();
  const base = estimateChatMessagesTokens([user('go')]);
  const delta = estimateChatMessagesTokens([user('again')]) + schemaTokens([tool]);
  const usage = { promptTokens: base * 2, completionTokens: 1, cachedPromptTokens: 0, totalTokens: base * 2 + 1 };
  meter.observe(base, usage);
  meter.observe(base + delta, { ...usage, estimated: true });
  expect(meter.estimate(base + delta)).toBe(usage.promptTokens + delta * 2);
});

it('exposes a fork error, archives every byte and refuses to publish a checkpoint that fails readback', async () => {
  const old = user('history'.repeat(1000));
  params.modelClient = new MockModelClient(() => { throw new Error('summary offline'); });
  const result = await compactInTurnMessages({ messages: [old, user('now')], modelClient: params.modelClient,
    force: true, contextWindow: 4000, workspaceDir: params.workspaceDir });
  expect(result).toMatchObject({ method: 'fallback', error: 'summary offline' });
  const path = result.summary!.match(/\.o-artifacts\/\S+\.json/)![0];
  expect(JSON.parse(await readFile(join(params.workspaceDir, path), 'utf8'))).toEqual([old]);
  params.modelClient.config.contextWindow = 2100;
  params.persistence.appendTurn = t => { if (!t.id.startsWith(checkpointPrefix)) turns.push(t); };
  await expect(runAgentRuntime({ ...params, priorMessages: [old] })).rejects.toThrow('checkpoint readback');
  const events = params.kernel.events.getTaskEvents('s');
  expect(events.some(e => e.kind === 'context.compacted')).toBe(false);
  expect(events.at(-1)?.kind).toBe('task.failed');
});

it('joins split text exactly and stops without false completion on a repeated fragment', async () => {
  const requests: CompletionRequest[] = [];
  params.modelClient = new MockModelClient((req, i) => {
    requests.push(req);
    return i ? reply('world') : reply('Hello ', 'length');
  });
  const result = await runAgentRuntime(params);
  expect(result.finalText).toBe('Hello world');
  expect(result.usage.estimated).toBe(true);
  expect(requests[1].messages.slice(-2)).toMatchObject([
    { role: 'assistant', content: 'Hello ' }, user('请从中断处直接继续，不要重复已输出内容'),
  ]);
  expect(cache(requests[0])).toBe(cache(requests[1]));
  expect(params.kernel.events.getTaskEvents('s').some(e => e.kind === 'turn.continuation')).toBe(true);
  params.modelClient = new MockModelClient(() => reply('fragment', 'length'));
  const repeated = await runAgentRuntime(params);
  expect(repeated.run.status).toBe('interrupted');
  expect(repeated.finalText.match(/fragment/g)).toHaveLength(1);
});

it.each(['length', 'tool_calls'] as const)('never dispatches a partial batch (%s)', async reason => {
  const requests: CompletionRequest[] = [];
  params.modelClient = new MockModelClient((req, i) => {
    requests.push(req);
    return i ? reply('done') : reply('', reason, reason === 'length' ? [call] :
      [call, { ...call, id: 'bad', arguments: { _parseError: 'incomplete' } }]);
  });
  params.toolExecutor = vi.fn();
  const result = await runAgentRuntime(params);
  expect(result.run.status).toBe('completed');
  expect(params.toolExecutor).not.toHaveBeenCalled();
  expect(requests[1].messages.at(-1)?.content).toContain('拆分');
  expect(turns.some(t => t.toolCalls)).toBe(false);
});

it('compacts and retries HTTP 400 under the same step lease', async () => {
  const requests: CompletionRequest[] = [];
  params.modelClient = new MockModelClient((req, i) => {
    requests.push(req);
    if (!i) throw new Error('HTTP 400: prompt is too long');
    return reply(i === 1 ? '<summary>recovered</summary>' : 'ok');
  });
  params.priorMessages = [user('early'.repeat(2000))];
  const result = await runAgentRuntime(params);
  expect(result.run.status).toBe('completed');
  expect(requests[1].messages.slice(0, -1)).toEqual(requests[0].messages);
  expect(requests.at(-1)?.messages[1].content).toContain('<summary>recovered</summary>');
  expect(cache(requests[0])).not.toBe(cache(requests.at(-1)!));
  expect(params.kernel.events.getTaskEvents('s').filter(e => e.kind === 'run.step_started')).toHaveLength(1);
});

it('recalculates a budgeted output reservation when the only input group cannot be compacted', async () => {
  const requests: CompletionRequest[] = [];
  params.modelClient = new MockModelClient(req => {
    requests.push(req);
    if (requests.length === 1) throw new Error('HTTP 400: prompt is too long: 400 tokens');
    return reply('accepted');
  });
  params.modelClient.config.contextWindow = 1000;
  const result = await runAgentRuntime({ ...params, budget: { maxTotalTokens: 1000 } });
  expect(result.run.status).toBe('completed');
  expect(requests[1].messages).toEqual(requests[0].messages);
  expect(requests[1].maxTokens).toBe(600);
});

it('discards uncommitted deltas and retries the same prefix after a socket drop', async () => {
  let tries = 0;
  params.modelClient.streamComplete = async (_, callbacks) => {
    if (!tries++) {
      callbacks.onTextDelta?.('discard me');
      throw new Error('UND_ERR_SOCKET');
    }
    return reply('accepted');
  };
  const result = await runAgentRuntime(params);
  expect(result.finalText).toBe('accepted');
  expect(result.run.usage.modelRequests).toBe(2);
  expect(JSON.stringify(turns)).not.toContain('discard me');
});

it('survives repeated failed batches and verification failures until the evidence passes', async () => {
  const snapshots: ChatMessage[][] = [];
  params.modelClient = new MockModelClient((req, i) => {
    snapshots.push(req.messages);
    return i < 24 ? reply('', 'tool_calls', [{ ...call, id: String(i) }]) : reply('answer');
  });
  params.toolExecutor = async () => { throw new Error('unchanged failure'); };
  let attempt = 0;
  params.verifiers = [{ kind: 'custom', id: 'check', name: 'fix', run: async () =>
    ({ passed: ++attempt === 5, summary: 'missing', details: 'evidence'.repeat(200) }) }];
  const result = await runAgentRuntime(params);
  expect(result.run.status).toBe('completed');
  expect(result.verification?.attempt).toBe(5);
  expect(snapshots.at(-1)?.at(-1)?.content).toContain('evidence'.repeat(200));
  expect(snapshots.flat().some(m => m.content.includes('连续 2 步'))).toBe(true);
  expect(result.run.usage.noProgressSteps).toBe(3);
});

it('charges only unchanged verification evidence to an explicit no-progress budget', async () => {
  let attempt = 0;
  const result = await runAgentRuntime({ ...params, budget: { maxNoProgressSteps: 1 },
    verifiers: [{ kind: 'custom', id: 'check', name: 'fix', run: async () =>
      ({ passed: false, summary: 'missing', details: ++attempt === 1 ? 'first' : 'next' }) }] });
  expect(result.run.budgetExhaustionReason).toBe('max_no_progress');
  expect(attempt).toBe(3);
});

it('pairs confirmed-effect denials, keeps full arguments and stores identical model and audit results', async () => {
  params.persistence.confirmedEffect = () => true;
  const args = { payload: 'content'.repeat(1000) };
  const requests: CompletionRequest[] = [];
  params.modelClient = new MockModelClient((req, i) => {
    requests.push(req);
    return i ? reply('done') : reply('', 'tool_calls', [{ ...call, arguments: args }]);
  });
  params.toolExecutor = vi.fn();
  const result = await runAgentRuntime(params);
  expect(params.toolExecutor).not.toHaveBeenCalled();
  expect(result.invocations[0]).toMatchObject({ status: 'denied', failureClass: 'permission_denied' });
  expect(JSON.parse(result.invocations[0].argsJson)).toEqual(args);
  expect(requests[1].messages.at(-1)?.content).toEqual(turns.find(t => t.role === 'tool')!.content);
  expect(requests[1].messages.at(-1)?.toolCallId).toBe(call.id);
});

it('treats grep with no matches as exploratory and accepts later verification evidence', async () => {
  params.modelClient = new MockModelClient((_, i) => i ? reply('none') :
    reply('', 'tool_calls', [{ ...call, name: 'run_command', arguments: { command: 'grep pattern file' } }]));
  params.toolExecutor = async () => ({ output: { exitCode: 1 } });
  const result = await runAgentRuntime(params);
  expect(result.invocations[0].status).toBe('error');
  expect(result.run.status).toBe('completed');
});

it('streams a command log larger than one MiB and honors short caller deadlines', async () => {
  const input = { runId: 'r', sessionId: 's', workspaceDir: params.workspaceDir, hasMutations: false,
    attempt: 1, mutatedPaths: [] };
  const result = await runVerificationGate({ ...input, specs: [
    { kind: 'command', id: 'log', name: 'log', command: 'node -e "process.stdout.write(\'a\'.repeat(1100000)+\'END\')"' },
    { kind: 'command', id: 'timer', name: 'timer', timeoutMs: 1,
      command: process.platform === 'win32' ? 'Start-Sleep -Milliseconds 500' : 'sleep 0.5' },
  ] });
  expect(result.checks[0].passed).toBe(true);
  const log = result.checks[0].details!.split(' ')[1];
  expect((await readFile(join(params.workspaceDir, log), 'utf8')).trimEnd()).toBe('a'.repeat(1100000) + 'END');
  expect(result.checks[1].summary).toContain('timeout');
});

it('aborts in-flight generation on heartbeat loss and records an interrupted run', async () => {
  vi.useFakeTimers();
  params.persistence.heartbeatRunLease = () => { throw Error('lost ownership'); };
  params.modelClient.streamComplete = async ({ signal }) => new Promise((_, reject) => {
    signal!.addEventListener('abort', () => reject(signal!.reason), { once: true });
  });
  const run = runAgentRuntime(params);
  await vi.advanceTimersByTimeAsync(15000);
  expect((await run).run).toMatchObject({ status: 'interrupted', stopReason: expect.stringContaining('lost ownership') });
  expect(params.persistence.releaseRunLease).toHaveBeenCalledOnce();
});

it('interrupts a DAG when a conditional lease update silently affects no rows', async () => {
  vi.useFakeTimers();
  params.persistence.getActiveLease = () => undefined;
  const dag = runDagTurn(params, async ({ signal }) => new Promise((_, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
  }));
  const rejected = expect(dag).rejects.toThrow('Lease renewal readback failed');
  await vi.advanceTimersByTimeAsync(15000);
  await rejected;
  expect(params.persistence.listRunsBySession('s')[0].status).toBe('interrupted');
  expect(params.kernel.events.getTaskEvents('s').at(-1)?.kind).toBe('task.interrupted');
  expect(params.persistence.releaseRunLease).toHaveBeenCalledOnce();
});

it('continues DAG review without replaying completed nodes or inheriting a stale budget reason', async () => {
  params.hooks = new RuntimeHookRegistry();
  let reviews = 0;
  params.hooks.register({ id: 'review', beforeRunComplete: () => ++reviews === 1
    ? { action: 'continue', reason: 'supply evidence' } : undefined });
  const outcome = await runDagTurn(params, async () => ({
    finalText: 'candidate', status: 'completed', completedSteps: ['A'], telemetry: {}, budgetExhaustionReason: 'max_steps',
  }));
  expect(reviews).toBe(2);
  expect(outcome.run.status).toBe('completed');
  expect(outcome.run.budgetExhaustionReason).toBeUndefined();
  expect(outcome.finalText).toBe('done');
});

it('spills large DAG verification feedback before repair and rechecks the result', async () => {
  const details = '验证失败'.repeat(2000);
  let attempts = 0;
  const requests: CompletionRequest[] = [];
  params.modelClient = new MockModelClient(req => { requests.push(req); return reply('repaired'); });
  params.modelClient.config.contextWindow = 4000;
  params.verifiers = [{ id: 'proof', name: 'proof', kind: 'custom',
    run: async () => ({ passed: ++attempts === 2, summary: 'check', details }) }];
  const result = await runDagTurn(params, async () => ({
    finalText: 'candidate', status: 'completed', completedSteps: [], telemetry: {},
  }));
  expect(result.run.status).toBe('completed');
  expect(result.verification?.attempt).toBe(2);
  const log = result.artifacts[0];
  expect(log.kind).toBe('verification_log');
  expect(requests[0].messages.at(-1)?.content).toContain(log.relPath);
  expect(await readFile(join(params.workspaceDir, log.relPath), 'utf8')).toContain(details);
});

it('publishes a single DAG terminal sequence on executor failure', async () => {
  const events: string[] = [];
  params.emit = e => events.push(e.type);
  await expect(runDagTurn(params, async () => { throw Error('node error'); })).rejects.toThrow('node error');
  expect(events.filter(t => t === 'run_finished')).toHaveLength(1);
  expect(params.kernel.events.getTaskEvents('s').slice(-2).map(e => e.kind)).toEqual(['dag.failed', 'task.failed']);
  expect(params.persistence.releaseRunLease).toHaveBeenCalledOnce();
});

it('recognizes provider context and transient errors', () => {
  for (const message of ['prompt is too long', 'exceeds the maximum number of tokens', 'HTTP 413'])
    expect(classifyToolFailure(message)).toBe('context_overflow');
  for (const message of ['HTTP 500', 'HTTP 529', 'HTTP 408', 'und_err_socket', 'epipe', 'overloaded'])
    expect(classifyToolFailure(message)).toBe('transient_network');
});

it('honors Stop during backoff without committing a partial stream', async () => {
  const stop = new AbortController();
  const stream = vi.fn(async () => {
    setImmediate(() => stop.abort());
    throw new Error('HTTP 429');
  });
  params.modelClient.streamComplete = stream;
  const result = await runAgentRuntime({ ...params, signal: stop.signal });
  expect(stream).toHaveBeenCalledOnce();
  expect(result.run.status).toBe('cancelled');
  expect(turns.map(t => t.role)).toEqual(['user']);
});

it('restores more than the host default history and applies an unlimited set of complete advisories', async () => {
  for (let i = 0; i < 350; i++) turns.push({ id: String(i), role: 'user', content: 'history ' + i,
    sessionId: 's', runId: 'old', stepIndex: i, createdAt: new Date().toISOString() });
  const hooks = new RuntimeHookRegistry();
  hooks.register({ id: 'review', afterToolBatch({ advise, recovery }) {
    recovery!.shortenFailedOutputs();
    for (let i = 0; i < 6; i++) advise('guidance'.repeat(100) + i);
  } });
  const requests: CompletionRequest[] = [];
  params.modelClient = new MockModelClient((req, i) => {
    requests.push(req);
    return i ? reply('done') : reply('', 'tool_calls', [call]);
  });
  params.toolExecutor = async () => { throw Error('failure'.repeat(800)); };
  const result = await runAgentRuntime({ ...params, hooks });
  expect(requests[0].messages[1].content).toBe('history 0');
  const input = requests[1].messages.find(m => m.role === 'tool')!.content;
  expect(turns.find(t => t.role === 'tool')!.content).toBe(input);
  expect(input).toContain(result.artifacts[0].relPath);
  expect(await readFile(join(params.workspaceDir, result.artifacts[0].relPath), 'utf8')).toContain('failure'.repeat(800));
  expect(requests[1].messages.at(-1)?.content).toContain('guidance'.repeat(100) + 5);
});

it('spills large verifier evidence losslessly before sending it back to the model', async () => {
  let feedback = '';
  params.modelClient = new MockModelClient((req, i) => {
    if (i) feedback = req.messages.at(-1)!.content;
    return reply('candidate');
  });
  params.modelClient.config.contextWindow = 4000;
  let check = 0;
  const details = 'start\n' + 'log\n'.repeat(5000) + 'end';
  const result = await runAgentRuntime({ ...params, verifiers: [{ id: 'proof', kind: 'custom', name: 'proof',
    run: async () => ({ passed: ++check === 2, summary: 'log', details }) }] });
  expect(result.run.status).toBe('completed');
  expect(feedback).toContain(result.artifacts[0].relPath);
  expect(await readFile(join(params.workspaceDir, result.artifacts[0].relPath), 'utf8')).toContain(details);
});

it('never publishes DAG completion when the final durable write fails', async () => {
  const save = params.persistence.saveRun;
  params.persistence.saveRun = run => {
    if (run.status === 'completed') throw Error('write failed');
    save(run);
  };
  await expect(runDagTurn(params, async () => ({
    status: 'completed', finalText: 'answer', completedSteps: [], telemetry: {},
  }))).rejects.toThrow('write failed');
  expect(params.kernel.events.getTaskEvents('s').slice(-2).map(e => e.kind)).toEqual(['dag.failed', 'task.failed']);
});

function unfinished(title = 'Edit report') {
  return { ...createInitialTaskState('prepare report'), plan: [{ id: 's2', title, status: 'pending' as const }] };
}

it('stops after two ignored suffixes without claiming completion or changing the prefix', async () => {
  const prompts: ChatMessage[][] = [];
  params.modelClient = new MockModelClient(req => {
    prompts.push(structuredClone(req.messages));
    return reply('Work remains');
  });
  const result = await runAgentRuntime({ ...params, initialTaskState: unfinished(),
    verifiers: [{ id: 'required', kind: 'custom', name: 'required',
      run: async () => ({ passed: false, summary: 'still missing' }) }] });
  expect(result.run.status).toBe('interrupted');
  expect(prompts).toHaveLength(3);
  expect(prompts[1]).toEqual([...prompts[0], expect.objectContaining({ role: 'assistant' }),
    expect.objectContaining({ role: 'user', content: expect.stringContaining('Edit report') })]);
  expect(turns.filter(t => t.role === 'guidance')).toHaveLength(2);
  expect(result.verification?.status).not.toBe('passed');
});

it.each([
  ['Which account should I use?', undefined],
  ['请先登录后再试。', undefined],
  ['Missing API key.', undefined],
  ['Permission denied.', undefined],
  ['Work remains.', '只读'],
])('respects a safe boundary for %s', async (content, forbidWriteConstraint) => {
  params.modelClient = new MockModelClient(() => reply(content));
  const result = await runAgentRuntime({ ...params, initialTaskState: { ...unfinished(), forbidWriteConstraint } });
  expect(result.run.status).toBe('interrupted');
  expect(turns.some(t => t.role === 'guidance')).toBe(false);
});

it('does not nudge on explicit stop or abort', async () => {
  params.modelClient = new MockModelClient(() => reply('Paused'));
  const initialTaskState = unfinished();
  expect((await runAgentRuntime({ ...params, initialTaskState, userPrompt: 'stop' })).run.status).toBe('interrupted');
  expect((await runAgentRuntime({ ...params, initialTaskState, signal: AbortSignal.abort() })).run.status).toBe('cancelled');
  expect(turns.some(t => t.role === 'guidance')).toBe(false);
});

it('resets after tool activity, ignores rejected updates and still requires verification after done', async () => {
  const done = { name: 'update_plan', arguments: { steps: [{ id: 's2', status: 'done' }] } };
  params.modelClient = new MockModelClient((_, i) => i === 2 || i === 5
    ? reply('', 'tool_calls', [{ ...done, id: String(i) }]) : reply('status'));
  let calls = 0;
  params.toolExecutor = async () => ({ output: { ok: ++calls === 2 } });
  let checks = 0;
  const result = await runAgentRuntime({ ...params, initialTaskState: unfinished(),
    verifiers: [{ id: 'proof', kind: 'custom', name: 'proof',
      run: async () => ({ passed: ++checks === 2, summary: 'verify' }) }] });
  expect(result.run.status).toBe('completed');
  expect(turns.filter(t => t.role === 'guidance')).toHaveLength(4);
  expect(checks).toBe(2);
  expect(result.verification?.status).toBe('passed');
});

it('checkpoints a live question, then replaces the checkpoint on budget exhaustion', async () => {
  const initialTaskState = unfinished('Review results');
  params.modelClient = new MockModelClient(() => reply('', 'tool_calls', [{ ...call, name: 'ask_user' }]));
  let waiting: RunRecord | undefined;
  params.toolExecutor = async (_, ctx) => {
    waiting = params.persistence.getRun(ctx.runId);
    return { output: 'answer' };
  };
  const result = await runAgentRuntime({ ...params, initialTaskState, budget: { maxSteps: 1 } });
  expect(waiting).toMatchObject({ status: 'waiting_user', taskState: { resumeSummary: { remainingSteps: initialTaskState.plan } } });
  expect(params.persistence.getRun(result.run.id)).toMatchObject({ status: 'budget_exhausted',
    taskState: { resumeSummary: { remainingSteps: initialTaskState.plan } } });
});

it('rechecks unverified edits after a budget stop and keeps spilled evidence across a second stop', async () => {
  const details = 'diagnostic\n'.repeat(5000);
  params.modelClient = new MockModelClient(() => reply('', 'tool_calls', [call]));
  params.modelClient.config.contextWindow = 4000;
  params.toolExecutor = async () => ({ output: details, mutatedPath: 'report.txt' });
  const first = await runAgentRuntime({ ...params, budget: { maxSteps: 1 } });
  const path = first.artifacts[0].relPath;
  expect(first.run.taskState).toMatchObject({ resumeSummary: {
    unverifiedModifiedFiles: ['report.txt'], verifiedModifiedFiles: [], artifactPaths: ['report.txt', path],
  } });
  params.modelClient = new MockModelClient(() => reply('Ready'));
  const second = await runAgentRuntime({ ...params, initialTaskState: first.run.taskState, priorMessages: [],
    budget: { maxSteps: 1 } });
  expect(second.verification?.status).toBe('failed');
  expect(second.run).toMatchObject({ status: 'budget_exhausted', taskState: { resumeSummary: {
    unverifiedModifiedFiles: ['report.txt'], artifactPaths: expect.arrayContaining([path]),
  } } });
});

it('surfaces a dropped resume checkpoint instead of silently acknowledging suspension', async () => {
  const save = params.persistence.saveRun;
  params.persistence.saveRun = run => {
    const copy = structuredClone(run);
    if (copy.taskState) Reflect.deleteProperty(copy.taskState, 'resumeSummary');
    save(copy);
  };
  await expect(runAgentRuntime({ ...params, initialTaskState: unfinished(), userPrompt: 'stop' }))
    .rejects.toThrow('Resume checkpoint persistence failed');
});
