import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, expect, it, vi } from 'vitest';
import { HarnessServerApp } from '../src/app.js';
import { parseCli } from '../src/cli/args.js';
import { doctor } from '../src/cli/doctor.js';
import { collectV5Diagnostics } from '../src/ops/v5-diagnostics.js';

let dir: string | undefined;
let server: HarnessServerApp | undefined;
const url = '/api/v2/ops/v5-diagnostics';
const reconcile = '/api/v2/evolution/reconcile';

async function open() {
  dir ??= await mkdtemp(join(tmpdir(), 'doctor-v5-'));
  server = new HarnessServerApp({ dataDir: dir, runtimeId: 'test', runtimeName: 'test',
    runtimeKind: 'local', masterSecret: 'doctor-test' });
  await server.init();
  return server;
}

afterEach(async () => {
  await server?.shutdown();
  server = undefined;
  if (dir) await rm(dir, { recursive: true, force: true });
  dir = undefined;
});

async function cli(...flags: string[]) {
  const stdout = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
  try {
    const code = await doctor(dir!, parseCli(['doctor', '--json', ...flags]));
    return { code, output: JSON.parse(String(stdout.mock.calls.at(-1)![0])) };
  } finally {
    stdout.mockRestore();
  }
}

async function read() {
  const response = await server!.app.request(url);
  expect(response.status).toBe(200);
  expect(response.headers.get('cache-control')).toBe('no-store');
  return await response.json() as ReturnType<typeof collectV5Diagnostics>;
}

const note = { workspaceHash: 'ws', title: 'note', summary: 'check', payload: { content: 'check' }, confidence: 1 };

it('reports only dead local owners across active run states', () => {
  const db = new DatabaseSync(':memory:');
  const kill = vi.spyOn(process, 'kill').mockImplementation((pid, signal) => {
    if (pid === process.pid) return true;
    throw Object.assign(Error('PID probe'), { code: pid === 999999 ? 'ESRCH' : 'EPERM' });
  });
  try {
    db.exec(`CREATE TABLE runs(id TEXT, status TEXT, owner_pid INTEGER, owner_host TEXT);
      INSERT INTO runs VALUES ('dead','running',999999,NULL), ('live','verifying',${process.pid},NULL),
      ('protected','waiting_approval',123,NULL), ('unknown','waiting_user',0,NULL),
      ('remote','running',999999,'other.invalid'), ('finished','completed',999999,NULL)`);
    const snapshot = collectV5Diagnostics(db);
    expect(snapshot.activeRuns).toEqual({ total: 5, staleCount: 1, staleRunIds: ['dead'] });
    expect(snapshot.warnings.join(' ')).toContain('stale active runs');
    expect(kill.mock.calls).toEqual([[999999, 0], [process.pid, 0], [123, 0]]);
  } finally {
    kill.mockRestore();
    db.close();
  }
});

it('only reconciles on request and persists duplicate and obsolete decisions across restart', async () => {
  const { store } = await open();
  for (const id of ['a', 'b']) store.memory.propose({ ...note, id, kind: 'wiki_note' });
  store.memory.propose({ ...note, id: 'obsolete', kind: 'immunity_card' });
  store.memory.propose({ ...note, id: 'review', kind: 'preset_script' });
  const rows = () => store.getRawDb().prepare('SELECT * FROM evolution_inbox ORDER BY id').all();
  const before = rows();
  const plain = await cli();
  expect(plain).toMatchObject({ code: 0, output: { v5: { evolutionInboxPending: 4 } } });
  expect(plain.output).not.toHaveProperty('reconciled');
  expect(rows()).toEqual(before);
  const { code, output } = await cli('--reconcile');
  expect(code).toBe(0);
  expect(output.reconciled).toEqual({ beforePending: 4, afterPending: 1, archivedCount: 3,
    autoActivatedCount: 0, pendingHumanApprovalCount: 1 });
  expect(output.v5.evolutionInboxPending).toBe(1);
  await server!.shutdown();
  const { store: reopened } = await open();
  expect(reopened.memory.item('b')?.payload.reconciliationReason).toBe('Duplicate proposal');
  expect(reopened.memory.item('obsolete')?.payload.reconciliationReason).toBe('Obsolete proposal');
  expect(reopened.memory.inbox(undefined, 'pending').map(item => item.id)).toEqual(['review']);
  expect((await read()).evolutionInboxPending).toBe(1);
});

it('leaves pending proposals untouched when SQLite reports an integrity violation', async () => {
  const { store } = await open();
  store.memory.propose({ ...note, id: 'keep', kind: 'wiki_note' });
  // Make the test index disagree with its stored keys on the next connection.
  store.getRawDb().exec(`CREATE TABLE damaged(a INTEGER, b INTEGER);
    INSERT INTO damaged VALUES(1,2);
    CREATE INDEX damaged_idx ON damaged(a);
    PRAGMA writable_schema = ON;
    UPDATE sqlite_schema SET sql='CREATE INDEX damaged_idx ON damaged(b)' WHERE name='damaged_idx';
    PRAGMA writable_schema = OFF`);
  const failed = await cli('--reconcile');
  expect(failed).toMatchObject({ code: 1, output: { dbOk: false, ok: false,
    error: expect.stringContaining('integrity_check failed') } });
  expect(store.memory.item('keep')?.status).toBe('pending');
});

it('refuses missing and corrupt databases without writing them', async () => {
  dir = await mkdtemp(join(tmpdir(), 'broken-v5-'));
  const file = join(dir, 'harness.db');
  expect(await cli('--reconcile')).toMatchObject({ code: 1, output: { dbExists: false, ok: false } });
  await writeFile(file, 'invalid SQLite');
  expect(await cli('--reconcile')).toMatchObject({ code: 1, output: { dbOk: false, ok: false } });
  expect(await readFile(file, 'utf8')).toBe('invalid SQLite');
});

it('reports the same persisted metrics from doctor and ops, including after reconciliation and restart', async () => {
  const { store, app } = await open();
  const db = store.ops.db;
  for (const id of ['a', 'b']) store.memory.propose({ ...note, id, kind: 'wiki_note' });
  const now = new Date().toISOString();
  for (const [i, status] of ['candidate', 'candidate', 'active', 'deprecated'].entries()) {
    db.prepare(`INSERT INTO immunity_cards(id,workspace_hash,tool_name,error_pattern,failure_class,
      avoid_action,recommended_fix,status,created_at,updated_at)
      VALUES (?,'ws','read_file','missing','tool','avoid','check',?,?,?)`).run('card' + i, status, now, now);
  }
  for (const [id, content] of [['context_checkpoint_a', '汉字'], ['context_checkpoint_b', 'abc'],
    ['contextXcheckpointYc', 'unrelated']]) {
    db.prepare(`INSERT INTO turns(id,run_id,session_id,step_index,role,content,created_at)
      VALUES (?,'run','session',0,'guidance',?,?)`).run(id, content, now);
  }
  store.plugins.saveBinding({ id: 'test-system', origin: 'system', desiredState: 'enabled',
    overrideBundleId: 'replacement', generation: 1, deprecated: false, updatedAt: now });
  store.plugins.recordError('replacement', 'failed');
  store.plugins.recordError('replacement', 'failed again');
  for (const [id, timestamp] of [['a', now], ['b', '2020-01-01T00:00:00.000Z']]) {
    db.prepare('INSERT INTO ops_error_logs VALUES (?,?)').run(id, JSON.stringify({
      timestamp, message: `run.hook_failed | ${id} | plugin | onRunEnd | token=private` }));
  }
  store.ops.log('error', 'runtime', 'run.hook_failed | c | other | onRunEnd | failed');
  store.ops.log('error', 'ops', 'unrelated');
  const before = await read();
  expect(before).toMatchObject({
    evolutionInboxPending: 2, immunityCards: { candidate: 2, active: 1, deprecated: 1 },
    compactionCheckpoints: { count: 2, totalBytes: 9, maxBytes: 6 },
    pluginBindings: { systemOverrides: 1, degradedPlugins: 1 },
    recentHookErrors: { total: 3, topFingerprints: [
      { message: 'run.hook_failed | plugin | onRunEnd | token=[redacted]', count: 2, latestAt: now },
      { message: 'run.hook_failed | other | onRunEnd | failed', count: 1 },
    ] }, unavailableTables: [],
  });
  expect(before.warnings.join(' ')).toContain('POST ' + reconcile);
  const { code, output } = await cli();
  expect(code).toBe(0);
  expect(output.v5).toEqual(before);
  expect((await app.request(url, { headers: { origin: 'https://other.invalid' } })).status).toBe(403);
  expect(await (await app.request(reconcile, { method: 'POST' })).json()).toMatchObject({ archivedCount: 2 });
  expect((await read()).evolutionInboxPending).toBe(0);
  await server!.shutdown();
  await open();
  const after = await read();
  expect(after.evolutionInboxPending).toBe(0);
  expect(after.warnings.join(' ')).not.toContain(reconcile);
  expect((await cli()).output.v5).toEqual(after);
});

it('reads back rollback on a failed decision and preserves human approvals on retry', async () => {
  const { app, store } = await open();
  store.memory.propose({ ...note, id: 'review', kind: 'preset_script' });
  store.memory.propose({ ...note, id: 'archive', kind: 'wiki_note' });
  store.ops.db.exec(`CREATE TRIGGER reject_decision BEFORE INSERT ON evolution_decisions
    BEGIN SELECT RAISE(ABORT, 'decision rejected'); END`);
  const failed = await cli('--reconcile');
  expect(failed).toMatchObject({ code: 1, output: { ok: false, error: expect.stringContaining('decision rejected') } });
  expect(failed.output).not.toHaveProperty('reconciled');
  expect(store.memory.item('archive')?.status).toBe('pending');
  expect((await app.request(reconcile, { method: 'POST' })).ok).toBe(false);
  expect((await read()).evolutionInboxPending).toBe(2);
  store.ops.db.exec('DROP TRIGGER reject_decision');
  expect(await (await app.request(reconcile, { method: 'POST' })).json()).toMatchObject({ pendingHumanApprovalCount: 1 });
  expect((await read()).evolutionInboxPending).toBe(1);
  expect(store.memory.inbox(undefined, 'pending').map(item => item.id)).toEqual(['review']);
});

it('keeps legacy databases read-only and isolates missing columns and malformed log records', async () => {
  dir = await mkdtemp(join(tmpdir(), 'legacy-v5-'));
  const db = new DatabaseSync(join(dir, 'harness.db'));
  try {
    const empty = collectV5Diagnostics(db);
    expect(empty).toMatchObject({ evolutionInboxPending: 0, immunityCards: { active: 0, candidate: 0, deprecated: 0 },
      compactionCheckpoints: { count: 0, totalBytes: 0, maxBytes: 0 }, recentHookErrors: { total: 0, topFingerprints: [] },
      pluginBindings: { systemOverrides: 0, degradedPlugins: 0 } });
    expect((await cli()).output.v5).toEqual(empty);
    expect(db.prepare('SELECT name FROM sqlite_master').all()).toEqual([]);
    db.exec(`CREATE TABLE turns(id TEXT);
      CREATE TABLE evolution_inbox(status TEXT);
      INSERT INTO evolution_inbox VALUES ('pending'), ('dismissed');
      CREATE TABLE ops_error_logs(data TEXT);
      INSERT INTO ops_error_logs VALUES ('bad json'), ('{"message":"run.hook_failed"}')`);
    const partial = collectV5Diagnostics(db);
    expect(partial.unavailableTables).toContain('turns');
    expect(partial.evolutionInboxPending).toBe(1);
    expect(partial.recentHookErrors.total).toBe(1);
    expect(partial.warnings.join(' ')).toContain('unreadable');
  } finally {
    db.close();
  }
});
