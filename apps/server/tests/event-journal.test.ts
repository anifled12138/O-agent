import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { EventStore, Scope } from '@harness/kernel';
import { HarnessStore } from '../src/store.js';

it('resumes cold tasks beyond the API page and serializes writers across connections', () => {
  const dir = mkdtempSync(join(tmpdir(), 'journal-'));
  const db = join(dir, 'events.db');
  let store = new HarnessStore(db);
  try {
    const events = new EventStore('a', store.createEventJournal());
    const root = events.append({ taskId: 'cold', kind: 'task.created', payload: {} });
    const source = new EventStore('b');
    for (let i = 0; i < 2100; i++) source.append({ taskId: 'hot', kind: 'turn.started', payload: { i } });
    events.importEvents(source.getAll());
    store.close();
    store = new HarnessStore(db);
    const resumed = new EventStore('c', store.createEventJournal());
    const second = new HarnessStore(db);
    try {
      const writer = new EventStore('d', second.createEventJournal());
      const next = writer.append({ taskId: 'cold', kind: 'turn.started', payload: {} });
      const tail = resumed.append({ taskId: 'cold', kind: 'task.completed', payload: {} });
      expect(next.parentEventId).toBe(root.id);
      expect(tail.parentEventId).toBe(next.id);
      expect(tail.seq).toBe(2102);
      expect(resumed.getBranchAncestry(tail.id)).toHaveLength(3);
      expect(store.verifyEventChain().valid).toBe(true);
      const journal = store.createEventJournal();
      const broken = new EventStore('e', { ...journal, put(event) { journal.put(event); throw Error('rollback'); } });
      let notified = false;
      broken.subscribe(() => { notified = true; });
      expect(() => broken.append({ taskId: 'cold', kind: 'task.failed', payload: {} })).toThrow('rollback');
      expect(notified).toBe(false);
      expect(resumed.getLastEventId('cold')).toBe(tail.id);
    } finally { second.close(); }
  } finally {
    store.close();
    rmSync(dir, { force: true, recursive: true });
  }
});

it('snapshots payloads, orders nested events and isolates async observers until disposal', async () => {
  const events = new EventStore('a');
  const scope = new Scope('plugin');
  const seen: number[] = [];
  const payload = { nested: { x: 1 } };
  const append = () => events.append({ taskId: 's', kind: 'turn.started', payload });
  events.subscribe(e => { if (e.seq === 1) append(); }, scope);
  events.subscribe(async e => { seen.push(e.seq); throw Error('observer'); }, scope);
  const first = append();
  payload.nested.x = 2;
  expect(first.payload.nested.x).toBe(1);
  expect(Object.isFrozen(first.payload.nested)).toBe(true);
  await scope.dispose();
  append();
  expect(seen).toEqual([1, 2]);
  expect(events.observerFailures).toBe(2);
});
