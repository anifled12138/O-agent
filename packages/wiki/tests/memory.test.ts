import { promises as fs } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { MockModelClient } from '@harness/provider';
import { newId, type EvolutionInboxItem } from '@harness/protocol';
import { estimateTextTokens } from '@harness/runtime';
import { HarnessServerApp } from '../../../apps/server/src/app.js';
import { runRealAgentTurn, type PromptContributor } from '../../../apps/server/src/agent-runner.js';
import type { ChatSession } from '../../../apps/server/src/store.js';
import { L1_CORE_MEMORY_TOKEN_LIMIT } from '../../../apps/server/src/plugins/memory.js';
import { loadWorkspaceProjectContext } from '../../../apps/server/src/workspace-context.js';

let root: string;
let server: HarnessServerApp;
let session: ChatSession;

async function start() {
  server = new HarnessServerApp({
    dataDir: path.join(root, 'data'), runtimeId: 'memory-test', runtimeName: 'Memory',
    runtimeKind: 'local', masterSecret: 'memory-test-key-123456789',
  });
  await server.init();
}
async function request<T = unknown>(url: string, method = 'GET', data?: unknown, status = 200) {
  const response = await server.app.request('/api/v2' + url, {
    method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data),
  });
  const result = await response.json();
  expect(response.status, JSON.stringify(result)).toBe(status);
  return result as T;
}
const createSession = async (workspaceDir?: string): Promise<ChatSession> =>
  (await request<{ session: ChatSession }>('/sessions', 'POST', { workspaceDir })).session;
const inbox = async (): Promise<EvolutionInboxItem[]> =>
  (await request<{ items: EvolutionInboxItem[] }>('/evolution/inbox?sessionId=' + session.id)).items;
const decide = (id: string, decision: unknown, status = 200) =>
  request<{ item: EvolutionInboxItem }>('/evolution/inbox/' + id + '/decision', 'POST', decision, status);
const prompt = (target = session) => server.kernel.getService<PromptContributor>('prompt.contributor.memory')!(
  { session: target, userContent: 'build', isRemote: false });

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 't5-'));
  await start();
  session = await createSession();
});
afterEach(async () => {
  await server.shutdown();
  await fs.rm(root, { recursive: true, force: true });
});

async function turn(target: ChatSession, paths: string[] = []) {
  let system = '';
  const modelClient = new MockModelClient((req, index) => {
    if (!index) system = req.messages.find(m => m.role === 'system')?.content ?? '';
    const file = paths[index];
    return {
      content: file ? 'read' : 'done', model: 'mock', latencyMs: 1,
      usage: { promptTokens: 30, completionTokens: 10, totalTokens: 40, cachedPromptTokens: 0 },
      toolCalls: file ? [{ id: newId('tc'), name: 'read_file', arguments: { path: file } }] : [],
      finishReason: file ? 'tool_calls' : 'stop',
    };
  });
  await runRealAgentTurn({
    session: server.store.getSession(target.id)!, userContent: 'build-check-781', modelClient,
    kernel: server.kernel, bootstrap: server.bootstrap, store: server.store, toolManager: server.toolManager,
    scheduler: server.scheduler, approvalBroker: server.approvalBroker, interactionBroker: server.interactionBroker,
    hooks: server.runtimeHooks, branchManager: server.branchManager,
    signal: new AbortController().signal, emit: () => {},
  });
  return system;
}

it('persists scoped revisions through restart, recalls only enabled records within budget and cascades deletion', async () => {
  const same = await createSession(session.workspaceDir);
  const other = await createSession();
  const create = async (scope: string, content: string) => (await request<{ memory: { id: string } }>('/memory', 'POST', {
    scope, sessionId: session.id, title: 'build', content, kind: 'preference', pinned: true,
  }, 201)).memory.id;
  await create('user', 'GLOBAL');
  const project = await create('project', 'PROJECT');
  const local = await create('session', 'TASK');
  const huge = await create('session', '超'.repeat(4000));
  await request('/memory/' + project, 'PATCH', { content: 'REVISED' });
  await server.shutdown();
  await start();
  const block = (await prompt())!;
  expect(block).toContain('GLOBAL');
  expect(block).toContain('REVISED');
  expect(block).toContain('TASK');
  expect(block).not.toContain('超');
  expect(estimateTextTokens('\n\n' + block)).toBeLessThanOrEqual(L1_CORE_MEMORY_TOKEN_LIMIT);
  expect(server.store.memory.get(huge)?.hits).toBe(0);
  expect(await prompt(same)).toContain('REVISED');
  expect(await prompt(same)).not.toContain('TASK');
  expect(await prompt(other)).toContain('GLOBAL');
  expect(await prompt(other)).not.toContain('REVISED');
  expect((await request<{ history: unknown[] }>('/memory/' + project + '/history')).history).toHaveLength(2);
  await request('/memory/' + project + '/restore/1', 'POST');
  expect(await prompt()).toContain('PROJECT');
  await request('/memory/' + project, 'PATCH', { enabled: false });
  expect(await prompt()).not.toContain('PROJECT');
  await request('/memory/' + project, 'DELETE');
  expect(server.store.memory.history(project)).toEqual([]);
  server.store.deleteSession(session.id);
  expect(server.store.memory.get(local)).toBeUndefined();
  expect(server.store.memory.history(local)).toEqual([]);
});

it('rejects inconsistent contexts and removes both memory services on hot disable', async () => {
  const input = { title: 'preference', content: 'pref-marker', scope: 'project', kind: 'preference', pinned: true };
  await request('/memory', 'POST', input, 400);
  await request('/memory', 'POST', { ...input, sessionId: session.id, workspaceDir: root }, 400);
  await request('/memory', 'POST', { ...input, scope: 'session', sessionId: 'missing' }, 404);
  expect(server.store.memory.list()).toEqual([]);
  await request('/memory', 'POST', { ...input, sessionId: session.id }, 201);
  await server.pluginCenter.togglePlugin('core:memory', false);
  expect(server.kernel.getService('prompt.contributor.memory')).toBeUndefined();
  expect(server.runtimeHooks.listIds()).not.toContain('plugin:memory');
  await fs.writeFile(path.join(session.workspaceDir, 'sample.txt'), 'ok');
  expect(await turn(session, ['sample.txt'])).not.toContain('pref-marker');
  expect(await inbox()).toEqual([]);
  await server.pluginCenter.togglePlugin('core:memory', true);
  expect(await prompt()).toContain('pref-marker');
  expect(server.runtimeHooks.listIds().filter(id => id === 'plugin:memory')).toHaveLength(1);
});

it('reviews successful evidence asynchronously and makes approved edits available only on demand', async () => {
  await turn(session);
  await new Promise(resolve => setImmediate(resolve));
  expect(await inbox()).toEqual([]);
  await fs.writeFile(path.join(session.workspaceDir, 'sample.txt'), 'ok');
  await turn(session, ['missing.txt', 'sample.txt']);
  await vi.waitFor(async () => expect((await inbox()).some(i => i.kind === 'wiki_note')).toBe(true));
  const pending = await inbox();
  const wiki = pending.find(i => i.kind === 'wiki_note')!;
  expect(wiki.payload.content).toContain('避坑');
  expect(wiki.payload.content).toContain('read_file');
  const card = pending.find(i => i.kind === 'immunity_card')!;
  await request('/immunity/' + card.id, 'PATCH', { status: 'active' }, 409);
  await decide(card.id, { action: 'dismiss' });
  expect(server.store.evolution.getImmunityCard(card.id)?.status).toBe('deprecated');
  await server.shutdown();
  await start();
  expect(await inbox()).toEqual([wiki]);
  const same = await createSession(session.workspaceDir);
  expect(await turn(same)).not.toContain('build-check-781');
  const edited = { action: 'accept', editedTitle: '构建经验', editedContent: 'REVIEWED_928' };
  const db = server.store.getRawDb();
  db.exec("CREATE TRIGGER reject_decision BEFORE UPDATE ON evolution_inbox BEGIN SELECT RAISE(ABORT,'test'); END");
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  try {
    await decide(wiki.id, edited, 500);
    expect(await prompt()).toBeUndefined();
    expect(await inbox()).toEqual([wiki]);
  } finally {
    log.mockRestore();
    db.exec('DROP TRIGGER reject_decision');
  }
  await decide(wiki.id, { action: 'accept', editedContent: '  ' }, 400);
  const { item } = await decide(wiki.id, edited);
  await decide(wiki.id, edited, 409);
  const system = await turn(same);
  expect(system).not.toContain('REVIEWED_928');
  expect(system).not.toContain('build-check-781');
  expect(await turn(await createSession())).not.toContain('REVIEWED_928');
  const id = String(item.payload.memoryId);
  const read = () => request<{ items: { content: string }[] }>('/memory/recall', 'POST',
    { sessionId: same.id, query: '', mode: 'read', ids: [id] });
  expect((await read()).items).toMatchObject([{ content: 'REVIEWED_928', sourceRunId: wiki.sourceRunId }]);
  const unrelated = await server.kernel.getService<PromptContributor>('prompt.contributor.memory')!({
    session: same, userContent: 'translate poetry', isRemote: false,
  });
  expect(unrelated).toBeUndefined();
  expect(server.store.memory.get(id)?.hits).toBe(1);
  for (let i = 0; i < 2; i++) await request('/memory/' + id + '/feedback', 'POST', { outcome: 'counterexample' });
  expect(server.store.memory.get(id)).toMatchObject({ enabled: false, staleReason: 'counterexamples' });
  expect((await read()).items).toEqual([]);
  expect(await prompt()).toBeUndefined();
  await request('/memory/' + id, 'PATCH', { enabled: true });
  expect((await read()).items).toMatchObject([{ content: 'REVIEWED_928' }]);
  expect(await prompt()).toBeUndefined();
  server.store.memory.list(undefined, undefined, Date.now() + 34 * 86_400_000);
  expect(server.store.memory.get(id)).toMatchObject({ enabled: false, staleReason: 'idle' });
  expect(await prompt()).toBeUndefined();
});

it('scans main-branch evidence, keeps positive ROI artifacts dormant and verifies publication and rollback', async () => {
  const { workspaceDir, id: sessionId } = session;
  const hooks = server.runtimeHooks;
  for (let i = 0; i < 3; i++) {
    const runId = newId('run');
    const now = new Date(Date.now() + i * 100).toISOString();
    server.store.runtime.saveRun({
      id: runId, sessionId, workspaceDir, status: 'completed', userPrompt: 'verify', createdAt: now, updatedAt: now,
      ownerPid: process.pid, ownerRuntimeId: 'test', budget: { maxConsecutiveFailures: 4, maxNoProgressSteps: 5 },
      usage: { steps: 1, modelRequests: 1, promptTokens: 1, completionTokens: 1, cachedPromptTokens: 0,
        totalTokens: 2, elapsedMs: 1, consecutiveFailures: 0, noProgressSteps: 0 },
    });
    for (const toolName of ['read_file', 'run_command']) {
      server.store.runtime.saveToolInvocation({
        id: newId('inv'), sessionId, runId, toolName, branchId: 'main', toolCallId: newId('call'),
        argsJson: JSON.stringify({ command: 'npm run verify' }), argsDigest: 'd', startedAt: now,
        status: 'done', effectClass: 'read_only',
      });
    }
    const ctx = { runId, sessionId, workspaceDir, branchId: 'main', stepIndex: 2 };
    await hooks.emit('onRunEnd', { ...ctx, status: 'failed' });
    if (i === 2) {
      await new Promise(resolve => setImmediate(resolve));
      expect(await inbox()).toEqual([]);
      await hooks.emit('onRunEnd', { ...ctx, status: 'completed' });
    }
  }
  await vi.waitFor(async () => expect((await inbox()).filter(i => i.estimatedTokenSavings)).toHaveLength(2));
  const items = await inbox();
  const preset = items.find(i => i.kind === 'preset_script')!;
  const skill = items.find(i => i.payload.recommendedForm === 'skill')!;
  expect(preset.estimatedTokenSavings).toBeGreaterThan(0);
  expect(skill.estimatedTokenSavings).toBeGreaterThan(0);
  expect(await server.crystallizer.listPresets(workspaceDir)).toHaveLength(0);
  expect((await loadWorkspaceProjectContext(workspaceDir)).skills).toHaveLength(0);
  const old = server.store.memory.inbox(preset.workspaceHash, 'pending', Date.now() + 31 * 86_400_000);
  expect(old.find(i => i.id === preset.id)?.payload.staleReason).toBe('idle');
  expect(server.store.memory.item(preset.id)?.status).toBe('pending');
  const db = server.store.getRawDb();
  db.exec("CREATE TRIGGER reject_preset BEFORE UPDATE ON evolution_inbox BEGIN SELECT RAISE(ABORT,'test'); END");
  await decide(preset.id, { action: 'accept' }, 409);
  db.exec('DROP TRIGGER reject_preset');
  expect(server.store.memory.item(preset.id)?.status).toBe('pending');
  expect(await server.crystallizer.listPresets(workspaceDir)).toHaveLength(0);
  await decide(preset.id, { action: 'accept', editedTitle: 'check', editedContent: 'npm test' });
  expect(await server.crystallizer.listPresets(workspaceDir)).toMatchObject([{ name: 'check', command: 'npm test' }]);
  await decide(skill.id, { action: 'accept', editedTitle: 'inspect', editedContent: 'Review the output' });
  const skills = (await loadWorkspaceProjectContext(workspaceDir)).skills;
  expect(skills[0]?.name).toBe('inspect');
  expect(await fs.readFile(path.join(workspaceDir, skills[0].relPath), 'utf8')).toContain('Review the output');
});
