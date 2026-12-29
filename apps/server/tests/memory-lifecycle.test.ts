import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { MockModelClient } from '@harness/provider';
import type { EvolutionInboxItem } from '@harness/protocol';
import { runRealAgentTurn } from '../src/agent-runner.js';
import { HarnessServerApp } from '../src/app.js';
import { resolveProjectIdentity } from '../src/plugins/project-identity.js';
import type { ChatSession } from '../src/store.js';
import type { MemoryPrivacySettings, StoredMemory } from '../src/store-memory.js';

let root: string;
let server: HarnessServerApp;
let session: ChatSession;

async function open() {
  server = new HarnessServerApp({ dataDir: path.join(root, 'data'), runtimeId: 'lifecycle',
    runtimeName: 'test', runtimeKind: 'local', masterSecret: 'lifecycle-test-only' });
  await server.init();
}

async function api<T = unknown>(url: string, method = 'GET', input?: unknown, expected = 200) {
  const response = await server.app.request('/api/v2' + url, {
    method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(input),
  });
  const result = await response.json();
  expect(response.status, JSON.stringify(result)).toBe(expected);
  return result as T;
}

const createSession = async (workspaceDir: string) =>
  (await api<{ session: ChatSession }>('/sessions', 'POST', { workspaceDir })).session;
const create = (fields: Record<string, unknown>) =>
  api<{ memory: StoredMemory; conflicts?: StoredMemory[] }>('/memory', 'POST',
    { sessionId: session.id, scope: 'project', title: '构建', content: '使用本地工具', ...fields }, 201);
const privacy = (patch?: unknown) =>
  api<{ settings: MemoryPrivacySettings }>('/memory/privacy', patch ? 'PUT' : 'GET', patch);

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'lifecycle-'));
  await open();
  session = await createSession(path.join(root, 'workspace'));
});

afterEach(async () => {
  await server.shutdown();
  await fs.rm(root, { recursive: true, force: true });
});

async function turn(requests: Record<string, unknown>[], passed = true) {
  const modelClient = new MockModelClient((_req, index) => {
    const args = requests[index];
    return { model: 'mock', content: args ? '' : 'done', latencyMs: 1,
      usage: { promptTokens: 20, completionTokens: 10, totalTokens: 30, cachedPromptTokens: 0 },
      toolCalls: args ? [{ id: 'call_' + index, name: 'recall_memory', arguments: args }] : [],
      finishReason: args ? 'tool_calls' : 'stop' };
  });
  return runRealAgentTurn({ session, modelClient, userContent: '核对构建方式', kernel: server.kernel,
    store: server.store, bootstrap: server.bootstrap, approvalBroker: server.approvalBroker,
    hooks: server.runtimeHooks, signal: AbortSignal.timeout(10000), emit() {}, maxVerificationAttempts: 1,
    verifiers: [{ id: 'verify', kind: 'custom', name: '核对', run: async () => ({ passed, summary: '核对' }) }] });
}

it('persists validated privacy patches and stops real distillation across restart while manual edits work', async () => {
  const initial = await privacy();
  expect(initial.settings).toMatchObject({ autoLearnPaused: false, isolatedProjectIds: [] });
  for (const patch of [{ autoLearnPaused: 1 }, { autoLearnPaused: 'false' }, { isolatedProjectIds: 'wrong' },
    { autoLearnPaused: true, isolatedProjectIds: ['p', null] }, { updatedAt: 'forged' }])
    await api('/memory/privacy', 'PUT', patch, 400);
  expect(await privacy()).toEqual(initial);
  const { projectId } = resolveProjectIdentity(session.workspaceDir);
  await privacy({ isolatedProjectIds: ['unrelated'] });
  const paused = await privacy({ autoLearnPaused: true });
  expect(paused.settings).toMatchObject({ autoLearnPaused: true, isolatedProjectIds: ['unrelated'] });
  await server.shutdown();
  await open();
  expect(await privacy()).toEqual(paused);
  const { memory } = await create({ title: 'manual' });
  await api('/memory/' + memory.id, 'PATCH', { content: 'updated' });
  const read = { mode: 'read', query: '', ids: [memory.id] };
  expect((await turn([read])).run?.status).toBe('completed');
  await server.shutdown();
  await open();
  expect(server.store.memory.inbox()).toEqual([]);
  await privacy({ autoLearnPaused: false, isolatedProjectIds: [projectId] });
  expect((await turn([read])).run?.status).toBe('completed');
  // Shutdown drains the queue, so the absence of proposals does not depend on a timer.
  await server.shutdown();
  await open();
  expect(server.store.memory.get(memory.id)).toMatchObject({ content: 'updated', usedCount: 2 });
  expect(server.store.memory.inbox()).toEqual([]);
  await privacy({ isolatedProjectIds: [] });
  const run = await turn([read]);
  await vi.waitFor(() => expect(server.store.memory.inbox()).toContainEqual(
    expect.objectContaining({ kind: 'wiki_note', sourceRunId: run.run!.id })));
});

it('rejects a privacy write that did not survive readback and rolls back the entire patch', async () => {
  const before = await privacy();
  const db = server.store.getRawDb();
  db.exec(`CREATE TRIGGER change_privacy AFTER UPDATE ON memory_settings WHEN new.updated_at <> 'changed'
    BEGIN UPDATE memory_settings SET updated_at='changed' WHERE key=new.key; END`);
  try {
    expect(() => server.store.memory.updatePrivacySettings({ autoLearnPaused: true })).toThrow('校验失败');
    expect(await privacy()).toEqual(before);
  } finally {
    db.exec('DROP TRIGGER change_privacy');
  }
});

it('rolls back ignored deletes and revokes only one session including accepted and pending proposals', async () => {
  const store = server.store.memory;
  const identity = resolveProjectIdentity(session.workspaceDir);
  const other = await createSession(session.workspaceDir);
  const proposal = (id: string, sourceSessionId: string) => store.propose({
    id, sourceSessionId, kind: 'wiki_note', workspaceHash: identity.workspaceId,
    confidence: 0.9, summary: id, title: id, payload: { ...identity, content: id },
  });
  const accept = async (item: EvolutionInboxItem) => {
    const result = await api<{ item: EvolutionInboxItem }>('/evolution/inbox/' + item.id + '/decision',
      'POST', { action: 'accept' });
    return String(result.item.payload.memoryId);
  };
  const manual = (await create({ scope: 'session' })).memory;
  const retained = await accept(proposal('retained', other.id));
  const id = await accept(proposal('revocable', session.id));
  const archived = await accept(proposal('oldmemo', session.id));
  await api('/memory/' + archived, 'PATCH', { status: 'archived' });
  proposal('pending', session.id);
  store.link({ fromId: retained, toId: id, relation: 'related', createdAt: new Date().toISOString() });
  const db = server.store.getRawDb();
  const search = () => store.recall({ query: 'revocable' }, identity).items.map(m => m.id);
  db.exec(`CREATE TRIGGER ignore_delete BEFORE DELETE ON evolution_inbox
    WHEN old.id='pending' BEGIN SELECT RAISE(IGNORE); END`);
  try {
    expect(() => store.revokeSessionDerived(session.id)).toThrow();
    expect(search()).toEqual([id, retained]);
    expect(store.history(archived)).toHaveLength(2);
    expect(store.inbox()).toHaveLength(4);
  } finally {
    db.exec('DROP TRIGGER ignore_delete');
  }
  const url = '/memory/revoke-session/' + session.id;
  expect(await api(url, 'POST')).toEqual({ ok: true, deletedMemories: 2, deletedInbox: 3 });
  expect(await api(url, 'POST')).toEqual({ ok: true, deletedMemories: 0, deletedInbox: 0 });
  expect(search()).toEqual([]);
  for (const table of ['memories', 'memory_versions', 'memory_fts', 'memory_links', 'evolution_inbox']) {
    const data = JSON.stringify(db.prepare('SELECT * FROM ' + table).all());
    for (const value of [id, archived, 'revocable', 'oldmemo']) expect(data).not.toContain(value);
  }
  expect(store.inbox().map(i => i.id)).toEqual(['retained']);
  expect(store.get(retained)?.sourceSessionId).toBe(other.id);
  expect(store.get(manual.id)).toEqual(manual);
});

it('cancels outstanding distillation writes when a session is revoked', async () => {
  const store = server.store.memory;
  const { workspaceId, projectId } = resolveProjectIdentity(session.workspaceDir);
  const job = store.trackDistillation('pendingrun', session.id, projectId);
  await api('/memory/revoke-session/' + session.id, 'POST');
  expect(() => store.propose({ id: 'late', sourceSessionId: session.id, sourceRunId: 'pendingrun',
    workspaceHash: workspaceId, confidence: 1, kind: 'wiki_note', summary: 'late', title: 'late', payload: {} }))
    .toThrow();
  job.release();
  expect(store.inbox()).toEqual([]);
});

it('only flags effective facts in the same scope, without blocking or superseding the write', async () => {
  const fact = { subject: 'server', predicate: 'framework' };
  const first = await create({ ...fact, content: 'Express' });
  expect(first).not.toHaveProperty('conflicts');
  for (const fields of [{ status: 'archived' }, { enabled: false }, { validFrom: '2100-01-01' },
    { scope: 'workspace' }, { predicate: 'language' }, { sessionId: (await createSession(path.join(root, 'other'))).id }])
    expect(await create({ ...fact, ...fields })).not.toHaveProperty('conflicts');
  const second = await create({ ...fact, content: 'Hono' });
  expect(second.conflicts).toEqual([first.memory]);
  expect(server.store.memory.get(second.memory.id)?.content).toBe('Hono');
  expect(server.store.memory.get(first.memory.id)?.status).toBe('active');
  const local = await create({ ...fact, scope: 'session' });
  const other = await createSession(session.workspaceDir);
  expect(await create({ ...fact, scope: 'session', sessionId: other.id })).not.toHaveProperty('conflicts');
  expect((await create({ ...fact, scope: 'session' })).conflicts).toEqual([local.memory]);
});

it('credits only actual reads once per successful run independently of search, use and failed verification', async () => {
  const { memory } = await create({ title: 'compiler' });
  const index = (await create({ title: 'bundler' })).memory;
  const read = { mode: 'read', query: '', ids: [memory.id, index.id], limit: 1 };
  const result = await turn([{ query: 'bundler' }, read, read]);
  expect(result.verification?.status).toBe('passed');
  expect(result.run?.status).toBe('completed');
  const store = server.store.memory;
  expect(store.get(memory.id)).toMatchObject({ retrievedCount: 0, usedCount: 2, verifiedSuccessCount: 1 });
  expect(store.get(index.id)).toMatchObject({ retrievedCount: 1, usedCount: 0, verifiedSuccessCount: 0 });
  expect((await turn([read], false)).verification?.status).toBe('failed');
  expect(store.get(memory.id)).toMatchObject({ usedCount: 3, verifiedSuccessCount: 1 });
  store.recordVerifiedSuccess([memory.id, memory.id]);
  await server.shutdown();
  await open();
  expect(server.store.memory.get(memory.id)).toMatchObject({
    retrievedCount: 0, usedCount: 3, verifiedSuccessCount: 2, hits: 3,
  });
});

it('exports one redacted, scoped snapshot of current facts without affecting usage counts', async () => {
  const { memory } = await create({ title: '构建 token=title-credential',
    content: 'Bearer secret-xyz\nAuthorization: Basic basic-credential\nCookie: sid=cookie-credential\n缓存' });
  await create({ scope: 'user', kind: 'preference', title: '语言', content: '中文' });
  await create({ scope: 'workspace', kind: 'decision', content: '![image](https://example.org)' });
  await create({ scope: 'session', content: 'private-session' });
  for (const fields of [{ enabled: false }, { status: 'candidate' }, { status: 'archived' },
    { validFrom: '2100-01-01' }, { validFrom: '2000-01-01', validTo: '2001-01-01' },
    { sessionId: (await createSession(path.join(root, 'other'))).id }])
    await create({ content: 'hidden', ...fields });
  const snapshot = await api<{ markdown: string; count: number; exportedAt: string }>(
    '/memory/export?workspaceDir=' + encodeURIComponent(session.workspaceDir));
  expect(snapshot.count).toBe(3);
  expect(Date.parse(snapshot.exportedAt)).toBeGreaterThan(0);
  expect(snapshot.markdown).toEqual(server.store.memory.exportMarkdown(resolveProjectIdentity(session.workspaceDir)));
  for (const text of ['## 用户偏好', '### 偏好', '中文', '## 项目事实', '### 事实', '## 工作区', '### 决策',
    'Bearer [redacted]', '缓存', '    ![image]']) expect(snapshot.markdown).toContain(text);
  expect(snapshot.markdown).not.toMatch(/credential|secret-xyz|private-session|hidden/);
  expect(server.store.memory.exportMarkdown()).toContain('## 会话');
  expect(server.store.memory.get(memory.id)).toEqual(memory);
});
