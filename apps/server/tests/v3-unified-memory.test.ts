import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { memoryQueryTerms, redactMemory } from '@harness/wiki';
import { MockModelClient, type CompletionResponse } from '@harness/provider';
import { createInitialTaskState, type ContextCompactorService } from '@harness/runtime';
import { runRealAgentTurn, type PromptContributor } from '../src/agent-runner.js';
import { HarnessServerApp } from '../src/app.js';
import { compactSessionContext } from '../src/compaction.js';
import type { WikiLookup } from '../src/plugins/domain-wiki.js';
import type { ChatSession } from '../src/store.js';
import type { StoredMemory } from '../src/store-memory.js';

let root: string;
let server: HarnessServerApp;
let session: ChatSession;

async function open() {
  server = new HarnessServerApp({ dataDir: path.join(root, 'data'), runtimeId: 'r4', runtimeName: 'test',
    runtimeKind: 'local', masterSecret: 'r4-test-only' });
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

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'unified-memory-'));
  await open();
  session = (await api<{ session: ChatSession }>('/sessions', 'POST', { workspaceDir: path.join(root, 'ws') })).session;
});

afterEach(async () => {
  vi.restoreAllMocks();
  await server.shutdown();
  await fs.rm(root, { recursive: true, force: true, maxRetries: 3 });
});

function response(toolCalls: CompletionResponse['toolCalls'] = []): CompletionResponse {
  return { model: 'mock', content: toolCalls.length ? '' : '摘要', latencyMs: 1, toolCalls,
    finishReason: toolCalls.length ? 'tool_calls' : 'stop',
    usage: { promptTokens: 20, completionTokens: 10, totalTokens: 30, cachedPromptTokens: 0 } };
}

async function turn(...calls: { name: string; arguments: Record<string, unknown> }[]) {
  const modelClient = new MockModelClient((_, i) => response(calls[i] ? [{ id: 'call_' + i, ...calls[i] }] : []));
  const message = await runRealAgentTurn({ modelClient, userContent: '核对流程', kernel: server.kernel,
    session: server.store.getSession(session.id)!, store: server.store, bootstrap: server.bootstrap,
    approvalBroker: server.approvalBroker, hooks: server.runtimeHooks, signal: AbortSignal.timeout(15000), emit() {} });
  expect(message.run?.status).toBe('completed');
  return message.toolCalls.map(t => t.output);
}

const search = (query: string) => ({ name: 'recall_memory', arguments: { query } });
const read = (id: string) => ({ name: 'recall_memory', arguments: { mode: 'read', query: '', ids: [id] } });
const list = async (suffix = '') => (await api<{ memories: StoredMemory[] }>('/memory' + suffix)).memories;

it('imports enabled and archived notes once, redacts every index and recalls Chinese SOPs after restart', async () => {
  await api('/notes', 'POST', { title: '发布 token=titlecredential', content: '清理缓存 Bearer bodycredential',
    tags: ['流程', 'password=tagcredential'], id: 'release' });
  await api('/notes', 'POST', { title: '退役', content: '旧版指令', enabled: false, id: 'old' });
  expect(await api('/memory/migrate-legacy-notes', 'POST')).toEqual({ ok: true, migrated: 2, skipped: 0 });
  const cards = await list('?includeLegacyNotes=1');
  expect(cards).toHaveLength(2);
  const sop = cards.find(m => m.sourceRunId === 'legacy_note:release')!;
  expect(sop).toMatchObject({ scope: 'user', kind: 'sop', pinned: false, enabled: true, status: 'active',
    content: '清理缓存 Bearer [redacted]', tags: ['流程', 'password=[redacted]'] });
  expect(cards.find(m => m.sourceRunId === 'legacy_note:old')).toMatchObject({ enabled: false, status: 'archived' });
  await server.shutdown();
  await open();
  expect(await api('/memory/migrate-legacy-notes', 'POST')).toEqual({ ok: true, migrated: 0, skipped: 2 });
  expect(server.store.memory.history(sop.id)).toEqual([sop]);
  const db = server.store.getRawDb();
  for (const table of ['memories', 'memory_versions', 'memory_fts'])
    expect(JSON.stringify(db.prepare('SELECT * FROM ' + table).all())).not.toContain('credential');
  expect(db.prepare("SELECT memory_id FROM memory_fts WHERE memory_fts MATCH '缓存'").all())
    .toEqual([{ memory_id: sop.id }]);
  expect(await turn(search('缓存'), read(sop.id), search('退役'))).toMatchObject([
    { mode: 'search', items: [{ id: sop.id, kind: 'sop' }] },
    { mode: 'read', items: [{ id: sop.id, content: sop.content, usedCount: 1 }] },
    { zeroRecall: true, items: [] },
  ]);
  const lookup = server.kernel.services.require<WikiLookup>('wiki.lookup');
  await api('/memory/' + sop.id, 'PATCH', { content: '新的发布规程' });
  expect(await lookup('发布', [], false)).toMatchObject([{ content: '新的发布规程' }]);
  await api('/memory/' + sop.id, 'PATCH', { status: 'archived' });
  expect(await lookup('发布', [], false)).toEqual([]);
});

it('rolls the entire import back on a failed version write and retries on first listing', async () => {
  for (const id of ['one', 'two']) await api('/notes', 'POST', { id, title: id, content: '部署流程' });
  const db = server.store.getRawDb();
  db.exec(`CREATE TRIGGER reject_second BEFORE INSERT ON memory_versions
    WHEN (SELECT count(*) FROM memories)=2 BEGIN SELECT RAISE(IGNORE); END`);
  expect(() => server.store.memory.migrateLegacyNotes(server.store.listNotes())).toThrow('版本校验失败');
  for (const table of ['memories', 'memory_versions', 'memory_fts'])
    expect(db.prepare('SELECT * FROM ' + table).all()).toEqual([]);
  db.exec('DROP TRIGGER reject_second');
  const cards = await list();
  expect(cards).toHaveLength(2);
  await api('/memory/' + cards[0].id + '?hard=1', 'DELETE');
  await server.shutdown();
  await open();
  expect(await list()).toEqual([cards[1]]);
});

it('bridges one recovery into a project pitfall, with atomic approval, legacy edits and deletion', async () => {
  await fs.writeFile(path.join(session.workspaceDir, 'ok.txt'), 'ok');
  const recover = () => turn({ name: 'read_file', arguments: { path: 'missing.txt' } },
    { name: 'read_file', arguments: { path: 'ok.txt' } });
  await recover();
  await recover();
  const [card] = server.store.evolution.listImmunityCards();
  expect(card).toMatchObject({ status: 'candidate', confirmations: 2 });
  const pitfalls = async () => (await list()).filter(m => m.kind === 'pitfall');
  const [pitfall] = await pitfalls();
  expect(pitfall).toMatchObject({ status: 'candidate', scope: 'project', projectId: card.workspaceHash,
    tags: ['pitfall', 'read_file'], sourceSessionId: session.id });
  expect(await turn(read(pitfall.id))).toMatchObject([{ items: [] }]);
  await api('/memory/' + pitfall.id, 'PATCH', { enabled: true, status: 'active' }, 409);
  const decide = (status: number) => api('/evolution/inbox/' + card.id + '/decision', 'POST',
    { action: 'accept', editedContent: '检查路径层级再读取' }, status);
  const db = server.store.getRawDb();
  db.exec(`CREATE TRIGGER reject_pitfall BEFORE UPDATE ON memories
    WHEN new.kind='pitfall' BEGIN SELECT RAISE(ABORT,'failed write'); END`);
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  await decide(500);
  log.mockRestore();
  expect(server.store.memory.item(card.id)?.status).toBe('pending');
  expect(server.store.evolution.getImmunityCard(card.id)?.status).toBe('candidate');
  expect(await pitfalls()).toEqual([pitfall]);
  db.exec('DROP TRIGGER reject_pitfall');
  expect(await decide(200)).toMatchObject({ item: { status: 'accepted', payload: { memoryId: pitfall.id } } });
  expect(await pitfalls()).toMatchObject([{ id: pitfall.id, status: 'active' }]);
  expect(server.store.memory.recall({ query: '层级' }, { projectId: 'other' }).items).toEqual([]);
  expect(await turn(search('层级'), read(pitfall.id))).toMatchObject([
    { items: [{ id: pitfall.id, kind: 'pitfall' }] }, { items: [{ content: '检查路径层级再读取' }] },
  ]);
  await api('/immunity/' + card.id, 'PATCH', { recommendedFix: '先核对目录' });
  await server.shutdown();
  await open();
  expect(await turn(search('目录'), search('层级'))).toMatchObject([{ items: [{ id: pitfall.id }] }, { items: [] }]);
  await api('/immunity/' + card.id, 'DELETE');
  expect(await pitfalls()).toEqual([]);
  expect(server.store.memory.history(pitfall.id)).toEqual([]);
});

it('revokes the source card, pending review and FTS entry together', async () => {
  await fs.writeFile(path.join(session.workspaceDir, 'ok.txt'), 'ok');
  await turn({ name: 'read_file', arguments: { path: 'missing.txt' } },
    { name: 'read_file', arguments: { path: 'ok.txt' } });
  const [card] = server.store.evolution.listImmunityCards();
  const pitfall = (await list()).find(m => m.kind === 'pitfall')!;
  await api('/memory/revoke-session/' + session.id, 'POST');
  expect(server.store.evolution.getImmunityCard(card.id)).toBeUndefined();
  expect(server.store.memory.item(card.id)).toBeUndefined();
  expect(server.store.memory.get(pitfall.id)).toBeUndefined();
  expect(server.store.getRawDb().prepare('SELECT 1 FROM memory_fts WHERE memory_id=?').get(pitfall.id)).toBeUndefined();
});

const state = { ...createInitialTaskState('修复构建'), completedSteps: ['过时', '查日志', '改配置', '跑测试'],
  activeFiles: ['old', 'a', 'b', 'c', 'd', 'e', 'f', 'a'], activatedTools: ['git_diff', 'run_tests'],
  nextAction: '核对产物' };
const block = '[工作现场回填]\n目标：修复构建\n已完成：过时、查日志、改配置、跑测试\n下一步：核对产物' +
  '\n活跃文件：old、a、b、c、d、e、f\n已激活工具：git_diff、run_tests';

it.each(['model', 'local', 'fallback'])('rehydrates the stored and live %s summaries and counts the block', async method => {
  const service = server.kernel.services.require<ContextCompactorService>('context.compactor');
  const modelClient = new MockModelClient(() => {
    if (method !== 'model') throw new Error('model unavailable');
    return response();
  });
  const complete = vi.spyOn(modelClient, 'complete');
  const messages = [{ role: 'system', content: 'prefix' }, { role: 'user', content: 'early' },
    { role: 'assistant', content: 'tail' }] as const;
  const request = { messages: [...messages], taskState: state, contextWindow: 8192, keepRecentCount: 1,
    force: true, localOnly: method === 'local', modelClient };
  const result = await service.compact(request);
  expect(result.method).toBe(method);
  expect(complete).toHaveBeenCalledTimes(method === 'local' ? 0 : 1);
  expect(result.summary?.endsWith(block)).toBe(true);
  expect(result.messages[1].content.endsWith(block)).toBe(true);
  expect(result.messages[0]).toEqual(messages[0]);
  expect(result.messages[2]).toEqual(messages[2]);
  expect(result.afterTokens).toBe(service.estimate(result.messages));
  if (method === 'local') {
    const again = await service.compact({ ...request, priorSummary: result.summary,
      taskState: { ...state, activeFiles: ['updated.ts'] } });
    expect(again.summary?.match(/\[工作现场回填\]/g)).toHaveLength(1);
    expect(again.summary).toContain('活跃文件：updated.ts');
    expect(again.summary).not.toContain('活跃文件：old');
  }
  const longGoal = '目标'.repeat(500);
  const long = await service.compact({ ...request, taskState: { ...state, goal: longGoal } });
  const suffix = long.summary!.slice(long.summary!.lastIndexOf('[工作现场回填]'));
  // Zero arbitrary 400-char cap: preserves full goal AND active fields verbatim!
  expect(suffix).toContain(longGoal);
  expect(suffix).toContain(block.slice(block.indexOf('下一步')));
});

it('persists the local block across restart and declares the intended exposure on both capabilities', async () => {
  const tools = server.kernel.listActiveCapabilities();
  expect(tools.find(t => t.name === 'recall_memory')?.exposure).toBe('deferred');
  expect(tools.find(t => t.name === 'compact_context')?.exposure).toBe('deferred');
  server.store.saveMessage({ id: 'old', role: 'user', sessionId: session.id, content: '历史', toolCalls: [],
    createdAt: new Date().toISOString() });
  const result = await compactSessionContext({ session, store: server.store, keepRecentCount: 0,
    messages: server.store.listMessages(session.id), service: server.kernel.services.require('context.compactor'),
    modelClient: new MockModelClient(() => response()), localOnly: true, taskState: state });
  expect(result.compacted).toBe(true);
  await server.shutdown();
  await open();
  expect(server.store.getSession(session.id)?.compactedSummary?.endsWith(block)).toBe(true);
});

it('keeps technical prose and redacts assignments, bearer credentials and standalone keys', () => {
  const prose = 'keep token budget under limit, password hashing, secret vault';
  expect(redactMemory(prose)).toBe(prose);
  expect(redactMemory('api_key=sk-1234567890abcdef')).toBe('api_key=[redacted]');
  expect(redactMemory('tool --token privateValue --password "two words" --verbose'))
    .toBe('tool --token [redacted] --password "[redacted]" --verbose');
  expect(redactMemory('ghp_1234567890abcdef Bearer abc.def')).toBe('[redacted] Bearer [redacted]');
  expect(memoryQueryTerms('readCache snake_case kebab-case')).toEqual(expect.arrayContaining(['cache', 'case', 'kebab']));
});

it('finds a late term and independent semantic matches, and honors the requested result count', async () => {
  const m = server.store.memory;
  const title = 'allocation '.repeat(12).trim();
  const subject = 'subject '.repeat(12).trim();
  const semantic = m.create({ scope: 'user', title: 'eviction', content: 'remove old objects' });
  const cards = Array.from({ length: 20 }, () => m.create({ scope: 'user', title, subject, content: 'pageCache' }));
  const query = Array.from({ length: 80 }, (_, i) => 'unrelated' + i).join(' ') + ' cache';
  const result = m.recall({ query, limit: 20 });
  expect(result.items).toHaveLength(20);
  expect(result.items[0]).toMatchObject({ title, subject });
  for (const card of cards) expect(m.get(card.id)?.retrievedCount).toBe(1);
  const dense = await m.recallWithProvider({ query: 'How should I free space?' }, {}, async text =>
    text.includes('allocation') ? [0, 1] : [1, 0]);
  expect(dense.items.map(item => item.id)).toEqual([semantic.id]);
  expect(m.get(semantic.id)?.retrievedCount).toBe(1);
});

it('list only projects decay, maintenance persists it across restart', async () => {
  const m = server.store.memory;
  const proposal = m.propose({ id: 'decay', kind: 'memory', workspaceHash: 'w', title: 'age',
    confidence: 1, summary: 'age', payload: {} });
  const card = m.create({ scope: 'user', title: 'age', content: 'age' }, proposal);
  const now = Date.parse(card.updatedAt) + 31 * 86_400_000;
  const changes = () => m.db.prepare('SELECT total_changes() AS n').get()?.n;
  const before = changes();
  expect(m.list(undefined, undefined, now)).toMatchObject([{ enabled: false, staleReason: 'idle' }]);
  expect(changes()).toBe(before);
  expect(m.get(card.id)?.enabled).toBe(true);
  m.maintain(now);
  await server.shutdown();
  await open();
  expect(server.store.memory.get(card.id)).toMatchObject({ enabled: false, staleReason: 'idle' });
});

it('indexes long notes once per version and invalidates edits', async () => {
  const content = 'guide '.repeat(700) + 'xylophone';
  await api('/notes', 'POST', { title: 'notes', content, id: 'long' });
  const lookup = server.kernel.services.require<WikiLookup>('wiki.lookup');
  const builds = vi.spyOn(server.store.memory, 'wikiNotes');
  for (const query of ['notes', 'xylophone'])
    expect((await lookup(query, [], false))[0].content).toBe(content);
  expect(builds).toHaveBeenCalledOnce();
  await api('/notes', 'POST', { title: 'notes', content: 'zebra', id: 'long' });
  expect(await lookup('xylophone', [], false)).toEqual([]);
  expect((await lookup('zebra', [], false))[0].content).toBe('zebra');
});

it('unions local vector-only candidates and purges their postings', () => {
  const m = server.store.memory;
  const card = m.create({ scope: 'user', title: 'Object', content: 'cache_key' });
  for (const query of ['cacheKey', 'cache-key'])
    expect(m.recall({ query, hybrid: false }).items).toMatchObject([{ id: card.id }]);
  expect(m.recall({ query: 'cachekey', hybrid: false }).items).toEqual([]);
  expect(m.recall({ query: 'cachekey' }).items).toMatchObject([{ id: card.id }]);
  m.delete(card.id);
  expect(m.db.prepare('SELECT term FROM memory_features WHERE memory_id=?').all(card.id)).toEqual([]);
});

it('reports every oversized pinned card and keeps its full text available by ID', async () => {
  const m = server.store.memory;
  const cards = ['a', 'b'].map(title => m.create({ scope: 'user', kind: 'decision', pinned: true,
    title, content: title.repeat(3000) }));
  const prompt = server.kernel.services.require<PromptContributor>('prompt.contributor.memory');
  expect(await prompt({ session, userContent: '', isRemote: false })).toBeUndefined();
  const ids = cards.map(card => card.id).sort();
  expect(server.kernel.events.getTaskEvents(session.id)).toContainEqual(expect.objectContaining({
    kind: 'run.guidance', payload: expect.objectContaining({ reason: 'pinned_memory_overflow', ids }),
  }));
  expect(m.recall({ mode: 'read', query: '', ids }).items).toMatchObject(
    ids.map(id => ({ id, content: cards.find(card => card.id === id)!.content })));
});

it('records the actual changed command and only matches its precise failed invocation', async () => {
  const hooks = server.runtimeHooks;
  const ctx = { sessionId: session.id, runId: 'immunity-test', workspaceDir: session.workspaceDir, stepIndex: 1 };
  const failed = 'npm run test -- --wrong';
  const fixed = 'npm run test -- --correct';
  const command = (value: string) => ({ name: 'run_command', id: value, arguments: { command: value } });
  await hooks.emit('afterToolCall', { ...ctx, toolCall: command(failed), durationMs: 1, ok: false, error: 'bad flag' });
  await hooks.emit('afterToolCall', { ...ctx, toolCall: command(fixed), durationMs: 1, ok: true });
  await hooks.emit('onRunEnd', { ...ctx, status: 'completed' });
  const [card] = server.store.evolution.listImmunityCards();
  expect(card).toMatchObject({ commandPrefix: failed, recommendedFix: fixed });
  await api('/evolution/inbox/' + card.id + '/decision', 'POST', { action: 'accept' });
  expect(server.store.evolution.getImmunityCard(card.id)?.status).toBe('active');
  const db = server.store.getRawDb();
  const before = db.prepare('SELECT total_changes() AS n').get()?.n;
  await hooks.runBeforeToolCall({ ...ctx, toolCall: command('npm run build') });
  await hooks.runBeforeToolCall({ ...ctx, toolCall: command(failed) });
  expect(db.prepare('SELECT total_changes() AS n').get()?.n).toBe(before);
  await hooks.emit('afterToolCall', { ...ctx, toolCall: command(failed), durationMs: 1, ok: true });
  expect(server.store.evolution.getImmunityCard(card.id)?.hits).toBe(1);
});
