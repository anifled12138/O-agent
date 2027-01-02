import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { scoreOMemoryBench, type EvalRunReport } from '@harness/eval';
import { DEFAULT_PERMISSION_PROFILE, type RecallMemoryResult } from '@harness/protocol';
import { estimateTextTokens } from '@harness/runtime';
import { selectMemory } from '@harness/wiki';
import { L1_CORE_MEMORY_TOKEN_LIMIT } from '../plugins/memory.js';
import { distillationSource, resolveProjectIdentity } from '../plugins/project-identity.js';
import { HarnessStore } from '../store.js';
import type { MemoryContext, MemoryStore } from '../store-memory.js';

const exec = promisify(execFile);

function expectHits(result: RecallMemoryResult, ...ids: string[]) {
  assert.equal(result.zeroRecall, ids.length === 0);
  assert.equal(result.totalMatched, ids.length);
  assert.deepEqual(result.items.map(item => item.id).sort(), ids.sort());
}

function prefix(memory: MemoryStore, ctx: MemoryContext) {
  const records = memory.list(ctx, undefined, Date.now(), true);
  return selectMemory(records, '', L1_CORE_MEMORY_TOKEN_LIMIT, estimateTextTokens).block;
}

function session(store: HarnessStore, workspaceDir: string, id: string) {
  const now = new Date().toISOString();
  store.createSession({
    id, title: id, workspaceDir, providerId: null, model: null, executionNodeId: 'local',
    permissionProfile: DEFAULT_PERMISSION_PROFILE, status: 'idle', planSteps: [], createdAt: now, updatedAt: now,
  });
  const saved = store.getSession(id);
  assert(saved, '会话未写入');
  return { ...resolveProjectIdentity(saved.workspaceDir), sessionId: saved.id };
}

function migrate(memory: MemoryStore) {
  const old = memory.create({ scope: 'user', kind: 'decision', title: '框架 Express', content: 'Express',
    validFrom: '2020-01-01', recordedAt: '2020-02-01' });
  expectHits(memory.recall({ query: 'Express' }), old.id);
  const current = memory.supersede(old.id, { scope: 'user', kind: 'decision',
    title: '框架 Hono', content: 'Hono', validFrom: '2023-01-01' });
  return { old, current };
}

async function checkWorktrees(root: string, memory: MemoryStore) {
  const main = path.join(root, 'main');
  const branch = path.join(root, 'topic');
  const other = path.join(root, 'other');
  // Never inherit a caller's repository, index, hooks or commit signing settings.
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)));
  const git = (cwd: string, ...args: string[]) => exec('git', args, {
    cwd, windowsHide: true, timeout: 2500,
    env: { ...env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: path.join(root, 'empty.gitconfig') },
  });
  const commit = (cwd: string) => git(cwd, '-c', 'user.name=O-Memory', '-c', 'user.email=bench@example.org',
    'commit', '--allow-empty', '--no-gpg-sign', '-m', 'bench');
  await git(root, 'init', '--template=', '-b', 'main', main);
  await git(root, 'init', '--template=', '-b', 'main', other);
  await commit(main);
  await git(main, 'worktree', 'add', '-b', 'topic', branch);
  await commit(branch);
  const a = resolveProjectIdentity(main);
  const b = resolveProjectIdentity(branch);
  const unrelated = resolveProjectIdentity(other);
  assert.equal(a.projectId, b.projectId);
  assert.notEqual(a.workspaceId, b.workspaceId);
  assert.notEqual(a.projectId, unrelated.projectId);
  const source = distillationSource(branch);
  assert.equal(source.scope, 'workspace');
  assert(source.sourceCommit, '未找到未合并分支的提交');
  const shared = memory.create({ ...a, scope: 'project', title: '共享构建', content: 'npm run build' });
  const local = memory.create({ ...source, title: '分支构建', content: 'npm run preview' });
  const search = (ctx: MemoryContext) => memory.recall({ query: '构建' }, ctx);
  expectHits(search(b), shared.id, local.id);
  expectHits(search(a), shared.id);
  expectHits(search(unrelated));
}

// HarnessStore owns the production DatabaseSync, session schema and MemoryStore.
// Each check has a separate file, so a failed mutation cannot affect later scores.
async function withStore<T>(file: string, check: (store: HarnessStore) => T | Promise<T>): Promise<T> {
  const store = new HarnessStore(file);
  try {
    return await check(store);
  } finally {
    store.close();
  }
}

export async function runOMemoryBench(): Promise<EvalRunReport> {
  const root = await mkdtemp(path.join(tmpdir(), 'omemory-bench-'));
  try {
    const database = (name: string) => path.join(root, name + '.db');
    const check = (name: string, run: (memory: MemoryStore, store: HarnessStore) => void | Promise<void>) =>
      () => withStore(database(name), store => run(store.memory, store));
    return await scoreOMemoryBench({
      'cross-session-l1-pin': check('pin', (memory, store) => {
        const a = session(store, root, 'first');
        const b = session(store, root, 'second');
        const pin = memory.create({ scope: 'user', sourceSessionId: a.sessionId, kind: 'preference',
          pinned: true, title: '语言', content: '请用中文回答' });
        memory.create({ scope: 'user', pinned: true, kind: 'decision', title: '超长决策', content: '长'.repeat(1000) });
        const block = prefix(memory, b);
        assert(block?.includes(pin.content), '跨会话未命中置顶偏好');
        assert(estimateTextTokens('\n\n' + block) <= 400, 'L1 超过 400 Token');
      }),
      'temp-session-isolation': check('session', (memory, store) => {
        const a = session(store, root, 'first');
        const b = session(store, root, 'second');
        const rule = memory.create({ ...a, scope: 'session', title: '临时约束', content: '仅运行单测',
          kind: 'decision', pinned: true });
        expectHits(memory.recall({ query: '临时约束' }, a), rule.id);
        assert(prefix(memory, a)?.includes(rule.content));
        expectHits(memory.recall({ query: '临时约束' }, b));
        expectHits(memory.recall({ mode: 'read', query: '', ids: [rule.id] }, b));
        assert.equal(prefix(memory, b), undefined);
      }),
      'bitemporal-supersede': check('current', memory => {
        const { current } = migrate(memory);
        expectHits(memory.recall({ query: '框架' }), current.id);
        expectHits(memory.recall({ query: 'Hono' }), current.id);
        expectHits(memory.recall({ query: 'Express' }));
      }),
      'bitemporal-history-asof': check('history', memory => {
        const { old, current } = migrate(memory);
        const history = (asOf: string) => memory.recall({ mode: 'history', query: '框架', asOf });
        const past = history('2022-12-31T23:59:59.999Z');
        assert(past.mode === 'history');
        expectHits(past, old.id);
        const card = past.items[0];
        assert.equal(card.content, 'Express');
        assert.equal(card.supersededBy, current.id);
        assert.equal(card.validTo, current.validFrom);
        assert(card.invalidatedAt && card.recordedAt === old.recordedAt);
        assert(card.links.some(l => l.relation === 'supersedes' && l.fromId === current.id && l.toId === old.id));
        expectHits(history('2023-01-01'), current.id);
      }),
      'chinese-bigram-and-identifier': check('fts', memory => {
        const han = memory.create({ scope: 'user', title: '性能', content: '使用缓存加速' });
        const code = memory.create({ scope: 'user', title: '插件', content: 'PluginBundleManager' });
        memory.create({ scope: 'user', title: '干扰项', content: '缓慢存储 Bundler' });
        expectHits(memory.recall({ query: '缓存' }), han.id);
        expectHits(memory.recall({ query: 'bundle' }), code.id);
      }),
      'one-hop-link-recall': check('link', memory => {
        const error = memory.create({ scope: 'user', title: 'EADDRINUSE', content: '服务启动失败' });
        const fix = memory.create({ scope: 'user', title: '修复', content: '释放占用的端口' });
        const next = memory.create({ scope: 'user', title: '后续', content: '记录部署流程' });
        const query = 'EADDRINUSE';
        expectHits(memory.recall({ query }), error.id);
        for (const [fromId, toId] of [[error.id, fix.id], [fix.id, next.id]])
          memory.link({ fromId, toId, relation: 'related', createdAt: new Date().toISOString() });
        expectHits(memory.recall({ query }), error.id, fix.id);
      }),
      'worktree-share-and-isolation': check('git', memory => checkWorktrees(root, memory)),
      'chitchat-zero-recall': check('chat', memory => {
        memory.create({ scope: 'user', title: '你好', content: '继续' });
        for (const query of ['你好', '继续']) {
          const result = memory.recall({ query });
          expectHits(result);
          assert.equal(estimateTextTokens(prefix(memory, {}) ?? ''), 0);
        }
      }),
      'hard-delete-zero-residue': async () => {
        const file = database('delete');
        const query = 'purgeMarker';
        const id = await withStore(file, ({ memory }) => {
          const card = memory.create({ scope: 'user', title: query, content: '待删除' });
          memory.edit(card, { content: '第二版' });
          expectHits(memory.recall({ query }), card.id);
          assert.equal(memory.history(card.id).length, 2);
          memory.hardDelete(card.id);
          return card.id;
        });
        await withStore(file, ({ memory }) => {
          assert.equal(memory.get(id), undefined);
          assert.deepEqual(memory.history(id), []);
          expectHits(memory.recall({ query }));
          expectHits(memory.recall({ query, mode: 'history' }));
          assert.equal(memory.db.prepare('SELECT 1 FROM memory_fts WHERE memory_id=?').get(id), undefined);
        });
      },
      'kv-cache-prefix-and-redaction': check('prefix', memory => {
        const pin = memory.create({ scope: 'user', kind: 'preference', pinned: true,
          title: '输出格式', content: '优先使用 Markdown' });
        const before = prefix(memory, {});
        assert(before && before.includes(pin.content));
        const manual = memory.create({ scope: 'user', kind: 'preference', title: '临时凭据', content: 'Bearer secret-xyz' });
        assert.equal(manual.source, 'manual');
        assert(memory.get(manual.id)?.content === 'Bearer [redacted]', '凭据未脱敏');
        assert(!JSON.stringify(memory.history(manual.id)).includes('secret-xyz'), '版本中有明文凭据');
        expectHits(memory.recall({ query: 'secret-xyz' }));
        expectHits(memory.recall({ mode: 'read', query: '', ids: [pin.id] }), pin.id);
        const after = prefix(memory, {});
        assert(after && !after.includes(manual.title));
        assert(Buffer.from(before).equals(Buffer.from(after)), '常驻前缀发生变化');
      }),
    });
  } finally {
    // The repository, its worktree metadata, both checkouts and all DBs are owned by this run.
    await rm(root, { recursive: true, force: true, maxRetries: 3 });
  }
}
