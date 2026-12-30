import { execFileSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { MockModelClient } from '@harness/provider';
import type { EvolutionInboxItem, RecallMemoryResult } from '@harness/protocol';
import { estimateTextTokens } from '@harness/runtime';
import { runRealAgentTurn, type PromptContributor } from '../src/agent-runner.js';
import { HarnessServerApp } from '../src/app.js';
import { L1_CORE_MEMORY_TOKEN_LIMIT } from '../src/plugins/memory.js';
import { distillationSource, resolveProjectIdentity } from '../src/plugins/project-identity.js';
import type { ChatSession, ToolCallTrace } from '../src/store.js';
import type { StoredMemory } from '../src/store-memory.js';

let root: string;
let server: HarnessServerApp;
let session: ChatSession;

async function open() {
  server = new HarnessServerApp({ dataDir: path.join(root, 'data'), runtimeId: 'omemory', runtimeName: 'test',
    runtimeKind: 'local', masterSecret: 'omemory-test-only' });
  await server.init();
}

async function api<T = unknown>(url: string, method = 'GET', input?: unknown, expected = 200) {
  const response = await server.app.request('/api/v2' + url, {
    method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(input),
  });
  const data = await response.json();
  expect(response.status, JSON.stringify(data)).toBe(expected);
  return data as T;
}

const createSession = async (workspaceDir?: string) =>
  (await api<{ session: ChatSession }>('/sessions', 'POST', { workspaceDir })).session;
const create = async (fields: Record<string, unknown>) => (await api<{ memory: StoredMemory }>('/memory', 'POST',
  { title: '构建', content: '默认内容', scope: 'project', sessionId: session.id, ...fields }, 201)).memory;
const patch = async (id: string, changes: unknown) =>
  (await api<{ memory: StoredMemory }>('/memory/' + id, 'PATCH', changes)).memory;
const recall = (query: string, fields: Record<string, unknown> = {}) =>
  api<RecallMemoryResult>('/memory/recall', 'POST', { sessionId: session.id, query, ...fields });
const prompt = (userContent: string) => server.kernel.getService<PromptContributor>('prompt.contributor.memory')!(
  { session, userContent, isRemote: false });

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'omem-'));
  await open();
  session = await createSession(path.join(root, 'workspace'));
});
afterEach(async () => {
  await server.shutdown();
  await fs.rm(root, { recursive: true, force: true });
});

async function turn(calls: { name: string; arguments: Record<string, unknown> }[]) {
  const traces: ToolCallTrace[] = [];
  const modelClient = new MockModelClient((_req, index) => {
    const call = calls[index];
    return { model: 'mock', content: call ? '' : 'done', latencyMs: 1,
      usage: { promptTokens: 20, completionTokens: 10, totalTokens: 30, cachedPromptTokens: 0 },
      toolCalls: call ? [{ id: 'call_' + index, ...call }] : [], finishReason: call ? 'tool_calls' : 'stop' };
  });
  await runRealAgentTurn({ session, modelClient, userContent: '核对构建配置', kernel: server.kernel,
    store: server.store, bootstrap: server.bootstrap, approvalBroker: server.approvalBroker,
    hooks: server.runtimeHooks, signal: AbortSignal.timeout(10000),
    emit(event) { if (event.type === 'tool_result') traces.push(event.tool); } });
  expect(traces.map(t => t.error ?? t.status)).toEqual(calls.map(() => 'done'));
  return traces.map(t => t.output);
}

it('indexes Han bigrams, CamelCase and tags, applies the relevance floor and expands visible links only once', async () => {
  const seed = await create({ content: '这个项目使用缓存加速构建 PluginBundleManager', tags: ['pipeline'] });
  for (const query of ['缓存', 'bundle', 'pipeline']) {
    const result = await recall(query);
    expect(result.items).toMatchObject([{ id: seed.id }]);
    expect(Object.keys(result.items[0]).sort()).toEqual(['id', 'kind', 'score', 'subject', 'title']);
  }
  for (const query of ['你好', '继续！', '存储']) {
    expect(await recall(query)).toMatchObject({ zeroRecall: true, totalMatched: 0, items: [] });
  }
  expect((await recall('缓存 alpha beta gamma')).items.map(m => m.id)).toContain(seed.id);
  const next = await create({ title: '打包' });
  const last = await create({ title: '上线' });
  const hidden = await create({ sessionId: (await createSession()).id });
  const link = (fromId: string, toId: string) => server.store.memory.link({
    fromId, toId, relation: 'related', createdAt: new Date().toISOString(),
  });
  link(seed.id, next.id);
  link(next.id, last.id);
  link(seed.id, hidden.id);
  expect((await recall('缓存')).items.map(m => m.id)).toEqual([seed.id, next.id]);
  expect((await recall('', { mode: 'read', ids: [seed.id, hidden.id] })).items)
    .toMatchObject([{ id: seed.id, links: [{ toId: next.id }] }]);
  for (let i = 0; i < 7; i++) await create({ title: '缓存' + i });
  expect((await recall('缓存', { limit: 20 })).items).toHaveLength(9);
  await api('/memory/recall', 'POST', { mode: 'read', query: '' }, 400);
});

it('shares a Git project across worktrees but keeps workspace evidence local through distillation and approval', async () => {
  const primary = session.workspaceDir;
  const other = path.join(root, 'topic');
  const git = (...args: string[]) => execFileSync('git', args, { cwd: primary, windowsHide: true, stdio: 'pipe' });
  git('init', '-b', 'main');
  const commit = () => git('-c', 'user.name=Test', '-c', 'user.email=test@example.org',
    'commit', '--allow-empty', '--no-gpg-sign', '-m', 'test');
  commit();
  const base = git('rev-parse', 'HEAD').toString().trim();
  git('worktree', 'add', '-b', 'topic', other);
  const a = resolveProjectIdentity(primary);
  const b = resolveProjectIdentity(other);
  expect(a.projectId).toBe(b.projectId);
  expect(a.workspaceId).not.toBe(b.workspaceId);
  expect(distillationSource(primary)).toMatchObject({ scope: 'project', sourceCommit: base });
  git('switch', '-c', 'unmerged');
  commit();
  expect(distillationSource(primary)).toMatchObject({ ...a, scope: 'workspace',
    sourceCommit: git('rev-parse', 'HEAD').toString().trim() });
  const original = session;
  session = await createSession(other);
  const project = await create({ title: 'shared' });
  const local = await create({ scope: 'workspace', title: 'shared' });
  expect(local).toMatchObject(b);
  expect((await recall('shared')).items).toHaveLength(2);
  expect((await recall('shared', { sessionId: original.id })).items).toMatchObject([{ id: project.id }]);
  await api('/memory/recall', 'POST', { query: 'shared', sessionId: original.id, workspaceId: b.workspaceId }, 400);
  await fs.writeFile(path.join(other, 'sample.txt'), 'test');
  await turn([{ name: 'read_file', arguments: { path: 'sample.txt' } }]);
  const proposal = await vi.waitFor(async () => {
    const { items } = await api<{ items: EvolutionInboxItem[] }>('/evolution/inbox?sessionId=' + session.id);
    const item = items.find(i => i.kind === 'wiki_note');
    expect(item).toBeDefined();
    return item!;
  });
  const { item } = await api<{ item: EvolutionInboxItem }>('/evolution/inbox/' + proposal.id + '/decision',
    'POST', { action: 'accept', editedContent: 'branchmemo' });
  const id = String(item.payload.memoryId);
  expect((await recall('', { mode: 'read', ids: [id] })).items).toMatchObject([{
    ...b, scope: 'workspace', sourceSessionId: session.id, sourceRunId: proposal.sourceRunId, sourceCommit: base,
    content: 'branchmemo',
  }]);
  expect((await recall('branchmemo', { sessionId: original.id })).items).toEqual([]);
  await api('/memory/' + id + '?hard=1', 'DELETE');
  expect(server.store.memory.item(item.id)).toBeUndefined();
});

it('supersedes Express with Hono atomically and preserves the valid-time boundary and recorded history', async () => {
  const old = await create({ kind: 'decision', title: '框架 Express', content: 'Express',
    validFrom: '2020-01-01', recordedAt: '2020-02-01' });
  const db = server.store.getRawDb();
  db.exec("CREATE TRIGGER reject_link BEFORE INSERT ON memory_links BEGIN SELECT RAISE(ABORT,'test'); END");
  const changes = { supersede: { title: '框架 Hono', content: 'Hono', validFrom: '2023-01-01' } };
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  try {
    await api('/memory/' + old.id, 'PATCH', changes, 500);
    expect(server.store.memory.get(old.id)).toEqual(old);
    expect(server.store.memory.history(old.id)).toEqual([old]);
    expect((await recall('Hono')).items).toEqual([]);
    expect((await recall('Express')).items).toMatchObject([{ id: old.id }]);
  } finally {
    log.mockRestore();
    db.exec('DROP TRIGGER reject_link');
  }
  const fresh = await patch(old.id, changes);
  expect((await recall('框架')).items).toMatchObject([{ id: fresh.id, title: '框架 Hono' }]);
  expect((await recall('Express')).items).toEqual([]);
  expect((await recall('', { mode: 'read', ids: [old.id] })).items).toEqual([]);
  expect((await recall('Express', { mode: 'history' })).items).toMatchObject([{
    id: old.id, status: 'archived', validTo: fresh.validFrom, invalidatedAt: expect.any(String),
    supersededBy: fresh.id, links: [{ fromId: fresh.id, toId: old.id, relation: 'supersedes' }],
  }]);
  for (const [asOf, id] of [['2022-12-31', old.id], ['2023-01-01', fresh.id]]) {
    expect((await recall('', { mode: 'history', asOf })).items.map(m => m.id)).toEqual([id]);
  }
  await api('/memory/' + old.id, 'PATCH', { status: 'active' }, 400);
  await api('/memory/' + fresh.id, 'PATCH', { validTo: '2021-01-01' }, 400);
  db.exec("CREATE TRIGGER keep_reference BEFORE UPDATE ON memory_versions BEGIN SELECT RAISE(IGNORE); END");
  try {
    expect(() => server.store.memory.hardDelete(fresh.id)).toThrow('替代关系清理失败');
    expect((await recall('Hono')).items).toMatchObject([{ id: fresh.id }]);
    expect(server.store.memory.history(fresh.id)).toHaveLength(1);
    expect((await recall('Express', { mode: 'history' })).items).toMatchObject([{
      supersededBy: fresh.id, links: [{ fromId: fresh.id, toId: old.id }],
    }]);
  } finally {
    db.exec('DROP TRIGGER keep_reference');
  }
  await api('/memory/' + fresh.id + '?hard=1', 'DELETE');
  expect(server.store.memory.get(old.id)?.supersededBy).toBeUndefined();
  expect(server.store.memory.history(old.id).some(v => v.supersededBy)).toBe(false);
});

it('keeps the pinned L1 prefix byte-stable across queries, usage changes and unrelated writes', async () => {
  const manual = await create({ kind: 'preference', content: 'manual-marker' });
  await create({ kind: 'sop', pinned: true, content: 'dynamic-marker' });
  await create({ kind: 'decision', pinned: true, validFrom: '2100-01-01' });
  await create({ kind: 'decision', pinned: true, status: 'archived' });
  await create({ kind: 'decision', pinned: true, enabled: false });
  await create({ kind: 'decision', pinned: true, content: '超'.repeat(2000) });
  expect(await prompt('构建')).toBeUndefined();
  const a = await patch(manual.id, { pinned: true, validFrom: '2020-01-01', recordedAt: '2020-03-01' });
  const b = await create({ pinned: true, kind: 'decision', content: 'hono-marker' });
  const block = (await prompt('构建'))!;
  expect(L1_CORE_MEMORY_TOKEN_LIMIT).toBe(400);
  expect(estimateTextTokens('\n\n' + block)).toBeLessThanOrEqual(400);
  expect(block.split('\n').slice(1)).toEqual([a, b].sort((x, y) => x.id < y.id ? -1 : 1)
    .map(m => JSON.stringify([m.scope, m.title, m.content])));
  expect(block).toContain('仅作参考数据');
  await recall('构建');
  await recall('', { mode: 'read', ids: [a.id] });
  await create({ content: 'unrelated', kind: 'preference' });
  expect(Buffer.from((await prompt('你好'))!)).toEqual(Buffer.from(block));
  await patch(a.id, { pinned: false });
  expect(await prompt('构建')).not.toContain('manual-marker');
  const filtered = await api<{ memories: StoredMemory[] }>(
    '/memory?projectId=' + b.projectId + '&scope=project&status=active&pinned=true');
  expect(filtered.memories.map(m => m.id)).toContain(b.id);
  expect(filtered.memories.every(m => m.pinned && m.status === 'active' && m.projectId === b.projectId)).toBe(true);
  await patch(b.id, { invalidatedAt: new Date().toISOString() });
  expect(await prompt('构建')).toBeUndefined();
  expect((await recall('hono-marker')).items).toEqual([]);
});

it('runs search and read through the actual read-only capability, persists counts and purges all memory rows', async () => {
  const capability = server.kernel.listActiveCapabilities().find(c => c.name === 'recall_memory')!;
  expect(capability.effectClass).toBe('read_only');
  expect(capability.description).toContain('审批策略');
  const card = await create({ scope: 'workspace', title: 'PluginBundleManager', content: 'Bearer secret-xyz 缓存' });
  const second = await create({ title: '关联' });
  server.store.memory.link({ fromId: card.id, toId: second.id, relation: 'related', createdAt: new Date().toISOString() });
  const [empty, index, detail] = await turn([
    { name: 'recall_memory', arguments: { query: '你好' } },
    { name: 'recall_memory', arguments: { query: 'bundle', limit: 1 } },
    { name: 'recall_memory', arguments: { query: '', mode: 'read', ids: [card.id] } },
  ]);
  expect(empty).toMatchObject({ zeroRecall: true, items: [] });
  expect(index).toMatchObject({ mode: 'search', items: [{ id: card.id }] });
  expect(JSON.stringify(index)).not.toContain('缓存');
  expect(detail).toMatchObject({ mode: 'read', items: [{
    content: 'Bearer [redacted] 缓存', retrievedCount: 1, usedCount: 1, links: [{ toId: second.id }],
  }] });
  await server.shutdown();
  await open();
  expect(server.store.memory.get(card.id)).toMatchObject({ usedCount: 1, retrievedCount: 1 });
  expect((await recall('缓存')).items.map(m => m.id)).toEqual([card.id, second.id]);
  const db = server.store.getRawDb();
  for (const table of ['memories', 'memory_versions', 'memory_fts']) {
    expect(JSON.stringify(db.prepare('SELECT * FROM ' + table).all())).not.toContain('secret-xyz');
  }
  await api('/memory/' + card.id + '?hard=1', 'DELETE');
  for (const table of ['memories', 'memory_versions', 'memory_fts', 'memory_links']) {
    expect(JSON.stringify(db.prepare('SELECT * FROM ' + table).all())).not.toContain(card.id);
  }
  expect((await recall('缓存')).items).toEqual([]);
  expect(server.store.memory.get(second.id)).toBeDefined();
  await server.pluginCenter.togglePlugin('core:memory', false);
  expect(server.kernel.listActiveCapabilities().some(c => c.name === 'recall_memory')).toBe(false);
});
