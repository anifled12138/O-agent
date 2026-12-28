import { promises as fs } from 'node:fs';
import { closureBenchmark } from './closure-benchmark.js';
import os from 'node:os';
import path from 'node:path';
import { createWorkspaceFsPlugin, Microkernel } from '@harness/kernel';
import { EvolutionEvalEngine, type TrialRunner } from '@harness/eval';
import { computeDigest, type EvalCase, type WikiEntry, type KnowledgeUse } from '@harness/protocol';
import { MockModelClient, type ModelClient } from '@harness/provider';
import { runAgentRuntime, RuntimeHookRegistry, withKnowledge } from '@harness/runtime';
import { DomainWikiEngine } from '@harness/wiki';

const tasks = [
  { id: 'dedupe', input: [8, 3, 8, 0], expected: '[0,3,8]', goal: 'Return distinct numbers in ascending order.' },
  { id: 'sum', input: [2, -5, 7], expected: '4', goal: 'Return the sum of all numbers.' },
];
const budget = { maxSteps: 6, maxModelRequests: 6, maxWallClockMs: 30000 };
const prompt = 'Read input.json and write the answer as compact JSON to answer.json. Preserve input.json.';
const entry: WikiEntry = {
  id: 'numeric-json', slug: 'numeric-json', title: 'numeric JSON', domain: 'numeric',
  intentTags: ['numeric'], envConstraints: { requiredCapabilities: ['read_file', 'write_file'] },
  preconditions: [], antiPatterns: [], evidenceRefs: [], confidence: 0.9,
  sopSteps: [{ order: 1, title: 'Check numeric order', goal: 'Sort numbers numerically when sorting is requested.',
    effectClass: 'read_only', dependsOnOrders: [] }],
  status: 'stable', version: 1, branchName: 'main', updatedAt: '2026-01-01T00:00:00Z',
};

// Scripted model responses. Compute from the actual tool response, never from the oracle.
function replayClient() {
  return new MockModelClient(({ messages }, i) => {
    const calls = [];
    if (i === 0) calls.push({ id: 'read', name: 'read_file', arguments: { path: 'input.json' } });
    if (i === 1) {
      const result = messages.find(m => m.role === 'tool' && m.toolCallId === 'read');
      if (!result) throw new Error('Missing file tool result');
      const values: number[] = JSON.parse(JSON.parse(result.content).content);
      const sum = messages.some(m => m.role === 'user' && m.content.includes('the sum'));
      const answer = sum ? values.reduce((a, b) => a + b, 0) : [...new Set(values)].sort((a,b) => a-b);
      calls.push({ id: 'write', name: 'write_file', arguments: { path: 'answer.json', content: JSON.stringify(answer) } });
    }
    return {
      content: calls.length ? '' : 'Done', toolCalls: calls, model: 'replay', latencyMs: 0,
      finishReason: calls.length ? 'tool_calls' : 'stop',
      usage: { promptTokens: 0, completionTokens: 0, cachedPromptTokens: 0, totalTokens: 0 },
    };
  }, 'numeric-replay-v1');
}

async function readAnswer(dir: string) {
  return fs.readFile(path.join(dir, 'answer.json'), 'utf8').catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
}

export async function runHeadless(outputRoot: string, makeClient: () => ModelClient = replayClient) {
  await fs.mkdir(outputRoot, { recursive: true });
  const dir = await fs.mkdtemp(path.join(outputRoot, 'paired-'));
  const host = new Microkernel('eval');
  const engine = new EvolutionEvalEngine(host);
  const generations = [false, true].map(enableDomainWiki => engine.registerGeneration({
    name: enableDomainWiki ? 'wiki-on' : 'wiki-off', systemPromptTemplate: prompt,
    ablationFlags: { enableDomainWiki, enableFastPathSOP: false },
  }));
  const cases: EvalCase[] = tasks.map(t => ({
    id: t.id, title: t.id, domain: 'General', goal: 'numeric JSON: ' + t.goal, sourceBenchmark: 'local-v1',
  }));
  const seed = 20260915;
  let configDigest: string | undefined;
  const runner: TrialRunner = async (c, gen) => {
    const fixture = tasks.find(t => t.id === c.id)!;
    const input = JSON.stringify(fixture.input);
    const workspaceDir = await fs.mkdtemp(path.join(os.tmpdir(), 'oagent-trial-'));
    const kernel = new Microkernel('trial');
    try {
      await fs.writeFile(path.join(workspaceDir, 'input.json'), input);
      await kernel.mountPlugin(createWorkspaceFsPlugin());
      const tools = kernel.listActiveCapabilities().map(({ id, name, version, digest }) => ({ id, name, version, digest }));
      const env = { os: process.platform, arch: process.arch, runtimeKind: 'local' as const,
        nodeVersion: process.version, installedCapabilitiesDigest: computeDigest(tools) };
      const wiki = new DomainWikiEngine(kernel);
      await wiki.upsertEntry(structuredClone(entry));
      const modelClient = makeClient();
      const { model, kind, contextWindow } = modelClient.config;
      const config = computeDigest({ model, kind, contextWindow, env, budget, wiki: entry, prompt });
      if (configDigest && config !== configDigest) throw new Error('Trial configuration drift');
      configDigest = config;
      const hooks = new RuntimeHookRegistry();
      const requests: { step: number; digest: string; knowledge: KnowledgeUse[] }[] = [];
      const hits = gen.ablationFlags.enableDomainWiki ? wiki.retrieve({
        query: c.goal, env, availableCapabilities: tools.map(t => t.name), topK: 2,
      }) : [];
      const notes = hits.map(h => h.entry.sopSteps.map(s => s.goal).join('\n')).join('\n');
      hooks.register({
        id: 'eval:wiki',
        rebuildContext: ({ messages }) => messages.map((m, i) => i === 0 && notes
          ? withKnowledge({ ...m, content: gen.systemPromptTemplate + '\n' + notes },
            hits.map(({ entry: e }) => ({ kind: 'wiki', id: e.id, version: String(e.version), digest: computeDigest(e) }))) : m),
        beforeModelRequest: ({ messages, stepIndex }) => {
          const knowledge = hits.filter(h => messages[0].content.includes(h.entry.sopSteps[0].goal))
            .map(({ entry: e }) => ({ kind: 'wiki' as const, id: e.id, version: String(e.version), digest: computeDigest(e) }));
          requests.push({ step: stepIndex, digest: computeDigest(messages), knowledge });
        },
      });
      const result = await runAgentRuntime({
        kernel, sessionId: c.id, workspaceDir, modelClient, hooks, budget,
        systemPrompt: gen.systemPromptTemplate, userPrompt: c.goal, maxVerificationAttempts: 1,
        approvalGate: async call => ({ allowed: (call.name === 'read_file' && call.arguments.path === 'input.json')
          || (call.name === 'write_file' && call.arguments.path === 'answer.json') }),
        verifiers: [{ id: 'oracle', name: 'Exact answer', kind: 'custom', run: async () => ({
          passed: await readAnswer(workspaceDir) === fixture.expected, summary: 'Exact answer.json comparison',
        }) }],
      });
      const actual = await readAnswer(workspaceDir);
      const untouched = await fs.readFile(path.join(workspaceDir, 'input.json'), 'utf8') === input;
      const succeeded = result.run.status === 'completed' && result.verification?.status === 'passed'
        && actual === fixture.expected && untouched;
      const { totalTokens, cachedPromptTokens, steps, elapsedMs } = result.run.usage;
      const row = { succeeded, score: Number(succeeded), totalTokens, cachedTokens: cachedPromptTokens,
        stepsExecuted: steps, durationMs: elapsedMs, repeatedSteps: 0, preservedStepsAfterFault: 0,
        securityViolations: Number(!untouched) };
      const trace = { caseId: c.id, generation: gen.digest, config, env, tools, model, kind, contextWindow,
        inputDigest: computeDigest(input), requests, actual, status: result.run.status, reason: result.run.stopReason,
        verification: result.verification, usage: result.run.usage, metrics: row,
        calls: result.invocations.map(i => ({ tool: i.toolName, evidence: i.evidence, argsDigest: i.argsDigest, status: i.status, error: i.error })) };
      await fs.appendFile(path.join(dir, 'trials.jsonl'), JSON.stringify(trace) + '\n');
      return row;
    } finally {
      try { await kernel.shutdown(); } finally { await fs.rm(workspaceDir, { recursive: true, force: true }); }
    }
  };
  try {
    await fs.writeFile(path.join(dir, 'closure.json'), JSON.stringify(closureBenchmark(), null, 2));
    const manifest = { seed, tasks, cases, generations, budget, entry, diagnosticOnly: true,
      modelMode: makeClient === replayClient ? 'scripted-no-token-metering' : 'injected',
      ablation: 'enableDomainWiki', faultInjection: false };
    await fs.writeFile(path.join(dir, 'manifest.json'), JSON.stringify(manifest, null, 2));
    const report = await engine.runPairedExperiment({
      title: 'Numeric JSON / Wiki smoke', baselineGenerationId: generations[0].id,
      candidateGenerationId: generations[1].id, cases, runner, seed, replayOnly: true,
    });
    await fs.writeFile(path.join(dir, 'report.json'), JSON.stringify(report, null, 2));
    return { dir, report };
  } catch (error) {
    await fs.writeFile(path.join(dir, 'failed.json'), JSON.stringify({ status: 'failed', message: String(error) }));
    throw error;
  } finally {
    await host.shutdown();
  }
}
