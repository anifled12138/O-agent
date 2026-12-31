import { mkdtemp, rm } from 'node:fs/promises';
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

async function cli() {
  const stdout = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
  try {
    const code = await doctor(dir!, parseCli(['doctor', '--json']));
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
