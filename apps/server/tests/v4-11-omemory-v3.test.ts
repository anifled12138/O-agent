import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { DEFAULT_PERMISSION_PROFILE } from '@harness/protocol';
import { selectMemory } from '@harness/wiki';
import { HarnessServerApp } from '../src/app.js';
import { HarnessStore } from '../src/store.js';
import { embedLocal } from '../src/store-memory-hybrid.js';
import { resolveProjectIdentity } from '../src/plugins/project-identity.js';

let root: string;
let store: HarnessStore;
let app: HarnessServerApp | undefined;
const ctx = { projectId: 'alpha', workspaceId: 'main' };
const project = { ...ctx, scope: 'project' } as const;
const db = () => store.getRawDb();
const open = () => new HarnessStore(join(root, 'memory.db'));

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'omemory-v3-'));
  store = open();
});

afterEach(async () => {
  if (app) await app.shutdown();
  app = undefined;
  store.close();
  await rm(root, { recursive: true, force: true, maxRetries: 3 });
});

function expectPurged(id: string) {
  for (const table of ['memory_fts', 'memory_embeddings', 'memory_versions']) {
    expect(db().prepare('SELECT 1 FROM ' + table + ' WHERE memory_id=?').get(id)).toBeUndefined();
  }
  expect(store.memory.get(id)).toBeUndefined();
}

it('retrieves the exact top five for 50 mixed queries over 10,000 disk-backed cards within P95', () => {
  const queries = [
    '缓存淘汰策略', '缓存预热机制', '缓存同步协议', '内存泄漏分析', '并发隔离级别',
    '事务回滚日志', '增量编译流程', '索引重建计划', '依赖注入容器', '构建失败重试',
    'gateway architecture', 'replica architecture', 'stream architecture', 'scheduler architecture',
    'kernel architecture', 'durable workflow', 'distributed tracing', 'worker isolation',
    'schema migration', 'circuit breaker',
    ...['Artifact', 'Bundle', 'Context', 'Delta', 'Event', 'File', 'Graph', 'Hook', 'Index',
      'Job', 'Lease', 'Message', 'Node', 'Object', 'Plugin'].flatMap(name =>
      ['load' + name + 'Registry', 'resolve_' + name.toLowerCase() + '_cache']),
  ];
  expect(queries).toHaveLength(50);
  const targets: string[][] = [];
  const origins = new Map<string, string>();
  store.memory.transaction(() => {
    for (const [topic, query] of queries.entries()) {
      targets.push([]);
      for (let i = 0; i < 200; i++) {
        const target = i >= 195;
        const projectId = i < 100 ? 'beta' : 'alpha';
        const workspaceId = i >= 100 && i < 145 ? 'branch' : 'main';
        const archived = i >= 145 && i < 160;
        const scope = workspaceId === 'branch' || i % 2 ? 'workspace' : 'project';
        const distractor = i >= 160 && !target;
        const card = store.memory.create({
          scope, projectId, workspaceId, status: archived ? 'archived' : 'active',
          title: distractor ? 'Legacy design notes ' + i : query,
          content: distractor ? query + ' integration archive testing fallback deployment dependency audit ' +
            'performance server version compatibility platform protocol ' + i :
            query + ' ' + ['API', 'test', 'design', 'docs', 'runtime'][i % 5],
          tags: [target ? 'current' : 'reference'],
        });
        origins.set(card.id, projectId);
        if (target) targets[topic].push(card.id);
      }
    }
  });
  for (const table of ['memories', 'memory_fts', 'memory_embeddings'])
    expect(db().prepare('SELECT count(*) AS n FROM ' + table).get()?.n).toBe(10000);
  const times: number[] = [];
  let leaked = 0;
  for (const [topic, query] of queries.entries()) {
    const start = performance.now();
    const result = store.memory.recall({ query }, ctx);
    times.push(performance.now() - start);
    const ids = result.items.map(item => item.id);
    leaked += ids.filter(id => origins.get(id) !== ctx.projectId).length;
    expect(ids.sort(), query).toEqual(targets[topic].sort());
  }
  times.sort((a, b) => a - b);
  const percentile = (p: number) => times[Math.ceil(p * times.length) - 1];
  console.info(`O-Memory 10000 cards, 50 queries, P50=${percentile(.5).toFixed(2)}ms P95=${percentile(.95).toFixed(2)}ms leaks=${leaked}`);
  expect(percentile(.95)).toBeLessThanOrEqual(50);
  expect(leaked).toBe(0);
  const id = targets[0][0];
  store.memory.hardDelete(id);
  expectPurged(id);
  store.close();
  store = open();
  expectPurged(id);
  for (const hybrid of [true, false]) {
    expect(store.memory.recall({ query: queries[0], hybrid }, ctx).items.map(item => item.id)).not.toContain(id);
  }
}, 120000);

it('indexes normalized vectors on edit, backfills V2, rolls back failed updates and fences late providers', async () => {
  const vector = embedLocal('PluginBundleManager 缓存预热 resolve_index');
  expect(vector.length).toBe(128);
  expect(Math.hypot(...vector)).toBeCloseTo(1, 6);
  expect(embedLocal('PluginBundleManager 缓存预热 resolve_index')).toEqual(vector);
  const m = store.memory;
  const first = m.create({ ...project, title: 'cache', content: 'staleMarker' });
  const blob = () => db().prepare('SELECT vector_blob FROM memory_embeddings WHERE memory_id=?').get(first.id)?.vector_blob;
  const old = blob();
  db().exec(`CREATE TRIGGER block_vector BEFORE UPDATE ON memory_embeddings BEGIN SELECT RAISE(IGNORE); END`);
  expect(() => m.edit(first, { content: 'newMarker' })).toThrow();
  expect(m.get(first.id)).toEqual(first);
  expect(m.recall({ query: 'newMarker' }, ctx).zeroRecall).toBe(true);
  db().exec('DROP TRIGGER block_vector');
  m.edit(first, { content: 'newMarker Bearer forbiddencredential\nAuthorization: Basic forbiddencredential\nCookie: sid=forbiddencredential' });
  for (const table of ['memories', 'memory_versions', 'memory_fts'])
    expect(JSON.stringify(db().prepare('SELECT * FROM ' + table).all())).not.toContain('forbiddencredential');
  expect(blob()).not.toEqual(old);
  const updated = blob();
  expect(m.recall({ query: 'staleMarker' }, ctx).zeroRecall).toBe(true);
  db().exec('DROP TABLE memory_embeddings; ALTER TABLE memories DROP COLUMN needs_reverification');
  store.close();
  store = open();
  expect(blob()).toEqual(updated);
  const memory = store.memory;
  const search = { query: 'newMarker' };
  expect(memory.recall(search, ctx).items).toMatchObject([{ id: first.id, score: 2 / 61 }]);
  expect(memory.recall({ ...search, hybrid: false }, ctx).items).toMatchObject([{ score: 100 }]);
  expect(() => memory.recall({ ...search, hybrid: 'false' }, ctx)).toThrow();
  const input: string[] = [];
  const result = await memory.recallWithProvider(search, ctx, async text => {
    input.push(text);
    if (input.length === 2) memory.hardDelete(first.id);
    return [0, 1];
  });
  expect(input).toHaveLength(2);
  expect(input.join(' ')).not.toContain('forbiddencredential');
  expect(result.zeroRecall).toBe(true);
  expectPurged(first.id);
});

it('fuses independent BM25 and cosine ranks without sharing provider inputs across projects', async () => {
  const m = store.memory;
  const create = (content: string) => m.create({ ...project, title: 'mesh', content });
  const low = create('short');
  const high = create('two terms');
  const mid = create('three extra terms');
  m.create({ ...project, title: 'mesh', content: 'external', projectId: 'beta' });
  const result = await m.recallWithProvider({ query: 'mesh' }, ctx, async text => {
    expect(text).not.toContain('external');
    if (text.includes('short')) return [-1, 0];
    if (text.includes('three')) return [0, 1];
    return [1, 0];
  });
  expect(result.items).toMatchObject([
    { id: high.id, score: 1 / 62 + 1 / 61 },
    { id: low.id, score: 1 / 61 + 1 / 63 },
    { id: mid.id, score: 1 / 63 + 1 / 62 },
  ]);
});

it('enforces time, project, workspace and session boundaries and revokes both indexes atomically', () => {
  const m = store.memory;
  const now = new Date().toISOString();
  const id = 'session';
  store.saveSession({ id, title: id, workspaceDir: root, providerId: null, model: null, executionNodeId: 'local',
    permissionProfile: DEFAULT_PERMISSION_PROFILE, status: 'idle', planSteps: [], createdAt: now, updatedAt: now });
  const draft = { ...project, title: '你好', content: '继续 deltaMarker' };
  for (const fields of [{ validFrom: '2100-01-01' }, { recordedAt: '2100-01-01' }, { invalidatedAt: now, recordedAt: now },
    { validFrom: '2001-01-01', validTo: '2002-01-01' }, { status: 'candidate' }, { status: 'archived' }] as const)
    m.create({ ...draft, ...fields });
  const local = m.create({ ...draft, scope: 'session', sessionId: id });
  const query = 'deltaMarker';
  for (const context of [ctx, { ...ctx, sessionId: id, projectId: 'beta' }, { ...ctx, sessionId: id, workspaceId: 'branch' }])
    expect(m.recall({ query }, context).zeroRecall).toBe(true);
  const session = { ...ctx, sessionId: id };
  expect(m.recall({ query }, session).items).toMatchObject([{ id: local.id }]);
  for (const input of ['你好', '继续！']) expect(m.recall({ query: input }, session).zeroRecall).toBe(true);
  const rule = { ...draft, scope: 'session', sessionId: id, predicate: 'spec' } as const;
  m.create(rule);
  m.create({ ...rule, content: 'another' });
  expect(m.consolidate(session).conflicts).toBe(1);
  store.deleteSession(id);
  expect(m.inbox()).toEqual([]);
  expectPurged(local.id);
  const proposal = m.propose({ id: 'entry', kind: 'memory', sourceSessionId: id, title: 'learned',
    workspaceHash: 'main', summary: 'entry', confidence: 1, payload: {} });
  const derived = m.create({ ...draft, sourceSessionId: id }, proposal);
  db().exec("CREATE TRIGGER abort_purge BEFORE DELETE ON memory_embeddings BEGIN SELECT RAISE(ABORT,'stop'); END");
  expect(() => m.revokeSessionDerived(id)).toThrow();
  expect(m.recall({ query }, ctx).items).toMatchObject([{ id: derived.id }]);
  db().exec('DROP TRIGGER abort_purge');
  expect(m.revokeSessionDerived(id)).toEqual({ deletedMemories: 1, deletedInbox: 1 });
  expectPurged(derived.id);
  expect(m.recall({ query }, ctx).zeroRecall).toBe(true);
});

it('consolidates once, preserves provenance and counters, and queues contradictions without changing L1', () => {
  const m = store.memory;
  const draft = { ...project, title: 'build', content: 'Run npm test.', sourceRunId: 'original' };
  const keep = m.create(draft);
  const copy = m.create({ ...draft, content: 'Please run npm test!', sourceRunId: 'second' });
  const candidate = m.create({ ...draft, status: 'candidate', sourceRunId: 'third' });
  const foreign = m.create({ ...draft, projectId: 'beta' });
  m.hit([keep.id, copy.id]);
  m.recordVerifiedSuccess([keep.id, copy.id, candidate.id]);
  const rule = { ...project, kind: 'decision', title: 'server', subject: 'server', predicate: 'framework' } as const;
  const pin = m.create({ ...rule, pinned: true, content: 'Use Hono' });
  const different = m.create({ ...rule, status: 'candidate', content: 'Use Express' });
  m.create({ ...rule, scope: 'workspace', content: 'Use Koa' });
  const prefix = () => Buffer.from(selectMemory(m.list(ctx, undefined, Date.now(), true), '', 400, t => t.length).block!);
  const before = prefix();
  db().exec("CREATE TRIGGER block_conflict BEFORE INSERT ON evolution_inbox BEGIN SELECT RAISE(IGNORE); END");
  expect(() => m.consolidate(ctx)).toThrow();
  expect(m.get(copy.id)?.status).toBe('active');
  expect(m.history(keep.id)).toHaveLength(1);
  expect(db().prepare('SELECT * FROM memory_links').all()).toEqual([]);
  db().exec('DROP TRIGGER block_conflict');
  expect(m.consolidate(ctx)).toEqual({ merged: 2, conflicts: 1 });
  expect(m.consolidate(ctx)).toEqual({ merged: 0, conflicts: 0 });
  expect(m.get(keep.id)).toMatchObject({ hits: 2, verifiedSuccessCount: 3, sourceRunId: 'original' });
  for (const card of [copy, candidate]) expect(m.get(card.id)).toMatchObject({
    status: 'archived', supersededBy: keep.id, sourceRunId: card.sourceRunId });
  expect(m.get(foreign.id)).toEqual(foreign);
  expect(m.get(pin.id)).toEqual(pin);
  expect(m.inbox('alpha')).toMatchObject([{ status: 'pending', kind: 'memory',
    payload: { type: 'conflict', memoryId: different.id, conflictsWith: pin.id } }]);
  const read = m.recall({ query: '', mode: 'read', ids: [keep.id] }, ctx);
  expect(read.items).toMatchObject([{ links: expect.arrayContaining([
    expect.objectContaining({ relation: 'derived_from', toId: copy.id }),
    expect.objectContaining({ relation: 'derived_from', toId: candidate.id }),
  ]) }]);
  m.recall({ query: 'server' }, ctx);
  m.recall({ query: '', mode: 'read', ids: [pin.id] }, ctx);
  expect(prefix()).toEqual(before);
  m.hardDelete(pin.id);
  expect(m.inbox()).toEqual([]);
});

it('flags exact file references only on active project facts and rolls back a failed batch', () => {
  const m = store.memory;
  const fact = { ...project, title: 'entry', content: 'See `./src/main.ts:82`' };
  const a = m.create({ ...fact, id: 'a' });
  const b = m.create({ ...fact, id: 'b', content: 'evidence', evidenceFiles: ['lib/old name.ts'] });
  for (const fields of [{ projectId: 'beta' }, { kind: 'decision' }, { status: 'archived' }, { scope: 'workspace' },
    { enabled: false }, { validFrom: '2100-01-01' }, { content: 'src/main.tsx' }, { content: 'other/src/main.ts' }] as const)
    m.create({ ...fact, ...fields });
  const flag = () => m.flagGitDrift('alpha', ['src\\main.ts', './lib/old name.ts']);
  db().exec("CREATE TRIGGER ignore_drift BEFORE UPDATE ON memories WHEN old.id='b' BEGIN SELECT RAISE(IGNORE); END");
  expect(flag).toThrow();
  expect(m.get(a.id)?.needsReverification).toBeFalsy();
  db().exec('DROP TRIGGER ignore_drift');
  expect(flag()).toEqual([a.id, b.id]);
  expect(m.list().filter(card => card.needsReverification)).toHaveLength(2);
  m.edit(a, { title: 'updated' });
  expect(m.get(a.id)?.needsReverification).toBe(true);
  expect(m.recall({ mode: 'read', ids: [b.id], query: '' }, ctx).items).toMatchObject([{ needsReverification: true }]);
});

async function start() {
  app = new HarnessServerApp({ dataDir: join(root, 'data'), runtimeId: 'v4', runtimeKind: 'local',
    runtimeName: 'test', masterSecret: 'memory-test-only', authToken: 'local-only' });
  await app.init();
  return app;
}

function post(path: string, data: unknown, authenticated = true) {
  return app!.app.request('/api/v2/' + path, { method: 'POST', body: JSON.stringify(data),
    headers: { 'Content-Type': 'application/json', ...(authenticated && { Authorization: 'Bearer local-only' }) } });
}

it('authenticates maintenance, persists flags, merges and inbox decisions across restarts', async () => {
  const m = (await start()).store.memory;
  const draft = { ...project, subject: 'build', predicate: 'tool', title: 'build', content: 'npm' };
  const kept = m.create(draft);
  const merged = m.create({ ...draft, evidenceFiles: ['src/index.ts'] });
  const other = m.create({ ...draft, content: 'pnpm', pinned: true });
  const input = { projectId: 'alpha', changedFiles: ['src/index.ts'] };
  for (const path of ['memory/consolidate', 'memory/git-drift'])
    expect((await post(path, input, false)).status).toBe(401);
  expect(m.get(merged.id)?.status).toBe('active');
  expect(m.get(kept.id)?.needsReverification).toBeFalsy();
  expect((await post('memory/git-drift', { ...input, changedFiles: ['../index.ts'] })).status).toBe(400);
  expect(await (await post('memory/consolidate', ctx)).json()).toEqual({ merged: 1, conflicts: 1 });
  expect(await (await post('memory/git-drift', input)).json()).toEqual({ flagged: [kept.id] });
  const [item] = m.inbox('alpha');
  await app!.shutdown();
  const reopened = (await start()).store.memory;
  expect(reopened.get(kept.id)?.needsReverification).toBe(true);
  expect(reopened.get(merged.id)?.supersededBy).toBe(kept.id);
  expect(reopened.item(item.id)).toEqual(item);
  expect(await (await post('evolution/inbox/' + item.id + '/decision', { action: 'accept' })).json())
    .toMatchObject({ item: { status: 'accepted' } });
  expect(reopened.get(other.id)).toEqual(other);
  expect(reopened.list()).toHaveLength(3);
  expect(reopened.consolidate(ctx).conflicts).toBe(0);
  await app!.shutdown();
  expect((await start()).store.memory.item(item.id)?.status).toBe('accepted');
});

it('runs background consolidation only for eligible completed runs and respects paused learning', async () => {
  const server = await start();
  const { session } = await (await post('sessions', { workspaceDir: join(root, 'ws') })).json() as {
    session: { id: string; workspaceDir: string };
  };
  const { workspaceDir, id: sessionId } = session;
  const draft = { ...project, ...resolveProjectIdentity(workspaceDir), title: 'note', content: 'use caching' };
  const memory = server.store.memory;
  const first = memory.create(draft);
  const second = memory.create(draft);
  const run = async (runId: string) => {
    const now = new Date().toISOString();
    server.store.runtime.saveRun({ id: runId, sessionId, workspaceDir, status: 'completed',
      userPrompt: 'check', createdAt: now, updatedAt: now, ownerPid: process.pid, ownerRuntimeId: 'v4',
      budget: { maxConsecutiveFailures: 4, maxNoProgressSteps: 5 },
      usage: { steps: 1, modelRequests: 1, promptTokens: 1, completionTokens: 1, cachedPromptTokens: 0,
        totalTokens: 2, elapsedMs: 1, consecutiveFailures: 0, noProgressSteps: 0 } });
    server.store.runtime.saveToolInvocation({ id: runId + '_inv', sessionId, runId, toolName: 'read_file',
      branchId: 'main', toolCallId: 'call', argsJson: '{}', argsDigest: 'digest', startedAt: now,
      status: 'done', effectClass: 'read_only' });
    await server.runtimeHooks.emit('onRunEnd', { sessionId, runId, workspaceDir, status: 'completed',
      branchId: 'main', stepIndex: 1 });
    await new Promise(resolve => setImmediate(resolve));
  };
  memory.updatePrivacySettings({ autoLearnPaused: true });
  await run('paused');
  expect(memory.get(second.id)).toEqual(second);
  memory.updatePrivacySettings({ autoLearnPaused: false });
  await run('enabled');
  await server.pluginCenter.togglePlugin('core:memory', false);
  expect(memory.get(second.id)?.supersededBy).toBe(first.id);
});
