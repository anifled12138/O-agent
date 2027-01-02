import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { scoreV3Regression } from '@harness/eval';
import { Microkernel, createTerminalPlugin, createWorkspaceFsPlugin } from '@harness/kernel';
import { DEFAULT_PERMISSION_PROFILE, type ToolCallRequest } from '@harness/protocol';
import type { CompletionRequest, ModelClient } from '@harness/provider';
import { estimateTextTokens, isCoreTool, runAgentRuntime, runVerificationGate } from '@harness/runtime';
import { runRealAgentTurn } from '../agent-runner.js';
import type { HarnessServerApp } from '../app.js';
import { BrowserSessions } from '../plugins/browser.js';
import { runOMemoryBench } from './omemory-bench-runner.js';

// Local dispatcher at the runtime's model boundary. Only the fixed operations below
// are admissible. Return the actual tool payload to the caller, without inference.
function dispatch(calls: ToolCallRequest[], observe?: (request: CompletionRequest) => void): ModelClient {
  const model = 'local-v3';
  return {
    config: { id: model, name: model, model, kind: 'mock', baseUrl: '', contextWindow: 128000 },
    async complete(request) {
      observe?.(request);
      const last = request.messages.at(-1)!;
      const finished = last.role === 'tool';
      if (!finished) {
        assert.equal(last.role, 'user');
        for (const call of calls) assert(request.tools?.some(t => t.name === call.name), call.name + ' unavailable');
      }
      return {
        model, latencyMs: 0, content: finished ? last.content : '', toolCalls: finished ? [] : calls,
        finishReason: finished ? 'stop' : 'tool_calls',
        usage: { promptTokens: 0, cachedPromptTokens: 0, completionTokens: 0, totalTokens: 0 },
      };
    },
  };
}

async function coding(workspaceDir: string) {
  const kernel = new Microkernel(randomUUID());
  try {
    await kernel.mountPlugin(createWorkspaceFsPlugin());
    await kernel.mountPlugin(createTerminalPlugin(() => ({ sandboxMode: 'host', networkIsolated: false, failClosed: false })));
    const path = 'check.cjs';
    const file = join(workspaceDir, path);
    const broken = '// check\r\nconst value = 1;\r\n// check\r\n';
    const check = 'if (value !== 2) { console.error("wrong value"); process.exit(1); }\r\nconsole.log("verified");\r\n';
    await writeFile(file, broken + check);
    const command = { command: 'node check.cjs' };
    const chunks = new Map<string, string>();
    const finished = new Set<string>();
    const result = await runAgentRuntime({
      kernel, sessionId: 'coding', workspaceDir, systemPrompt: 'Local diagnostic', userPrompt: 'Repair check.cjs',
      modelClient: dispatch([
        { id: 'before', name: 'run_command', arguments: command },
        { id: 'ambiguous', name: 'edit_file', arguments: { path, target: '// check', replacement: '// changed' } },
        { id: 'fix', name: 'edit_file', arguments: { path, target: 'const value = 1;\n// check',
          replacement: 'const value = 2;\n// check' } },
        { id: 'after', name: 'run_command', arguments: command },
      ]),
      emit(event) {
        if (event.type === 'tool_result') finished.add(event.invocation.toolCallId);
        if (event.type === 'tool_output_delta' && event.toolName === 'run_command' && !finished.has(event.toolCallId)) {
          const key = event.toolCallId + '/' + event.stream;
          chunks.set(key, (chunks.get(key) ?? '') + event.chunk);
        }
      },
    });
    const [before, ambiguous, fix, after] = result.invocations;
    assert.match(before.error ?? '', /exitCode=1/);
    assert.match(ambiguous.error ?? '', /Ambiguous edit.*lines 1, 3\b/);
    assert.equal(fix.status, 'done', fix.error);
    assert.equal(await readFile(file, 'utf8'), broken.replace('= 1', '= 2') + check);
    assert.equal(after.status, 'done', after.error);
    assert.equal(JSON.parse(result.finalText).exitCode, 0);
    assert.match(chunks.get('before/stderr') ?? '', /wrong value/);
    assert.match(chunks.get('after/stdout') ?? '', /verified/);
    assert.equal(result.verification?.status, 'passed');
    assert.equal(result.run.status, 'completed');
    return 'exitCodes=1,0, streamedCommands=2';
  } finally {
    await kernel.shutdown();
  }
}

async function browserGate(workspaceDir: string) {
  const sessionId = 'browser';
  const browser = new BrowserSessions(false);
  let html = '<h1>Ready</h1><script>console.error("broken subtotal")</script>';
  const site = createServer((req, res) => {
    if (req.url !== '/') return res.writeHead(204).end();
    res.writeHead(200, { 'Content-Type': 'text/html', 'Cache-Control': 'no-store' }).end(html);
  });
  try {
    site.listen(0, '127.0.0.1');
    await once(site, 'listening');
    const address = site.address();
    assert(address && typeof address !== 'string');
    const url = 'http://127.0.0.1:' + address.port + '/';
    const verify = (attempt: number) => runVerificationGate({
      runId: sessionId, sessionId, attempt, workspaceDir, hasMutations: false, mutatedPaths: [],
      specs: [{ id: 'console', name: 'Clean console', kind: 'custom',
        run: () => browser.verify(sessionId, url, ['Ready'], undefined, { noConsoleErrors: true }) }],
    });
    try {
      await browser.run(sessionId, { action: 'open', url });
    } catch (error) {
      if (error instanceof Error && /executable (doesn't exist|not found)/i.test(String(error.cause)))
        throw new Error('Chromium unavailable. Install Chromium or set HARNESS_BROWSER_PATH.', { cause: error });
      throw error;
    }
    await browser.run(sessionId, { action: 'grant' });
    const first = await verify(1);
    assert.equal(first.status, 'failed');
    assert.match(first.checks[0].details ?? '', /broken subtotal/);
    html = '<h1>Ready</h1><p>Repaired</p>';
    const page = await browser.run(sessionId, { action: 'reload' }, true);
    assert('text' in page && page.text.includes('Repaired'));
    assert.deepEqual(page.consoleErrors, []);
    const second = await verify(2);
    assert.equal(second.status, 'passed', second.summary);
    return 'Chromium, failed=1, repaired=1';
  } finally {
    try {
      await browser.dispose();
    } finally {
      if (site.listening) await new Promise<void>((resolve, reject) =>
        site.close(error => error ? reject(error) : resolve()));
    }
  }
}

async function withHarness(check: (server: HarnessServerApp) => Promise<string>) {
  // Load the composition root only when running a gate, outside route registration.
  const { HarnessServerApp } = await import('../app.js');
  const server = new HarnessServerApp({ dataDir: ':memory:', runtimeId: randomUUID(),
    runtimeName: 'V3 regression', runtimeKind: 'local', masterSecret: randomUUID() });
  try {
    await server.init({ readOnly: true });
    return await check(server);
  } finally {
    try {
      await server.shutdown();
    } finally {
      await rm(server.pluginBundleManager.pluginsRootDir, { recursive: true, force: true, maxRetries: 3 });
    }
  }
}

async function schemaBudget(server: HarnessServerApp, workspaceDir: string) {
  let first: CompletionRequest | undefined;
  const result = await runAgentRuntime({
    kernel: server.kernel, sessionId: 'schema', workspaceDir, systemPrompt: 'Local diagnostic', userPrompt: 'List files',
    modelClient: dispatch([{ id: 'glob', name: 'glob_files', arguments: { pattern: '*' } }],
      request => { first ??= request; }),
  });
  const coreTools = first?.tools ?? [];
  assert(coreTools.some(t => t.name === 'tool_search'), 'Missing tool_search');
  const coreToolCount = coreTools.length;
  const schemaTokens = estimateTextTokens(JSON.stringify(coreTools.map(t => ({
    name: t.name, description: t.description, parameters: t.inputSchema,
  }))));
  const metrics = 'coreToolCount=' + coreToolCount + ', schemaTokens=' + schemaTokens;
  assert(coreTools.every(isCoreTool) && coreToolCount <= 12 && schemaTokens <= 2000, metrics);
  assert.equal(result.invocations[0].status, 'done', result.invocations[0].error);
  assert.equal(result.run.status, 'completed');
  return metrics;
}

async function cachePrefix(server: HarnessServerApp, workspaceDir: string) {
  const { store, kernel, bootstrap, approvalBroker, interactionBroker, runtimeHooks } = server;
  const now = new Date().toISOString();
  const id = 'prefix';
  store.createSession({ id, title: id, workspaceDir, executionNodeId: 'local', providerId: null, model: null,
    status: 'idle', planSteps: [], permissionProfile: DEFAULT_PERMISSION_PROFILE, createdAt: now, updatedAt: now });
  const pin = store.memory.create({ scope: 'user', pinned: true, kind: 'preference',
    title: '输出格式', content: '使用中文编写摘要' });
  const prefixes: Buffer[] = [];
  const contents: string[] = [];
  for (const marker of ['Orchid', 'Cedar', 'Maple']) {
    const card = store.memory.create({ scope: 'user', title: marker, content: marker + ' deployment instructions' });
    contents.push(card.content);
    const session = store.getSession(id);
    assert(session);
    // The production linear strategy rebuilds the prompt and runs runAgentRuntime
    // with the run-bound recall_memory handler and the persisted session history.
    const model = 'local-v3';
    const recallCall: ToolCallRequest = {
      id: marker, name: 'recall_memory', arguments: { mode: 'read', query: '', ids: [card.id] },
    };
    const searchCall: ToolCallRequest = {
      id: marker + '_search', name: 'tool_search', arguments: { query: 'recall_memory', activate: ['recall_memory'] },
    };
    const result = await runRealAgentTurn({
      session, kernel, store, bootstrap, approvalBroker, interactionBroker, hooks: runtimeHooks,
      runtimeStrategyId: 'react-linear', userContent: 'Read ' + marker, signal: AbortSignal.timeout(15000),
      emit(event) {
        if (event.type === 'tool_result') assert.equal(event.tool.status, 'done', event.tool.error);
      },
      modelClient: {
        config: { id: model, name: model, model, kind: 'mock', baseUrl: '', contextWindow: 128000 },
        async complete(request) {
          const { messages, tools } = request;
          assert.equal(messages[0].role, 'system');
          const system = messages[0].content;
          assert(system.includes(pin.content), 'Missing pinned L1 memory');
          assert(!contents.some(content => system.includes(content)), 'L2 content leaked into system prompt');
          prefixes.push(Buffer.from(system, 'utf8'));
          const last = messages.at(-1)!;
          if (last.role === 'tool' && last.toolName === 'recall_memory') {
            assert(last.content.includes(card.content), 'Missing dynamic L2 result');
            return {
              model, latencyMs: 0, content: last.content, toolCalls: [], finishReason: 'stop',
              usage: { promptTokens: 0, cachedPromptTokens: 0, completionTokens: 0, totalTokens: 0 },
            };
          }
          const hasRecall = tools?.some(t => t.name === 'recall_memory');
          const nextCall = hasRecall ? recallCall : searchCall;
          assert(tools?.some(t => t.name === nextCall.name), nextCall.name + ' unavailable');
          return {
            model, latencyMs: 0, content: '', toolCalls: [nextCall], finishReason: 'tool_calls',
            usage: { promptTokens: 0, cachedPromptTokens: 0, completionTokens: 0, totalTokens: 0 },
          };
        },
      },
    });
    assert.equal(result.run?.status, 'completed');
    assert.equal(store.runtime.getRun(result.run.id)?.status, 'completed');
    assert(result.content.includes(card.content));
  }
  assert(prefixes.length >= 6, 'Expected at least 6 prefix observations');
  const identical = prefixes.filter(bytes => bytes.equals(prefixes[0])).length;
  assert.equal(identical, prefixes.length, 'System prompt drift across memory reads');
  return 'turns=3, requests=' + identical + ', prefixBytes=' + prefixes[0].length + ', identical=100%';
}

export async function runV3Regression() {
  const root = await mkdtemp(join(tmpdir(), 'v3-regression-'));
  try {
    return await scoreV3Regression({
      'coding-fix-and-diagnostics': () => coding(root),
      'browser-e2e-gate': () => browserGate(root),
      'omemory-v2-bench': async () => {
        const report = await runOMemoryBench();
        const metrics = report.passedCases + '/' + report.totalCases + ', passRate=' + report.passRate;
        assert(report.passRate >= 0.95, metrics + ' ' + report.cases.filter(c => !c.passed)
          .map(c => c.caseId + ' ' + c.failureReason).join(', '));
        return metrics;
      },
      'thin-harness-schema-budget': () => withHarness(server => schemaBudget(server, root)),
      'kv-cache-prefix-stability': () => withHarness(server => cachePrefix(server, root)),
    });
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 3 });
  }
}
