import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { makeCoreContract, Microkernel } from '@harness/kernel';
import type { ChatMessage, KnowledgeUse, RunRecord, ToolCallRequest } from '@harness/protocol';
import { MockModelClient } from '@harness/provider';
import { createInitialTaskState, estimateChatMessagesTokens } from '../src/context-manager.js';
import { BudgetTracker, RunStateMachine } from '../src/state-machine.js';
import { StepMonitor } from '../src/step-monitor.js';
import { evaluateApproval, withUserQuestion } from '../src/pipeline/approval-gate.js';
import { reviewBatch } from '../src/pipeline/batch-review.js';
import { createCompactionBridge } from '../src/pipeline/compaction-bridge.js';
import {
  assemblePrompt, currentToolDiscovery, isCoreTool, messageKnowledge, prepareTools, schemaTokens,
  selectTools, startConversation, withKnowledge,
} from '../src/pipeline/prompt-assembler.js';
import { consumeStream } from '../src/pipeline/stream-consumer.js';
import { dispatchTools } from '../src/pipeline/tool-dispatcher.js';
import { ToolJournal, type RuntimeEvent, type StepContext } from '../src/pipeline/types.js';
import { createVerificationLoop } from '../src/pipeline/verification-loop.js';
import { RuntimeHookRegistry } from '../src/hooks.js';

  it('keeps the ordered fallback lean even when search is excluded', async () => {
    const core = ['read_file', 'write_file', 'edit_file', 'glob_files', 'grep_search', 'run_command',
      'manage_process', 'ask_user', 'tool_search'];
    const { kernel } = ctx.params;
    for (const name of [...core, 'web_fetch', 'recall_memory', 'other'].reverse()) {
      kernel.registerScopedCapability(kernel.rootScope, { ...contract(name), exposure: undefined },
        async () => ({ output: {}, summary: name }));
    }
    const lease = kernel.acquireLease();
    try {
      const names = () => prepareTools(ctx, lease).exposedTools.map(t => t.name);
      expect(names()).toEqual(core);
      ctx.params.excludeKernelTools = new Set(['tool_search']);
      const withoutSearch = core.filter(name => name !== 'tool_search');
      expect(names()).toEqual(withoutSearch);
      ctx.taskState.activatedTools = ['web_fetch'];
      expect(names()).toEqual([...withoutSearch, 'web_fetch']);
    } finally {
      await lease.release();
    }
  });

const usage = { promptTokens: 4, completionTokens: 3, cachedPromptTokens: 0, totalTokens: 7 };
const call: ToolCallRequest = { id: 'command', name: 'run_command', arguments: { command: 'test' } };
const contract = (name: string, description = name) => makeCoreContract({
  id: 'test.' + name, name, pluginId: 'test', effectClass: 'read_only', exposure: 'core',
  description, inputSchema: { type: 'object' },
});

let ctx: StepContext;
let events: RuntimeEvent[];
let journal: ToolJournal;
let machine: RunStateMachine;

beforeEach(async () => {
  const workspaceDir = await mkdtemp(join(tmpdir(), 'runtime-pipeline-'));
  const kernel = new Microkernel('test');
  const modelClient = new MockModelClient(() => { throw new Error('Unexpected model call'); });
  const budgetTracker = new BudgetTracker();
  const taskState = createInitialTaskState('test');
  const now = new Date().toISOString();
  const runRecord: RunRecord = {
    id: 'run', sessionId: 'session', status: 'running', userPrompt: 'test', workspaceDir,
    budget: budgetTracker.budget, usage: budgetTracker.usage, taskState, ownerRuntimeId: kernel.runtimeId,
    ownerPid: process.pid, createdAt: now, updatedAt: now,
  };
  events = [];
  machine = new RunStateMachine('running');
  journal = new ToolJournal();
  ctx = {
    params: { sessionId: 'session', workspaceDir, userPrompt: 'test', systemPrompt: 'L1\n固定前缀',
      kernel, modelClient, emit: ev => events.push(structuredClone(ev)) },
    runRecord, branchId: 'main', taskState, budgetTracker, monitor: new StepMonitor(),
    stepIndex: 1, currentStepId: 'step', getActiveStepId: () => 'step',
    transitionTo(status, reason) {
      machine.transition(status, reason);
      runRecord.status = machine.current;
    },
  };
});

afterEach(async () => {
  await ctx.params.kernel.shutdown();
  await rm(ctx.params.workspaceDir, { recursive: true, force: true });
});

async function dispatch(tc = call) {
  const lease = ctx.params.kernel.acquireLease();
  try {
    return await dispatchTools(ctx, journal, {
      lease, selection: prepareTools(ctx, lease), turnId: 'turn', knowledge: [],
      response: { usage, toolCalls: [tc] }, completedTools: new Set(),
    });
  } finally {
    await lease.release();
  }
}

describe('prompt-assembler', () => {
  it('ranks every core tool deterministically regardless of schema size', () => {
    const tools = ['tool_search', 'read_file', ...Array.from({ length: 15 }, (_, i) => 'x' + i)]
      .map(name => contract(name));
    const select = () => selectTools(new Map(tools.map(t => [t.name, t])), [], new Set());
    const first = select();
    expect(first).toHaveLength(tools.length);
    expect(first.slice(0, 2).map(t => t.name)).toEqual(['read_file', 'tool_search']);
    tools.reverse();
    expect(select()).toEqual(first);
    tools.push(contract('a', '长'.repeat(3000)));
    expect(select()).toContain(tools.at(-1));
    expect(schemaTokens(select())).toBeGreaterThan(2000);
  });

  it('exposes large core schemas without redundant activation', async () => {
    const { kernel } = ctx.params;
    const overflow = contract('overflow', '长'.repeat(3000));
    kernel.registerScopedCapability(kernel.rootScope, overflow, async () => ({ output: {} }));
    kernel.registerScopedCapability(kernel.rootScope, contract('tool_search'), async () => {
      const activated = currentToolDiscovery()?.tools.filter(t => !isCoreTool(t)).map(t => t.name);
      return { output: { activated } };
    });
    await dispatch({ id: 'search', name: 'tool_search', arguments: {} });
    expect(currentToolDiscovery()).toBeUndefined();
    expect(ctx.taskState.activatedTools ?? []).toEqual([]);
    const lease = kernel.acquireLease();
    try {
      expect(prepareTools(ctx, lease).exposedTools.map(t => t.name)).toEqual(['tool_search', 'overflow']);
    } finally {
      await lease.release();
    }
  });

  it('snapshots provenance outside the message and keeps L1 byte-identical across recalls', async () => {
    const refs: KnowledgeUse[] = [{ kind: 'note', id: 'n', version: '1', digest: 'first' }];
    const conversation = startConversation(ctx);
    const prefix = Buffer.from(JSON.stringify(conversation.messages[0]));
    for (const content of ['first recall', 'second recall']) {
      const recall = Object.freeze({ role: 'user' as const, content });
      conversation.messages.push(withKnowledge(recall, refs));
      expect(JSON.stringify(recall)).toBe(JSON.stringify({ role: 'user', content }));
      const prompt = await assemblePrompt(ctx, conversation, [], false);
      expect(Buffer.from(JSON.stringify(prompt.requestMessages[0]))).toEqual(prefix);
      refs[0].digest = 'changed';
    }
    expect(messageKnowledge(conversation.messages).map(k => k.digest)).toEqual(['first', 'changed']);
  });
});

describe('stream-consumer', () => {
  it('rewinds only the failed attempt before retry', async () => {
    ctx.params.modelClient.streamComplete = async (_, cb) => {
      cb.onTextDelta?.('partial');
      cb.onReasoningDelta?.('a');
      throw new Error('offline');
    };
    await expect(consumeStream(ctx.params.modelClient, { messages: [] }, ctx.params.emit)).rejects.toThrow('offline');
    expect(events.at(-1)).toEqual({ type: 'stream_rewind', text: 7, reasoning: 1 });
  });

  it('stops even when the provider ignores cancellation', async () => {
    const controller = new AbortController();
    ctx.params.modelClient.streamComplete = async (_, cb) => {
      cb.onTextDelta?.('before');
      controller.abort();
      cb.onTextDelta?.('late');
      return new Promise<never>(() => {});
    };
    expect(await consumeStream(ctx.params.modelClient, { messages: [], signal: controller.signal }, ctx.params.emit))
      .toEqual({ text: 'before', reasoning: '' });
  });
  it('returns partial text and reasoning on Stop without exposing a tool batch', async () => {
    const controller = new AbortController();
    ctx.params.modelClient.streamComplete = async (request, cb) => {
      cb.onReasoningDelta?.('think');
      cb.onTextDelta?.('par');
      cb.onTextDelta?.('tial');
      controller.abort();
      throw request.signal!.reason;
    };
    const result = await consumeStream(ctx.params.modelClient, { messages: [], signal: controller.signal }, ctx.params.emit);
    expect(result).toEqual({ text: 'partial', reasoning: 'think' });
    expect(events).toEqual([
      { type: 'reasoning_delta', delta: 'think' }, { type: 'text_delta', delta: 'par' },
      { type: 'text_delta', delta: 'tial' },
    ]);
  });

  it('retains the provider-assembled tool calls alongside streamed deltas exactly once', async () => {
    ctx.params.modelClient.streamComplete = async (_, cb) => {
      cb.onTextDelta?.('one');
      cb.onTextDelta?.(' two');
      return { content: 'one two', finishReason: 'tool_calls', usage, model: 'mock', latencyMs: 1, toolCalls: [call] };
    };
    const result = await consumeStream(ctx.params.modelClient, { messages: [] }, ctx.params.emit);
    expect(result.text).toBe('one two');
    expect(result.response?.toolCalls).toEqual([call]);
    expect(events).toHaveLength(2);
  });
});

describe('tool-dispatcher', () => {
  it('streams all UTF-8 chunks live and keeps the complete unabridged artifact', async () => {
    const log = '日志🚀'.repeat(9000);
    const { kernel, workspaceDir } = ctx.params;
    let live = false;
    kernel.registerScopedCapability(kernel.rootScope, contract('run_command'), async (_, io) => {
      io.onOutput?.('stderr', '!');
      io.onOutput?.('stdout', log);
      live = events.at(-1)?.type === 'tool_output_delta';
      return { output: { exitCode: 0, stdout: log, stderr: '!' }, artifactOutput: log };
    });
    const batch = await dispatch();
    expect(live).toBe(true);
    const deltas = events.filter(e => e.type === 'tool_output_delta');
    expect(deltas[0]).toMatchObject({ toolCallId: 'command', stream: 'stderr', chunk: '!' });
    expect(deltas.map(d => d.chunk).join('')).toBe('!' + log);
    const artifact = journal.artifacts[0];
    expect(await readFile(join(workspaceDir, artifact.relPath), 'utf8')).toBe(log);
    expect(batch.toolResults[0].content).toContain(artifact.relPath);
    expect(journal.invocations[0].evidence?.producedArtifactId).toBe(artifact.id);
  });

  it.each([
    { timedOut: true, exitCode: null, failureClass: 'timeout' },
    { timedOut: false, exitCode: 2, failureClass: 'execution_error' },
  ])('uses command metadata for $failureClass even if stderr is misleading', async ({ timedOut, exitCode, failureClass }) => {
    ctx.params.extraTools = [contract(call.name)];
    ctx.params.toolExecutor = async () => ({
      output: { timedOut, exitCode, stderr: 'timeout flag not found' }, summary: 'stopped',
    });
    const batch = await dispatch();
    expect(batch.allToolsFailed).toBe(true);
    expect(journal.invocations[0]).toMatchObject({ status: 'error', failureClass });
    expect(batch.toolResults[0].content).toContain(failureClass);
    expect(journal.commandFailures.size).toBe(1);
  });

  it.each([['dir', 0], ['dir && npm test', 1], ['npm test', 1]] as const)(
    'keeps optional discovery separate from delivery checks for %s', async (command, failures) => {
      ctx.params.extraTools = [contract(call.name)];
      ctx.params.toolExecutor = async () => ({ output: { exitCode: 2 }, summary: 'failed' });
      await dispatch({ ...call, arguments: { command, purpose: 'explore' } });
      expect(journal.invocations[0].status).toBe('error');
      expect(journal.commandFailures.size).toBe(failures);
    });

  it('stops the run on cancellation without classifying the abort as a timeout', async () => {
    const stop = new AbortController();
    ctx.params.signal = stop.signal;
    ctx.params.extraTools = [contract(call.name)];
    ctx.params.toolExecutor = async () => { stop.abort(); throw stop.signal.reason; };
    await reviewBatch(ctx, journal, [], 'turn', new RuntimeHookRegistry(), await dispatch());
    expect(journal.invocations[0].failureClass).not.toBe('timeout');
    expect(machine.current).toBe('cancelled');
  });
});

describe('approval-gate', () => {
  it('suspends until approval, then resumes and independently waits for user input', async () => {
    let allow!: () => void;
    const pending = new Promise<{ allowed: boolean }>(resolve => { allow = () => resolve({ allowed: true }); });
    ctx.params.approvalGate = () => pending;
    const gate = evaluateApproval(ctx, call, 'step');
    await Promise.resolve();
    expect(machine.current).toBe('waiting_approval');
    allow();
    expect(await gate).toEqual({ allowed: true, args: call.arguments });
    expect(machine.current).toBe('running');
    await withUserQuestion(ctx, async () => { expect(machine.current).toBe('waiting_user'); });
    expect(machine.current).toBe('running');
  });

  it('rejects denied calls before dispatch and unwinds failed approval requests', async () => {
    const execute = vi.fn(async () => ({ output: {} }));
    ctx.params.toolExecutor = execute;
    ctx.params.approvalGate = async () => ({ allowed: false, reason: 'denied' });
    expect(await evaluateApproval(ctx, call, 'step')).toMatchObject({ allowed: false, failureClass: 'permission_denied' });
    expect((await dispatch()).allToolsFailed).toBe(true);
    expect(execute).not.toHaveBeenCalled();
    expect(journal.invocations[0].status).toBe('denied');
    ctx.params.approvalGate = async () => { throw new Error('broker unavailable'); };
    await expect(evaluateApproval(ctx, call, 'step')).rejects.toThrow('broker unavailable');
    expect(machine.current).toBe('running');
  });
});

describe('compaction-bridge', () => {
  it('rechecks host output after concurrent steering and emits the repaired audit before the next turn', async () => {
    const { kernel, sessionId } = ctx.params;
    const conversation = startConversation(ctx);
    const prefix = conversation.messages[0];
    const outstanding: ChatMessage = { role: 'assistant', content: '', toolCalls: [call] };
    conversation.messages.push(outstanding);
    ctx.taskState.activeBackgroundTaskIds = ['job-live'];
    kernel.provideService(kernel.rootScope, 'context.compactor', {
      estimate: estimateChatMessagesTokens,
      async compact() {
        ctx.taskState.constraints.push('switch to staging');
        ctx.taskState.forbidWriteConstraint = 'stop editing files';
        return { compacted: true, method: 'model', summary: 'job-live',
          messages: [prefix, { role: 'user', content: 'job-live' }, outstanding] };
      },
    });
    const result = await createCompactionBridge(ctx, conversation, () => 1)({});
    expect(conversation.messages[0]).toBe(prefix);
    expect(conversation.messages.at(-1)).toBe(outstanding);
    const recovered = conversation.messages.at(-2)!.content;
    expect(recovered).toContain('switch to staging');
    expect(recovered).toContain('stop editing files');
    expect(recovered).not.toContain('job-live');
    expect(result.afterTokens).toBe(estimateChatMessagesTokens(conversation.messages));
    const event = kernel.events.getById(kernel.events.getLastEventId(sessionId)!);
    expect(event?.payload).toMatchObject({ audit: { stage: 2, passed: true,
      recoveredItems: ['switch to staging', 'stop editing files'] } });
  });

  it('counts recovery text and preserves the prefix and live call during automatic and forced compaction', async () => {
    ctx.params.modelClient.config.contextWindow = 4096;
    ctx.budgetTracker.budget.maxTotalTokens = 8000;
    ctx.params.priorMessages = [
      { role: 'user', content: 'early'.repeat(5000) }, { role: 'assistant', content: 'recent' },
    ];
    Object.assign(ctx.taskState, { nextAction: 'verify', activeFiles: ['file.ts'], activatedTools: ['inspect'] });
    const conversation = startConversation(ctx);
    const prefix = conversation.messages[0];
    const compact = createCompactionBridge(ctx, conversation, () => 1);
    const first = await compact();
    expect(first.compacted).toBe(true);
    expect(first.afterTokens).toBeLessThan(first.beforeTokens);
    expect(first.afterTokens).toBe(estimateChatMessagesTokens(conversation.messages));
    expect(first.summary).toContain('[工作现场回填]');
    expect(first.summary).toContain('活跃文件：file.ts');
    expect(events.at(-1)).toMatchObject({ type: 'context_compacted', afterTokens: first.afterTokens });
    const outstanding: ChatMessage = { role: 'assistant', content: '', toolCalls: [call] };
    conversation.messages.push(outstanding);
    const second = await compact({ keepRecentCount: 0 });
    expect(second.compacted).toBe(true);
    expect(conversation.messages[0]).toBe(prefix);
    expect(conversation.messages.at(-1)).toBe(outstanding);
    expect(second.summary?.match(/\[工作现场回填\]/g)).toHaveLength(1);
    expect(second.summary).toContain('下一步：verify');
    expect(second.summary).toContain('已激活工具：inspect');
  });
});

describe('verification-loop', () => {
  it.each([true, false])('re-enters with evidence and bounds acceptance retries (repaired=%s)', async repaired => {
    const messages: ChatMessage[] = [];
    let valid = false;
    ctx.params.maxVerificationAttempts = 2;
    ctx.params.verifiers = [{
      id: 'acceptance', kind: 'custom', name: 'acceptance contract',
      run: async () => ({ passed: valid, summary: valid ? 'verified' : 'missing artifact' }),
    }];
    const loop = createVerificationLoop(ctx, journal);
    await loop.verify(1, 'step', messages, { content: 'candidate' });
    expect(machine.current).toBe('running');
    expect(loop.retry).toBe(true);
    expect(messages.at(-1)?.content).toContain('acceptance contract: missing artifact');
    expect(ctx.budgetTracker.usage.steps).toBe(1);
    valid = repaired;
    await loop.verify(2, 'step', messages, { content: 'revised' });
    expect(machine.current).toBe(repaired ? 'completed' : 'failed');
    expect(loop.lastReport).toMatchObject({ attempt: 2, status: repaired ? 'passed' : 'failed' });
    expect(events.filter(e => e.type === 'verification_completed')).toHaveLength(2);
  });
});
