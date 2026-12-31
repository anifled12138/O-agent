import { mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { MockModelClient, type CompletionResponse } from '@harness/provider';
import { createInitialTaskState, recoveryBlock, type ContextCompactorService } from '@harness/runtime';
import { MEMORY_REFERENCE_ONLY } from '@harness/wiki';
import { HarnessServerApp } from '../src/app.js';
import { runRealAgentTurn } from '../src/agent-runner.js';
import { buildMarkdownMemoryPrefix, MAX_INDEX_BYTES, readMemoryFile } from '../src/memory-files.js';
import type { ChatSession } from '../src/store.js';

let server: HarnessServerApp;
let root: string;
let dataDir: string;
let workspaceDir: string;
let session: ChatSession;

async function open() {
  server = new HarnessServerApp({ dataDir, runtimeId: 'local', runtimeName: 'memory',
    runtimeKind: 'local', masterSecret: 'test-memory' });
  await server.init();
}

async function api(path: string, method = 'GET', body?: object, expected = 200) {
  const response = await server.app.request('/api/v2/' + path, {
    method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  const text = await response.text();
  expect(response.status, text).toBe(expected);
  return JSON.parse(text);
}

const create = async (): Promise<ChatSession> => (await api('sessions', 'POST', { workspaceDir })).session;
const put = (slot: string, content: string, date?: string) =>
  api('memory/files/' + slot, 'PUT', { workspaceDir, content, date });
const get = (slot = '') => api('memory/files' + slot + '?workspaceDir=' + encodeURIComponent(workspaceDir));

beforeEach(async () => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), 'human-memory-')));
  dataDir = join(root, 'data');
  workspaceDir = join(root, 'workspace');
  await open();
  session = await create();
});
afterEach(async () => {
  vi.restoreAllMocks();
  await server.shutdown();
  rmSync(root, { recursive: true, force: true });
});

it('round-trips human bytes, instructions, journal dates and external edits across restart', async () => {
  const content = '\ufeff# 用户\r\nsk-secret-12345 🔍\r\n';
  for (const slot of ['user', 'project', 'daily']) {
    const result = await put(slot, content);
    expect(result).toMatchObject({ ok: true, content, bytes: Buffer.byteLength(content), slot });
    expect(readFileSync(result.filePath)).toEqual(Buffer.from(content));
    expect(await get('/' + slot)).toMatchObject({ content });
    writeFileSync(result.filePath, 'external-' + slot);
    expect((await get('/' + slot)).content).toBe('external-' + slot);
  }
  await put('daily', 'older', '2020-02-29');
  for (const name of ['AGENTS.md', 'CLAUDE.md']) writeFileSync(join(workspaceDir, name), 'instruction-only');
  await server.shutdown();
  await open();
  const result = await get();
  expect(result.user.filePath).toBe(join(dataDir, 'memory', 'USER.md'));
  expect(result.project.filePath).toBe(join(workspaceDir, '.oagent', 'MEMORY.md'));
  expect(result.dates).toEqual([new Date().toISOString().split('T')[0], '2020-02-29']);
  expect(result.instructions.map((i: { content: string }) => i.content)).toEqual(['instruction-only', 'instruction-only']);
  for (const slot of ['user', 'project', 'daily']) expect(result[slot].content).toBe('external-' + slot);
  const prefix = buildMarkdownMemoryPrefix({ dataDir, workspaceDir });
  expect(prefix).toContain(join(workspaceDir, 'CLAUDE.md'));
  expect(prefix).not.toContain('instruction-only');
});

it('rejects traversal, invalid dates and junctions and uses a contained fallback for missing roots', async () => {
  for (const date of ['../USER', '2025-02-29'])
    await api('memory/files/daily', 'PUT', { date, content: 'bad' }, 400);
  await api('memory/files/other', 'PUT', { content: '' }, 400);
  await api('memory/files/project', 'PUT', { workspaceDir: '../bad', content: '' }, 400);
  const saved = await api('memory/files/project', 'PUT', { workspaceDir: join(root, 'missing'), content: 'fallback' });
  expect(saved.filePath).toContain(join(dataDir, 'memory', 'projects'));
  symlinkSync(dataDir, join(workspaceDir, '.oagent'), 'junction');
  await api('memory/files/project', 'PUT', { workspaceDir, content: 'bad' }, 400);
});

function response(toolCalls: CompletionResponse['toolCalls'] = []): CompletionResponse {
  return { model: 'mock', content: toolCalls.length ? '' : 'summary', latencyMs: 0, toolCalls,
    finishReason: toolCalls.length ? 'tool_calls' : 'stop',
    usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2, cachedPromptTokens: 0 } };
}

async function turn(chat: ChatSession, ...calls: { name: string; arguments: Record<string, unknown> }[]) {
  const prefixes: string[] = [];
  const modelClient = new MockModelClient(({ messages, tools }, i) => {
    if (!i) expect(tools).toHaveLength(9);
    prefixes.push(messages[0].content);
    return response(calls[i] ? [{ id: chat.id + i, ...calls[i] }] : []);
  });
  const result = await runRealAgentTurn({ session: chat, userContent: '请记住偏好', kernel: server.kernel,
    modelClient, store: server.store, bootstrap: server.bootstrap, approvalBroker: server.approvalBroker,
    hooks: server.runtimeHooks, interactionBroker: server.interactionBroker, signal: new AbortController().signal, emit() {} });
  expect(result.run?.status).toBe('completed');
  expect(new Set(prefixes).size).toBe(1);
  return { prefix: prefixes[0], outputs: result.toolCalls.map(c => c.output), calls: result.toolCalls };
}

const save = (target: string, content: string) => ({ name: 'save_memory',
  arguments: { target, title: 'sk-secret-12345', section: 'notes', content: content + ' sk-secret-12345' } });

it('saves deferred redacted entries, recalls immediately and freezes the next session prefix across restart', async () => {
  expect(server.kernel.listActiveCapabilities().find(c => c.name === 'save_memory')).toMatchObject({
    exposure: 'deferred', tags: expect.arrayContaining(['记住', 'remember']),
  });
  const { outputs, prefix } = await turn(session, save('user', 'shorttables'), save('project', 'pnpm'),
    save('daily', 'journalonly'), { name: 'recall_memory', arguments: { query: 'pnpm' } });
  expect(prefix).not.toContain('shorttables');
  for (const [i, target] of ['user', 'project', 'daily'].entries()) {
    const file = await get('/' + target);
    expect(outputs[i]).toMatchObject({ ok: true, target, filePath: file.filePath, bytes: file.bytes });
    expect(file.content).toContain('[redacted]');
    expect(file.content).not.toContain('sk-secret-12345');
    const id = (outputs[i] as { memoryId: string }).memoryId;
    expect(server.store.memory.get(id)?.content).toContain('[redacted]');
    if (i === 1) expect(outputs[3]).toMatchObject({ items: expect.arrayContaining([expect.objectContaining({ id })]) });
  }
  const fresh = await create();
  const frozen = (await turn(fresh)).prefix;
  expect(frozen).toContain('shorttables');
  expect(frozen).toContain('pnpm');
  expect(frozen).not.toContain('journalonly');
  await put('user', 'edited');
  await server.shutdown();
  await open();
  expect((await turn(fresh)).prefix).toBe(frozen);
  expect((await turn(await create())).prefix).toContain('edited');
});

it('discovers save_memory by Chinese tags and compensates a failed SQLite release', async () => {
  const original = await put('project', 'preserved');
  const db = server.store.getRawDb();
  const exec = db.exec.bind(db);
  let rejected = false;
  vi.spyOn(db, 'exec').mockImplementation(sql => {
    if (!rejected && sql === 'RELEASE memory_write' && readFileSync(original.filePath, 'utf8').includes('rollbackmarker')) {
      rejected = true;
      throw new Error('simulated SQLite commit failure');
    }
    return exec(sql);
  });
  const result = await turn(session, { name: 'tool_search', arguments: { query: '记住' } }, save('project', 'rollbackmarker'));
  expect(result.outputs[0]).toMatchObject({ activated: expect.arrayContaining(['save_memory']) });
  expect(rejected).toBe(true);
  expect(result.calls[1].status).toBe('error');
  expect(readFileSync(original.filePath, 'utf8')).toBe('preserved');
  expect(server.store.memory.list().some(m => m.content.includes('rollbackmarker'))).toBe(false);
});

it.each(['index\n'.repeat(200) + 'overflow', '汉'.repeat(MAX_INDEX_BYTES) + 'overflow'])(
  'bounds only the bootstrap view %#', async content => {
    const file = await put('user', content);
    const prefix = buildMarkdownMemoryPrefix({ dataDir, workspaceDir })!;
    expect(prefix).toContain(MEMORY_REFERENCE_ONLY);
    expect(prefix).toContain(file.filePath);
    expect(prefix).toContain('read_file');
    expect(prefix).not.toContain('overflow');
    expect(prefix).not.toContain('\ufffd');
    expect(readFileSync(file.filePath, 'utf8')).toBe(content);
  });

it('flushes before the model fork, deduplicates after restart and respects paused learning', async () => {
  const state = { ...createInitialTaskState('build'), constraints: ['pnpm\nno npm'], completedSteps: ['edited'],
    artifacts: ['src/main.ts'], failedApproaches: ['sk-secret-12345'] };
  const snapshots: string[] = [];
  const modelClient = new MockModelClient(() => {
    snapshots.push(readMemoryFile({ dataDir }, 'daily').content);
    return response();
  });
  const compact = (live = false) => server.kernel.services.require<ContextCompactorService>('context.compactor').compact({
    messages: [{ role: 'user', content: 'early' }, { role: 'assistant', content: 'tail' }],
    sessionId: session.id, runId: 'run', workspaceDir, modelClient, force: true, contextWindow: modelClient.config.contextWindow,
    keepRecentCount: 1, ...(live ? { recovery: recoveryBlock(state) } : { taskState: state }),
  });
  expect((await compact()).method).toBe('model');
  expect(snapshots[0]).toContain('src/main.ts');
  expect(snapshots[0]).toContain('no npm');
  expect(snapshots[0]).not.toContain('sk-secret-12345');
  await server.shutdown();
  await open();
  await compact(true);
  expect(snapshots[1]).toBe(snapshots[0]);
  server.store.memory.updatePrivacySettings({ autoLearnPaused: true });
  state.goal = 'private';
  await compact(true);
  expect((await get('/daily')).content).toBe(snapshots[0]);
  server.store.memory.updatePrivacySettings({ autoLearnPaused: false });
  await compact(true);
  expect((await get('/daily')).content).toContain('private');
  await api('memory/flush', 'POST', { summary: 'manual', sessionId: session.id, keyFacts: ['token=secretvalue'] });
  expect((await get('/daily')).content).toContain('token=[redacted]');
});

it('warns on a blocked journal without aborting compaction', async () => {
  writeFileSync(join(dataDir, 'memory'), 'blocked');
  const result = await server.kernel.services.require<ContextCompactorService>('context.compactor').compact({
    messages: [{ role: 'user', content: 'early' }, { role: 'assistant', content: 'tail' }],
    sessionId: session.id, modelClient: new MockModelClient(() => response()), force: true, contextWindow: 8192,
    keepRecentCount: 1, taskState: createInitialTaskState('goal'),
  });
  expect(result.method).toBe('model');
  expect(server.kernel.events.getTaskEvents(session.id)).toContainEqual(expect.objectContaining({
    kind: 'run.guidance', payload: expect.objectContaining({ reason: 'memory_flush_failed' }),
  }));
});
