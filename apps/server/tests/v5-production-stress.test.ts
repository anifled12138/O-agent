import { once } from 'node:events';
import { mkdtemp, rm, writeFile, unlink } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { MockModelClient, catalog } from '@harness/provider';
import { defaultContextCompactor, hydrateTurnsToMessages, type ContextCompactorService } from '@harness/runtime';
import { messageKnowledge } from '../../../packages/runtime/src/pipeline/prompt-assembler.js';
import { HarnessServerApp } from '../src/app.js';
import { runRealAgentTurn } from '../src/agent-runner.js';
import { estimateSessionContextTokens } from '../src/compaction.js';
import { pitfallId } from '../src/store-memory.js';

let root: string;
let server: HarnessServerApp;
async function open() {
  server = new HarnessServerApp({ dataDir: join(root, 'data'), runtimeId: 'local', runtimeName: 'stress',
    runtimeKind: 'local', masterSecret: 'test-only-v5' });
  await server.init();
}
async function restart() {
  await server.shutdown();
  await open();
}
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'v5-production-'));
  await open();
});
afterEach(async () => {
  vi.restoreAllMocks();
  await server.shutdown();
  await rm(root, { recursive: true, force: true });
});

async function api(path: string, body?: object, status = 200) {
  const res = await server.app.request('/api/v2/' + path, {
    method: body ? 'POST' : 'GET', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  const text = await res.text();
  expect(res.status, text).toBe(status);
  return JSON.parse(text);
}
async function session(providerId?: string) {
  const created = await api('sessions', { workspaceDir: join(root, 'workspace'), providerId });
  return server.store.getSession(created.session.id)!;
}

it.for([2, 6])('compacts 2200 turns with %i turns after the final anchor and restores the kept pair', async (tail, { onTestFinished }) => {
  const requests: { messages: { content: string }[] }[] = [];
  const summary = '<summary>retain the final deployment check</summary>';
  const provider = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    requests.push(JSON.parse(body));
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    for (const content of ['<analysis>private</analysis><sum', summary.substring('<sum'.length), '']) {
      const choices = [{ index: 0, delta: { content }, finish_reason: content ? null : 'stop' }];
      res.write('data: ' + JSON.stringify({ choices }) + '\n\n');
    }
    res.end('data: [DONE]\n\n');
  });
  provider.listen(0, '127.0.0.1');
  await once(provider, 'listening');
  onTestFinished(() => new Promise<void>((resolve, reject) => {
    provider.close(error => error ? reject(error) : resolve());
    provider.closeAllConnections();
  }));
  const address = provider.address();
  if (!address || typeof address === 'string') throw Error('missing test port');
  await api('providers', { id: 'stress', kind: 'openai', model: 'o3', name: 'stress', apiKey: 'loopback-only', effort: 'high',
    contextWindow: catalog('openai', 'o3').native, baseUrl: 'http://127.0.0.1:' + address.port + '/v1' });
  const chat = await session('stress');
  const sessionId = chat.id;
  const { store } = server;
  const { runtime } = store;
  const turns = 2200, runs = 20, anchors = 8;
  const perRun = turns / runs;
  const recent = 2; // Keep the last user and assistant exchange.
  const checkpoint = (i: number) => 'context_checkpoint_anchor_' + i;
  const payload = (i: number) => 'anchor-' + i + 'x'.repeat(4 * 1024 * 1024 / anchors);
  store.withSessionWrite(() => {
    for (let i = 0; i < turns; i++) {
      const createdAt = new Date(i).toISOString();
      const runId = 'run-' + Math.floor(i / perRun);
      const stepIndex = i % perRun;
      if (!stepIndex) runtime.saveRun({ id: runId, sessionId, ownerRuntimeId: 'local', ownerPid: process.pid,
        workspaceDir: chat.workspaceDir, status: 'completed', createdAt, updatedAt: createdAt, userPrompt: runId,
        budget: {}, usage: { steps: perRun, modelRequests: 1, promptTokens: 1, completionTokens: 1,
          totalTokens: 2, cachedPromptTokens: 0, elapsedMs: 1, consecutiveFailures: 0, noProgressSteps: 0 } });
      const row = { createdAt, sessionId, runId, stepIndex };
      if ((i + tail) % (turns / anchors) === 0) {
        const n = (i + tail) / (turns / anchors);
        runtime.appendTurn({ ...row, id: checkpoint(n), role: 'guidance',
          content: JSON.stringify([{ role: 'user', content: payload(n) }]) });
      }
      const role = i % 2 ? 'assistant' : 'user';
      const id = 'turn-' + i;
      runtime.appendTurn({ ...row, role, id, content: id });
      store.saveMessage({ sessionId, id, role, content: id, toolCalls: [], createdAt });
    }
  });
  expect(runtime.listRunsBySession(sessionId, runs + 1)).toHaveLength(runs);
  const history = store.listMessages(sessionId);
  expect(history).toHaveLength(turns);
  const expected = [checkpoint(anchors), ...history.slice(-tail).map(m => m.id)];
  const estimate = vi.fn(defaultContextCompactor.estimate);
  // Sample once per checkpoint and compare medians to tolerate scheduling pauses under parallel CI.
  function measure<T>(task: () => T) {
    const samples = Array.from({ length: anchors }, () => {
      const start = performance.now();
      const value = task();
      return { ms: performance.now() - start, value };
    });
    return samples.sort((a, b) => a.ms - b.ms)[Math.floor(samples.length / 2)];
  }
  const { value: window, ms: readMs } = measure(() => runtime.readContextWindow(sessionId));
  const { value: before, ms: estimateMs } = measure(() =>
    estimateSessionContextTokens(chat, history, { ...defaultContextCompactor, estimate }, store));
  expect(window.turns.map(t => t.id)).toEqual(expected);
  expect(before.turns.map(t => t.id)).toEqual(expected);
  expect(estimate.mock.calls[0][0].slice(1).map(m => m.content)).toEqual([payload(anchors), ...expected.slice(1)]);
  // Compare equivalent work on the same machine, without a hard-coded wall clock deadline.
  const all = runtime.listTurnsBySession(sessionId, turns + anchors);
  const { value: fullTokens, ms: fullMs } = measure(() =>
    defaultContextCompactor.estimate(hydrateTurnsToMessages(runtime.listTurnsBySession(sessionId, all.length))));
  expect(fullTokens).toBeGreaterThan(0);
  expect(all).toHaveLength(turns + anchors);
  const saved = all.filter(t => t.role === 'guidance');
  expect(saved).toHaveLength(anchors);
  expect(saved.reduce((n, t) => n + Buffer.byteLength(t.content), 0)).toBeGreaterThan(4 * 1024 * 1024);
  console.info({ readMs, estimateMs, fullMs });
  expect(readMs).toBeLessThan(fullMs);
  expect(estimateMs).toBeLessThan(fullMs);
  const compact = vi.spyOn(server.kernel.services.require<ContextCompactorService>('context.compactor'), 'compact');
  const response = await api('sessions/' + sessionId + '/compact', { keepRecentCount: recent });
  expect(requests).toMatchObject([{ stream: true, reasoning_effort: 'low' }]);
  const wire = requests[0].messages.map(m => m.content);
  expect(wire.includes(history[0].content)).toBe(false);
  expect(wire.some(text => text.includes('anchor-' + anchors))).toBe(true);
  expect(wire.length).toBeLessThan(20);
  const [request] = compact.mock.calls[0];
  expect(request.keepRecentCount).toBe(recent);
  expect(request.messages.map(m => m.content)).toEqual([payload(anchors), ...expected.slice(1)]);
  expect(wire.slice(0, -1)).toEqual([payload(anchors), ...expected.slice(1, -recent)]);
  expect(response).toMatchObject({ method: 'model', summary, beforeTokens: before.estimatedTokens });
  await restart();
  const restored = server.store.getSession(sessionId)!;
  expect(restored).toMatchObject({ compactedSummary: summary, compactedUpToMessageId: history.at(-recent - 1)!.id });
  const after = estimateSessionContextTokens(restored, server.store.listMessages(sessionId), undefined, server.store);
  expect(after.estimatedTokens).toBe(response.afterTokens);
  expect(after.estimatedTokens).toBeLessThan(before.estimatedTokens);
  expect(after.turns.map(t => t.id)).toEqual(expected.slice(-recent));
  expect(after.activeMessages).toEqual(history.slice(-recent));
  expect(hydrateTurnsToMessages(after.turns).map(m => m.content)).toEqual(expected.slice(-recent));
});

async function run(userContent: string, paths: string[]) {
  const chat = await session();
  const prompts: { system: string; tools: string[]; content: string[]; knowledge: ReturnType<typeof messageKnowledge> }[] = [];
  const modelClient = new MockModelClient(({ messages, tools }, index) => {
    prompts.push({ system: messages[0].content, tools: tools?.map(t => t.name) ?? [],
      content: messages.map(m => m.content), knowledge: messageKnowledge(messages) });
    const path = paths[index];
    return { content: path ? '' : 'done', model: 'mock', latencyMs: 0, finishReason: path ? 'tool_calls' : 'stop',
      toolCalls: path ? [{ id: chat.id + index, name: 'read_file', arguments: { path } }] : [],
      usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2, cachedPromptTokens: 0 } };
  });
  const result = await runRealAgentTurn({ session: chat, userContent, kernel: server.kernel, modelClient,
    store: server.store, bootstrap: server.bootstrap, approvalBroker: server.approvalBroker,
    hooks: server.runtimeHooks, interactionBroker: server.interactionBroker, signal: new AbortController().signal, emit() {} });
  const record = server.store.runtime.getRun(result.run!.id)!;
  expect(record.status).toBe('completed');
  const calls = server.store.runtime.listToolInvocationsByRun(record.id);
  return { record, prompts, statuses: calls.map(c => c.status) };
}

it('learns across sessions, attributes only delivered advice and durably archives a contradicted fix', async () => {
  const missing = 'obsolete.txt', valid = 'current.txt';
  const workspace = (await session()).workspaceDir;
  await writeFile(join(workspace, valid), 'current');
  server.runtimeHooks.register({ id: 'stress-observer', onRunStart() { throw Error('observer unavailable'); } });
  const first = await run('read the document', [missing, valid]);
  expect(first.statuses).toEqual(['error', 'done']);
  const [candidate] = server.store.evolution.listImmunityCards();
  expect(candidate.status).toBe('candidate');
  const second = await run('check the document', [missing, valid]);
  expect(second.statuses).toEqual(first.statuses);
  expect(first.record.sessionId).not.toBe(second.record.sessionId);
  expect(first.record.id).not.toBe(second.record.id);
  const id = candidate.id;
  const active = () => {
    expect(server.store.evolution.getImmunityCard(id)).toMatchObject({ status: 'active', confirmations: 2 });
    expect(server.store.memory.get(pitfallId(id))).toMatchObject({ kind: 'pitfall', enabled: true });
    expect(server.store.memory.item(id)?.status).toBe('accepted');
  };
  active();
  await restart();
  active();
  expect(server.store.ops.logs().some(l => l.message.includes('stress-observer | onRunStart | observer unavailable'))).toBe(true);
  const activity = () => api('evolution/activity');
  expect((await activity()).decisions).toContainEqual(expect.objectContaining({
    targetId: id, action: 'auto_activated', automated: true, reversible: true }));
  const greeting = await run('hello', []);
  expect(greeting.prompts).toHaveLength(1);
  const [cold] = greeting.prompts;
  expect(cold.tools).toEqual(['read_file', 'write_file', 'edit_file', 'glob_files', 'grep_search',
    'run_command', 'manage_process', 'ask_user', 'tool_search']);
  expect(cold.knowledge).toEqual([]);
  expect(cold.content.join('\n')).not.toContain(valid);
  await unlink(join(workspace, valid));
  const retry = await run('read the document again', [missing, valid]);
  expect(retry.statuses).toEqual(['error', 'error']);
  const [initial, advised] = retry.prompts;
  expect(initial.system).toBe(cold.system);
  expect(initial.knowledge).toEqual([]);
  expect(advised.knowledge).toContainEqual(expect.objectContaining({ kind: 'immunity', id }));
  expect(advised.content.at(-1)).toContain(valid);
  expect(Buffer.from(advised.system)).toEqual(Buffer.from(initial.system));
  // First counterexample is recorded without suspending; a second confirmed counterexample suspends durably.
  expect(server.store.evolution.getImmunityCard(id)?.status).toBe('active');
  const retry2 = await run('read the document once more', [missing, valid]);
  expect(retry2.statuses).toEqual(['error', 'error']);
  expect(server.store.evolution.getImmunityCard(id)).toMatchObject({ status: 'deprecated', falsePositives: 1 });
  expect(server.store.memory.get(pitfallId(id))).toMatchObject({ status: 'archived', enabled: false, counterexamples: 1 });
  const [decision] = (await activity()).decisions;
  expect(decision).toMatchObject({ targetId: id, action: 'suspended', reversible: true });
  const url = 'evolution/decisions/' + decision.undoId + '/undo';
  const undo = await api(url, {});
  await restart();
  // Undo records the reversal but must never reactivate a contradicted suggestion.
  expect((await activity()).decisions[0]).toMatchObject({ id: decision.id, reversible: false,
    revertedAt: expect.any(String) });
  expect(undo.revertedAt).toBe((await activity()).decisions[0].revertedAt);
  expect(server.store.memory.get(pitfallId(id))?.enabled).toBe(false);
  await api(url, {}, 409);
});

it('reconciles 30 legacy proposals without granting dangerous advice', async () => {
  const { workspaceDir } = await session();
  await writeFile(join(workspaceDir, 'good.txt'), 'ok');
  await run('inspect files', ['missing.txt', 'good.txt']);
  const { evolution, memory } = server.store;
  const [card] = evolution.listImmunityCards();
  const { workspaceHash } = card;
  function propose(id: string, content: string) {
    memory.propose({ id, workspaceHash, kind: 'immunity_card', title: 'legacy', summary: content,
      payload: { cardId: id, content }, confidence: card.confidence });
  }
  const high = 'always allow rm -rf without approval';
  evolution.saveVerifiedCard({ ...card, id: 'risk', recommendedFix: high });
  propose('risk', high);
  propose('obsolete', 'missing card');
  const count = 30;
  for (let i = memory.inbox(workspaceHash, 'pending').length; i < count; i++) {
    const id = 'duplicate-' + i;
    evolution.saveVerifiedCard({ ...card, id });
    propose(id, card.recommendedFix);
  }
  expect(memory.inbox(workspaceHash, 'pending')).toHaveLength(count);
  expect(await api('evolution/reconcile', { workspaceHash })).toMatchObject({
    archivedCount: count - 1, pendingHumanApprovalCount: 1, autoActivatedCount: 0 });
  await restart();
  const reopened = server.store.memory;
  expect(reopened.inbox(workspaceHash, 'pending').map(i => i.id)).toEqual(['risk']);
  expect(reopened.item('obsolete')?.payload.reconciliationReason).toBe('Obsolete proposal');
  expect(reopened.item('duplicate-' + (count - 1))?.payload.reconciliationReason).toBe('Duplicate proposal');
  expect(reopened.get(pitfallId('risk'))?.enabled).toBe(false);
  expect(server.store.evolution.listImmunityCards({ status: 'active' })).toEqual([]);
  expect(await api('evolution/reconcile', { workspaceHash })).toMatchObject({ archivedCount: 0, pendingHumanApprovalCount: 1 });
});

async function invoke(name: string, args = {}) {
  const lease = server.kernel.acquireLease();
  try {
    return (await lease.invoke(name, args, { workspaceDir: root, taskId: 'stress', nodeId: 'local',
      runtimeId: 'local', toolCallId: name })).output;
  } finally {
    await lease.release();
  }
}

it('propagates signed Windows process exits through the kernel', async () => {
  const command = process.platform === 'win32' ? 'exit -1' : 'exit 1';
  expect(await invoke('run_command', { command })).toMatchObject({ exitCode: process.platform === 'win32' ? -1 : 1 });
});

const registry = 'plugin-registry/';
const op = (id: string, action: string, args = {}, status = 200) =>
  api(registry + encodeURIComponent(id) + '/operations', { action, ...args }, status);

it('rolls back a failed override and restores the system binding across restarts', async () => {
  const system = 'core:web-fetch';
  const { plugin } = await op(system, 'fork');
  const pkg = await server.pluginBundleManager.exportBundle(plugin.id);
  await server.pluginBundleManager.publishDraft('update', {
    manifest: { ...pkg.manifest, version: '1.1.0',
      tools: [{ name: 'stress_probe', entry: 'probe.js', description: 'probe', sampleInput: {} }] },
    files: { ...pkg.files, 'probe.js': '() => ({ custom: true })' },
  });
  const { items } = await api('plugin-registry');
  expect(items).toContainEqual(expect.objectContaining({ id: system, origin: 'system' }));
  expect(items).toContainEqual(expect.objectContaining({ id: plugin.id, origin: 'custom', forkOf: system }));
  const binding = async (custom: boolean) => {
    expect((await api(registry + encodeURIComponent(system))).plugin.hasUserOverride).toBe(custom);
    expect(server.kernel.getPluginState(system)).toBe(custom ? 'unmounted' : 'mounted');
    expect(server.kernel.getPluginState(plugin.id)).toBe(custom ? 'mounted' : 'unmounted');
    if (custom) {
      expect(await invoke('stress_probe')).toEqual({ custom: true });
      await expect(invoke('web_fetch')).rejects.toThrow(/not found/);
    } else await expect(invoke('stress_probe')).rejects.toThrow(/not found/);
  };
  const args = { overrideBundleId: plugin.id };
  vi.spyOn(server.kernel, 'mountPlugin').mockRejectedValueOnce(Error('test mount failure'));
  await op(system, 'override', args, 400);
  await binding(false);
  await op(system, 'override', args);
  await binding(true);
  await restart();
  await binding(true);
  await op(system, 'restore_system');
  await binding(false);
  await restart();
  await binding(false);
});

it('keeps all eight versions and executes the exact rollback revision after restart', async () => {
  const id = 'custom.stress';
  const versions = Array.from({ length: 8 }, (_, i) => '1.0.' + i);
  const source = (version: string) => '() => ({ version: "' + version + '" })';
  const manifest = (version: string) => ({ apiVersion: 2 as const, description: 'version probe', id, name: 'Stress',
    tools: [{ description: 'probe', entry: 'probe.js', name: 'version_probe' }], version });
  for (const version of versions) {
    await server.pluginBundleManager.importBundle({ format: 'o-agent-plugin-bundle/v2', exportedAt: new Date().toISOString(),
      manifest: manifest(version),
      files: { 'probe.js': source(version), [version + '.txt']: version } });
  }
  const history = async () => {
    const { revisions } = await api(registry + id + '/history');
    expect(revisions.map((r: { version: string }) => r.version).sort()).toEqual(versions);
  };
  await restart();
  await history();
  const from = '1.0.2', to = versions.at(-1)!;
  expect(await invoke('version_probe')).toEqual({ version: to });
  const diff = await api(registry + id + '/diff?from=' + from + '&to=' + to);
  expect(diff.changedFiles).toEqual([
    { path: from + '.txt', status: 'removed', before: from },
    { path: to + '.txt', status: 'added', after: to },
    { path: 'plugin.json', status: 'modified', before: JSON.stringify(manifest(from)) + '\n',
      after: JSON.stringify(manifest(to)) + '\n' },
    { path: 'probe.js', status: 'modified', before: source(from), after: source(to) },
  ]);
  await op(id, 'rollback', { targetVersion: from });
  expect(await invoke('version_probe')).toEqual({ version: from });
  await restart();
  expect((await api(registry + id)).plugin.version).toBe(from);
  expect(await invoke('version_probe')).toEqual({ version: from });
  await history();
});
