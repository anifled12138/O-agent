// Executable design examples only. No network, credentials, database or live side effects.
// Run from the repository root with node --test docs/design/personal-agent-model.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const spaces = {
  home: { epoch: 2, members: ['desktop', 'laptop', 'cloudBrain'], kinds: ['preference', 'persona', 'case', 'thread'] },
  work: { epoch: 1, members: ['laptop', 'office'], kinds: ['case'] },
  job: { epoch: 1, members: ['desktop', 'cloudWorker'], kinds: ['task'] },
};

// Input identities, scope and lineage come from trusted host policy, not model arguments.
function canDeliver(event, to) {
  const space = spaces[event.space];
  return !!space && space.epoch === event.epoch &&
    space.members.includes(event.from) && space.members.includes(to) &&
    space.kinds.includes(event.kind) && event.sources.length > 0 &&
    event.sources.every(s => s === event.space);
}
const pref = { space: 'home', epoch: 2, kind: 'preference', from: 'desktop', sources: ['home'] };

test('interaction style travels with the person, project rules and derived memories do not', () => {
  for (const to of ['laptop', 'cloudBrain']) {
    assert.ok(canDeliver({ ...pref, kind: 'persona' }, to));
    assert.ok(canDeliver(pref, to));
    for (const kind of ['workspace', 'projectInstructions', 'rawLog', 'fileIndex', 'approval'])
      assert.ok(!canDeliver({ ...pref, kind }, to));
    for (const kind of ['persona', 'preference', 'case', 'thread'])
      assert.ok(!canDeliver({ ...pref, kind, sources: ['home', 'private-workspace'] }, to));
  }
});

// Simulated host policy. Only host-issued opaque IDs and bounded statuses
// cross this channel. No free-form summary from the workspace is trusted.
function remoteView(ref, local, supportsReference) {
  if (!supportsReference) return { state: 'unsupported' };
  const state = ['queued', 'running', 'verified', 'failed'].includes(local.state) ? local.state : 'unknown';
  return { ref, state };
}
test('reference-only control never falls back to copying or forwarding tool output', () => {
  const local = { state: 'verified', path: 'private', workspaceFiles: { src: 'private' },
    output: 'private', summary: 'private', messages: ['private'], notes: ['private'] };
  assert.deepEqual(remoteView('task-1', local, true), { ref: 'task-1', state: 'verified' });
  assert.deepEqual(remoteView('task-1', local, false), { state: 'unsupported' });
  assert.deepEqual(remoteView('task-1', { ...local, state: 'private' }, true),
    { ref: 'task-1', state: 'unknown' });
});

test('paired personal devices and the optional brain share one thread, not its execution grant', () => {
  const thread = { ...pref, kind: 'thread' };
  for (const to of ['laptop', 'cloudBrain']) {
    assert.ok(canDeliver(thread, to));
    assert.ok(!canDeliver({ ...thread, kind: 'executionGrant' }, to));
  }
  assert.ok(!canDeliver(thread, 'office'));
});

// The thread can be open anywhere. Placement here applies to one step only.
function place(step, online) {
  if (step.localOnly && !step.boundTo) return { action: 'resolve-owner' };
  if (step.localOnly && !step.localEngine) return { action: 'wait-local-engine' };
  const brain = online.includes('cloudBrain') ? 'cloudBrain' : step.local;
  if (step.intent === 'read') return { at: step.local, action: 'read-cache' };
  if (step.sharedWrite && !online.includes(step.authority)) return { action: 'wait-authority' };
  const at = step.boundTo ?? brain;
  if (!online.includes(at)) return { at, action: 'wait-device' };
  if (step.expected !== step.actual) return { at, action: 'replan' };
  return { at, action: 'run' };
}
test('strictly local inference cannot fall through to the cloud brain', () => {
  const step = { local: 'laptop', boundTo: 'desktop', localOnly: true };
  const online = ['desktop', 'laptop', 'cloudBrain'];
  assert.equal(place(step, online).action, 'wait-local-engine');
  assert.deepEqual(place({ ...step, localEngine: true }, online), { at: 'desktop', action: 'run' });
});
test('cloud orchestration does not move desktop effects, and losing cloud does not move authority', () => {
  const local = { local: 'laptop' };
  assert.deepEqual(place(local, ['laptop']), { at: 'laptop', action: 'run' });
  const cmd = { ...local, boundTo: 'desktop', authority: 'cloudBrain', sharedWrite: true };
  assert.equal(place(cmd, ['laptop', 'desktop']).action, 'wait-authority');
  assert.equal(place(cmd, ['laptop', 'cloudBrain']).action, 'wait-device');
  const all = ['desktop', 'laptop', 'cloudBrain'];
  assert.deepEqual(place(cmd, all), { at: 'desktop', action: 'run' });
  assert.equal(place({ ...cmd, actual: 'new', expected: 'old' }, all).action, 'replan');
  assert.equal(place({ ...cmd, intent: 'read' }, ['laptop']).action, 'read-cache');
});

function reconnect(item) {
  if (item.private) return 'local';
  if (item.control) return 'reliable';
  if (item.pinned || item.unique || item.required) return 'missing-blocks';
  if (item.transient) return 'skip';
  return item.requested ? 'missing-blocks' : 'index-only';
}
test('reconnect skips transient traffic while preserving control records and irreplaceable content', () => {
  assert.equal(reconnect({ private: true, requested: true }), 'local');
  assert.equal(reconnect({ control: true, transient: true }), 'reliable');
  assert.equal(reconnect({ transient: true }), 'skip');
  assert.equal(reconnect({}), 'index-only');
  for (const reason of ['requested', 'pinned', 'unique', 'required'])
    assert.equal(reconnect({ [reason]: true }), 'missing-blocks');
});

test('overlapping device groups do not bridge content or derived lessons', () => {
  assert.ok(canDeliver(pref, 'laptop'));
  assert.ok(!canDeliver(pref, 'office'));
  assert.ok(!canDeliver(pref, 'cloudWorker'));
  assert.ok(!canDeliver({ ...pref, from: 'laptop', space: 'work', epoch: 1, kind: 'case' }, 'office'));
  assert.ok(canDeliver({ ...pref, from: 'laptop', space: 'work', epoch: 1, kind: 'case', sources: ['work'] }, 'office'));
  assert.ok(canDeliver({ ...pref, space: 'job', epoch: 1, kind: 'task', sources: ['job'] }, 'cloudWorker'));
});

test('revoked senders, old membership epochs and device-local grants are rejected', () => {
  assert.ok(!canDeliver({ ...pref, from: 'lost' }, 'laptop'));
  assert.ok(!canDeliver({ ...pref, epoch: 1 }, 'laptop'));
  assert.ok(!canDeliver({ ...pref, kind: 'executionGrant' }, 'laptop'));
  assert.ok(!canDeliver({ ...pref, sources: [] }, 'laptop'));
});

// One object/generation, complete validated events only. "seen" is causal ancestry,
// not an arrival cursor. Deletion is terminal for this generation.
function project(events) {
  const byId = new Map();
  for (const e of events) {
    const existing = byId.get(e.id);
    if (existing) assert.deepEqual(existing, e, 'ID collision');
    byId.set(e.id, e);
  }
  const all = [...byId.values()];
  if (all.some(e => e.deleted)) return { state: 'deleted' };
  const manual = all.filter(e => e.human);
  const domain = manual.length ? manual : all;
  const heads = domain.filter(e => !domain.some(other => other.seen.includes(e.id)));
  const values = [...new Set(heads.map(e => e.value))].sort();
  return { state: values.length === 1 ? 'ready' : 'unresolved', values };
}

function* orders(xs) {
  if (!xs.length) yield [];
  for (const [i, x] of xs.entries()) {
    for (const tail of orders(xs.filter((_, j) => i !== j))) yield [x, ...tail];
  }
}

const a = { id: 'A1', human: true, value: 'zh', seen: [] };
const b = { id: 'B1', human: true, value: 'en', seen: [] };
const guess = { id: 'B2', human: false, value: 'fr', seen: ['A1', 'B1'] };

test('manual conflict survives replay, duplication and later AI guesses', () => {
  for (const order of orders([a, b, guess])) {
    assert.deepEqual(project([...order, order[0]]), { state: 'unresolved', values: ['en', 'zh'] });
    const fix = { id: 'A2', human: true, value: 'zh', seen: ['A1', 'B1', 'B2'] };
    assert.deepEqual(project([fix, ...order]), { state: 'ready', values: ['zh'] });
  }
  assert.throws(() => project([a, { ...a, value: 'en' }]), /ID collision/);
});

test('offline edits cannot resurrect a deleted generation', () => {
  const deletion = { id: 'A2', deleted: true, seen: ['A1'] };
  for (const order of orders([a, deletion, b, guess])) {
    assert.deepEqual(project(order), { state: 'deleted' });
  }
});

// Model a serial authority for one logical task and one external operation.
// "uncertain" is persisted BEFORE sending. Transfer requires confirmed quiescence.
function reserve(state, actor, term, intent) {
  if (state.owner !== actor || state.term !== term) return 'stale';
  if (state.effect) return state.effect.intent === intent ? state.effect.status : 'conflict';
  state.effect = { intent, status: 'uncertain' };
  return 'dispatch';
}
function transfer(state, actor, term, target, stopped) {
  if (state.owner !== actor || state.term !== term || !stopped ||
      state.effect?.status === 'uncertain') return false;
  state.owner = target;
  state.term++;
  return true;
}
test('lost receipt, recovery, handoff and delayed retries cannot authorize a second send', () => {
  let job = { owner: 'desktop', term: 1 };
  assert.equal(transfer(job, 'desktop', 1, 'cloudWorker', false), false);
  assert.equal(reserve(job, 'desktop', 1, 'send-report'), 'dispatch');
  job = structuredClone(job); // reopen from the durable authority's last committed state
  assert.equal(reserve(job, 'desktop', 1, 'send-report'), 'uncertain');
  assert.equal(transfer(job, 'desktop', 1, 'cloudWorker', true), false);
  job.effect.status = 'confirmed'; // simulated provider receipt
  assert.ok(transfer(job, 'desktop', 1, 'cloudWorker', true));
  assert.equal(reserve(job, 'desktop', 1, 'send-report'), 'stale');
  assert.equal(reserve(job, 'cloudWorker', 2, 'send-report'), 'confirmed');
  assert.equal(reserve(job, 'cloudWorker', 2, 'different-payload'), 'conflict');
});

function verdict(target, report) {
  if (!target.renderer) return 'not_applicable';
  if (!report || ['device','boot','revision','environment','check'].some(k => report[k] !== target[k]))
    return 'pending';
  return report.passed ? 'verified' : 'failed';
}
test('a portable case is not a transferable health verdict', () => {
  const laptop = { device: 'laptop', boot: 'new', renderer: true, revision: 'v2', environment: 'win', check: 'image' };
  const ok = { ...laptop, passed: true };
  for (const key of ['device','boot','revision','environment','check'])
    assert.equal(verdict(laptop, { ...ok, [key]: 'other' }), 'pending');
  assert.equal(verdict({ ...laptop, renderer: false }, ok), 'not_applicable');
  assert.equal(verdict(laptop, { ...ok, passed: false }), 'failed');
  assert.equal(verdict(laptop, ok), 'verified');
});

// Separate local files. The test harness delivers messages in memory and drops
// receipts. This tests SQL commit boundaries, not network transport or identity.
test('independent stores converge after a failed write and a lost acknowledgement', t => {
  const dir = mkdtempSync(join(tmpdir(), 'oa-design-'));
  const dbs = new Map();
  t.after(() => {
    for (const db of dbs.values()) db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  function open(id) {
    const db = new DatabaseSync(join(dir, id + '.db'));
    dbs.set(id, db);
    db.exec(`CREATE TABLE IF NOT EXISTS inbox (id TEXT PRIMARY KEY, body TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS applied (id TEXT, body TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS outbox (id TEXT PRIMARY KEY, body TEXT NOT NULL);`);
    return db;
  }
  const source = open('desktop');
  open('laptop');
  open('cloudBrain');
  open('cloudWorker');
  open('office');
  const event = { ...pref, kind: 'case', check: 'image-visible' };
  const payload = JSON.stringify(event);
  source.prepare('INSERT INTO outbox VALUES (?,?)').run('home:desktop:1', payload);
  const rows = (id) => dbs.get(id).prepare('SELECT body FROM applied').all().map(r => r.body);
  function deliver(to, fail = false) {
    const row = source.prepare('SELECT * FROM outbox').get();
    if (!canDeliver(JSON.parse(row.body), to)) return 'blocked';
    const db = dbs.get(to);
    db.exec('BEGIN IMMEDIATE');
    try {
      const existing = db.prepare('SELECT body FROM inbox WHERE id=?').get(row.id);
      if (existing) assert.equal(existing.body, row.body);
      else {
        db.prepare('INSERT INTO inbox VALUES (?,?)').run(row.id, row.body);
        if (fail) throw Error('injected projection failure');
        db.prepare('INSERT INTO applied VALUES (?,?)').run(row.id, row.body);
      }
      db.exec('COMMIT');
      return row.id;
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  }
  for (const other of ['office', 'cloudWorker']) {
    assert.equal(deliver(other), 'blocked');
    assert.deepEqual(rows(other), []);
    assert.deepEqual(dbs.get(other).prepare('SELECT * FROM inbox').all(), []);
  }
  assert.throws(() => deliver('laptop', true), /projection failure/);
  assert.deepEqual(rows('laptop'), []);
  assert.deepEqual(dbs.get('laptop').prepare('SELECT * FROM inbox').all(), []);
  deliver('laptop'); // discard the receipt after commit
  dbs.get('laptop').close();
  open('laptop');
  assert.deepEqual(rows('laptop'), [payload]);
  const receipt = deliver('laptop');
  assert.deepEqual(rows('laptop'), [payload]);
  assert.equal(deliver('cloudBrain'), receipt);
  assert.deepEqual(rows('cloudBrain'), [payload]);
  assert.equal(source.prepare('DELETE FROM outbox WHERE id=?').run(receipt).changes, 1);
  assert.deepEqual(source.prepare('SELECT * FROM outbox').all(), []);
});
