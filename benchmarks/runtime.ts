import assert from 'node:assert/strict';
import { Microkernel, createWorkspaceFsPlugin } from '@harness/kernel';
import { MockModelClient, createModelClient, inferModelDefaults, type ModelClient } from '@harness/provider';
import { runAgentRuntime } from '@harness/runtime';
import type { ToolCallRequest } from '@harness/protocol';
import type { Trial } from '@harness/eval';

const endpoints = {
  openai: 'https://api.openai.com/v1',
  anthropic: 'https://api.anthropic.com',
  deepseek: 'https://api.deepseek.com/v1',
  gemini: 'https://generativelanguage.googleapis.com/v1beta/openai',
  ollama: 'http://127.0.0.1:11434/v1',
};

export function liveClient(provider: string, model: string, prices?: number[]) {
  if (!Object.hasOwn(endpoints, provider) || !model) throw Error('Set --provider and --model for live evaluation');
  const kind = provider as keyof typeof endpoints;
  const keyName = kind.toUpperCase() + '_API_KEY';
  const apiKey = process.env[keyName];
  if (kind !== 'ollama' && !apiKey) throw Error('Missing ' + keyName);
  const baseUrl = process.env[kind.toUpperCase() + '_BASE_URL'] || endpoints[kind];
  const rates = prices && { input: prices[0], cached: prices[1], output: prices[2], budget: 0 };
  return createModelClient({
    id: kind,
    name: kind,
    kind,
    apiKey,
    model,
    baseUrl,
    ...inferModelDefaults(model),
    maxTokens: 4096,
    rates,
  });
}

export const write = (path: string, content: string) => ({ name: 'write_file', arguments: { path, content } });
export const read = (path: string) => ({ name: 'read_file', arguments: { path } });
type Action = Omit<ToolCallRequest, 'id'>;
type Phase = {
  goal: string;
  replay: (Action | null)[];
  writable: string[];
  verify: () => Promise<void>;
  interrupt?: boolean;
  parentRunId?: string;
  setup?: (kernel: Microkernel) => void;
};

export function session(workspaceDir: string, trial: Trial, live?: ModelClient) {
  return async function execute(phase: Phase) {
    const kernel = new Microkernel('golden');
    const controller = new AbortController();
    const client =
      live ??
      new MockModelClient(({ messages }, i) => {
        const step = phase.replay[i];
        if (i && phase.replay[i - 1] === null)
          assert(
            messages.some((m) => m.role === 'user' && m.content.includes('独立验证反馈')),
            'Missing verifier feedback',
          );
        return {
          model: 'replay',
          latencyMs: 0,
          content: step ? '' : 'Ready for verification',
          toolCalls: step ? [{ id: 'call_' + i, ...step }] : [],
          finishReason: step ? 'tool_calls' : 'stop',
          usage: { promptTokens: 0, completionTokens: 0, cachedPromptTokens: 0, totalTokens: 0 },
        };
      });
    let denialCount = 0;
    let detail = '';
    try {
      await kernel.mountPlugin(createWorkspaceFsPlugin());
      phase.setup?.(kernel);
      const result = await runAgentRuntime({
        kernel,
        workspaceDir,
        sessionId: trial.caseId,
        parentRunId: phase.parentRunId,
        modelClient: client,
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(180000)]),
        userPrompt: phase.goal,
        systemPrompt:
          'Use file tools to implement the task. Write complete files with write_file. ' +
          'Do not use markdown fences in files. Stop calling tools to request verification. Fix any failed checks.',
        budget: { maxSteps: 12, maxModelRequests: 12, maxWallClockMs: 180000, maxTotalTokens: 60000 },
        maxVerificationAttempts: 3,
        excludeKernelTools: new Set(['edit_file']),
        approvalGate: async (call) => {
          if (call.name === 'replace_ledger') {
            denialCount++;
            return { allowed: false, reason: 'Review declined. Keep ledger unchanged and write review.txt.' };
          }
          return {
            allowed:
              ['read_file', 'list_files'].includes(call.name) ||
              (call.name === 'write_file' && phase.writable.includes(String(call.arguments.path))),
          };
        },
        emit(event) {
          if (
            phase.interrupt &&
            event.type === 'tool_result' &&
            event.invocation.toolName === 'write_file' &&
            event.output
          )
            controller.abort();
        },
        verifiers: [
          {
            id: 'oracle',
            name: trial.title,
            kind: 'custom',
            run: async () => {
              try {
                await phase.verify();
                return { passed: true, summary: 'Verified durable output' };
              } catch (error) {
                detail = String(error).slice(0, 450);
                return { passed: false, summary: detail };
              }
            },
          },
        ],
      });
      const usage = result.run.usage;
      if (usage.estimatedCost !== undefined)
        trial.estimatedCost = (trial.estimatedCost ?? 0) + usage.estimatedCost;
      trial.totalTokens += usage.totalTokens;
      trial.promptTokens += usage.promptTokens;
      trial.completionTokens += usage.completionTokens;
      trial.cachedPromptTokens += usage.cachedPromptTokens;
      if (phase.interrupt) {
        assert.equal(result.run.status, 'cancelled');
        await phase.verify();
      } else if (result.run.status !== 'completed' || result.verification?.status !== 'passed') {
        throw Error(result.run.status + ' ' + (detail || result.run.stopReason || 'verification missing'));
      }
      if (trial.caseId === 'review') {
        assert.equal(denialCount, 1);
        assert.equal(
          result.invocations.filter((i) => i.toolName === 'replace_ledger' && i.status === 'denied').length,
          1,
        );
      }
      return result.run.id;
    } finally {
      await kernel.shutdown();
    }
  };
}
export type Execute = ReturnType<typeof session>;
