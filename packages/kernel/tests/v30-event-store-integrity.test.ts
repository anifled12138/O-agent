import { describe, expect, it } from 'vitest';
import { computeDigest, type EventEnvelope } from '@harness/protocol';
import { EventStore } from '../src/event-store.js';

function makeChain() {
  const source = new EventStore('source');
  const taskId = 'task';
  const root = source.append({ taskId, kind: 'task.created', payload: {} });
  const child = source.append({ taskId, kind: 'run.step_started', nodeId: 'main', payload: { step: 'plan' } });
  const tip = source.append({ taskId, kind: 'run.step_ended', nodeId: 'main', payload: { step: 'plan' } });
  const fork = source.append({ taskId, parentEventId: child.id, kind: 'task.paused', payload: {} });
  return { source, root, child, tip, fork };
}

function redigest({ digest, ...rest }: EventEnvelope): EventEnvelope {
  return { ...rest, digest: computeDigest(rest) };
}

function expectRejected(events: EventEnvelope[], message: string) {
  const target = new EventStore('target');
  expect(() => target.importEvents(events)).toThrow(new Error(message));
  expect(target.getAll()).toEqual([]);
  expect(target.getLastEventId('task')).toBeNull();
}

describe('EventStore import integrity', () => {
  it('preserves both branches and imports the same export only once', () => {
    const { source, root, child, tip, fork } = makeChain();
    const target = new EventStore('target');
    const events = source.getAll();
    expect(target.importEvents(events)).toBe(events.length);
    expect(target.importEvents(events)).toBe(0);
    expect(target.getAll()).toStrictEqual(events);
    expect(target.getBranchAncestry(tip.id)).toStrictEqual([root, child, tip]);
    expect(target.getBranchAncestry(fork.id)).toStrictEqual([root, child, fork]);
  });

  it('resolves a parent from a previous import', () => {
    const { root, child } = makeChain();
    const target = new EventStore('target');
    target.importEvents([root]);
    expect(target.importEvents([child])).toBe(1);
    expect(target.getBranchAncestry(child.id)).toStrictEqual([root, child]);
  });

  it('rejects a forged prefix even with a recomputed digest', () => {
    const { root, child } = makeChain();
    const forged = redigest({ ...child, prefixHash: root.prefixHash });
    expectRejected([root, forged], 'Event integrity violation for ' + child.id + ': prefixHash mismatch');
  });

  it('rejects a missing parent before writing any events', () => {
    const { root, child, tip } = makeChain();
    expectRejected([root, tip], 'Event integrity violation for ' + tip.id + ': missing parent ' + child.id);
  });

  it('rejects a parent that appears only later in the batch', () => {
    const { root, child, tip } = makeChain();
    expectRejected([root, tip, child], 'Event integrity violation for ' + tip.id + ': missing parent ' + child.id);
  });

  it('rejects a modified payload with its original digest', () => {
    const { root, child } = makeChain();
    const altered = { ...child, payload: { step: 'changed' } };
    expectRejected([root, altered], 'Event integrity violation for ' + child.id + ': digest mismatch');
  });

  it('rejects conflicting duplicate IDs even when both digests are valid', () => {
    const { root, child } = makeChain();
    const conflict = redigest({ ...child, originRuntimeId: 'other' });
    expectRejected([root, child, conflict], 'Event integrity violation for ' + child.id + ': digest mismatch');
  });
});
