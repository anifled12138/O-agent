import { describe, expect, it, vi } from 'vitest';
import { SteeringError, SteeringQueue, type SteeringInbox } from '../src/steering.js';

const sessionId = 'session';

function expectSteeringError(action: () => unknown, code: SteeringError['code']) {
  expect(action).toThrowError(expect.toSatisfy(
    (error: unknown) => error instanceof SteeringError && error.code === code,
  ));
}

describe('SteeringQueue', () => {
  it('trims new user messages and rejects empty input without adding rows', () => {
    const queue = new SteeringQueue();
    const item = queue.enqueue({ sessionId, mode: 'steer', content: '  hello\n' });
    expect(item).toMatchObject({ content: 'hello', revision: 1, priority: 0, source: 'user' });
    for (const content of ['', ' \t\n']) {
      expect(() => queue.enqueue({ sessionId, mode: 'steer', content })).toThrow();
    }
    expect(queue.listPending(sessionId)).toEqual([item]);
  });

  it('increments revision and clears priority when switching back to steering', () => {
    const queue = new SteeringQueue();
    const item = queue.promoteToPriorityFollowUp(sessionId, { content: 'later' });
    expect(item.priority).toBeGreaterThan(0);
    queue.update(sessionId, item.id, { mode: 'steer', content: ' now ', expectedRevision: 1 });
    expect(queue.listPending(sessionId)).toMatchObject([
      { id: item.id, mode: 'steer', content: 'now', revision: 2, priority: 0 },
    ]);
    expect(queue.peekFollowUp(sessionId)).toBeUndefined();
  });

  it('rejects blank edits, stale writes and missing IDs without changing the queue', () => {
    const queue = new SteeringQueue();
    const { id } = queue.enqueue({ sessionId, mode: 'steer', content: 'draft' });
    queue.update(sessionId, id, { content: 'current' });
    const before = structuredClone(queue.listPending(sessionId));
    expect(() => queue.update(sessionId, id, { content: ' ' })).toThrow('Empty steering content');
    expectSteeringError(() => queue.update(sessionId, id, { expectedRevision: 1, content: 'old' }), 'CONFLICT');
    expectSteeringError(() => queue.update(sessionId, 'missing', { content: 'edit' }), 'NOT_FOUND');
    expectSteeringError(() => queue.remove(sessionId, id, 1), 'CONFLICT');
    expect(queue.listPending(sessionId)).toEqual(before);
    queue.remove(sessionId, id, 2);
    expect(queue.listPending(sessionId)).toEqual([]);
    expectSteeringError(() => queue.remove(sessionId, id), 'NOT_FOUND');
  });

  it('protects a claimed follow-up until release and allows a fresh claim after editing', () => {
    const queue = new SteeringQueue();
    const { id } = queue.enqueue({ sessionId, mode: 'follow_up', content: 'original' });
    const claim = () => queue.claimFollowUp(sessionId, id, 'original');
    const release = claim();
    const edit = () => queue.update(sessionId, id, { content: 'edited', expectedRevision: 1 });
    expectSteeringError(claim, 'CONFLICT');
    expectSteeringError(edit, 'CONFLICT');
    expectSteeringError(() => queue.remove(sessionId, id), 'CONFLICT');
    expectSteeringError(() => queue.promoteToPriorityFollowUp(sessionId, { existingSteerId: id }), 'CONFLICT');
    release();
    edit();
    expectSteeringError(claim, 'CONFLICT');
    const releaseEdited = queue.claimFollowUp(sessionId, id, 'edited');
    releaseEdited();
  });

  it('stores the edited content and highest priority in a single promotion revision', () => {
    const queue = new SteeringQueue();
    const previous = queue.promoteToPriorityFollowUp(sessionId, { content: 'previous' });
    const { id } = queue.enqueue({ sessionId, mode: 'steer', content: 'draft' });
    const promoted = queue.promoteToPriorityFollowUp(sessionId, {
      existingSteerId: id, expectedRevision: 1, content: '  first now\n',
    });
    expect(promoted).toMatchObject({ id, content: 'first now', mode: 'follow_up', revision: 2 });
    expect(promoted.priority).toBeGreaterThan(previous.priority!);
    expect(queue.listPending(sessionId)).toEqual([previous, promoted]);
    expect(queue.peekFollowUp(sessionId)).toEqual(promoted);
    expect(queue.listUserPending(sessionId)).toEqual([promoted, previous]);
  });

  it('leaves the original intact on invalid promotion and retains content when omitted', () => {
    const queue = new SteeringQueue();
    const { id } = queue.enqueue({ sessionId, mode: 'steer', content: 'keep' });
    const promote = (content?: string, expectedRevision = 1) =>
      queue.promoteToPriorityFollowUp(sessionId, { existingSteerId: id, content, expectedRevision });
    for (const blank of ['', ' \n']) {
      expect(() => promote(blank)).toThrow('Empty steering content');
    }
    expectSteeringError(() => promote('stale', 0), 'CONFLICT');
    expect(queue.listPending(sessionId)).toMatchObject([
      { id, mode: 'steer', content: 'keep', priority: 0, revision: 1 },
    ]);
    promote();
    expect(queue.peekFollowUp(sessionId)).toMatchObject({ id, content: 'keep', revision: 2 });
  });

  it('keeps pending messages on writer failure and drains only steering on retry', () => {
    const queue = new SteeringQueue();
    const first = queue.enqueue({ sessionId, mode: 'steer', content: 'first' });
    const later = queue.enqueue({ sessionId, mode: 'follow_up', content: 'later' });
    const last = queue.enqueue({ sessionId, mode: 'steer', content: 'last' });
    expect(() => queue.drainSteering(sessionId, () => { throw new Error('write failed'); })).toThrow('write failed');
    expect(queue.listPending(sessionId)).toEqual([first, later, last]);
    expect(queue.drainSteering(sessionId)).toEqual([first, last].map(item => ({
      ...item, consumedAt: expect.any(String),
    })));
    expect(queue.listPending(sessionId)).toEqual([later]);
  });

  it('requires a durable writer and passes revisions to inbox acceptance', () => {
    const store = new SteeringQueue();
    const accept = vi.fn<SteeringInbox['accept']>((session, ids, write) => store.accept(session, ids, write));
    const promotePriorityFollowUp = vi.fn(store.promoteToPriorityFollowUp.bind(store));
    const queue = new SteeringQueue({
      pending: store.listPending.bind(store), clearUserMessages: store.clear.bind(store),
      push: vi.fn(), accept, promotePriorityFollowUp,
    });
    const draft = store.enqueue({ sessionId, mode: 'steer', content: 'draft' });
    const input = { existingSteerId: draft.id, expectedRevision: 1, content: 'later' };
    const later = queue.promoteToPriorityFollowUp(sessionId, input);
    expect(promotePriorityFollowUp).toHaveBeenCalledWith(sessionId, input);
    const item = store.enqueue({ sessionId, mode: 'steer', content: 'now' });
    expect(() => queue.drainSteering(sessionId)).toThrow('Durable steering requires a turn writer');
    expect(accept).not.toHaveBeenCalled();
    const write = vi.fn();
    const drained = queue.drainSteering(sessionId, write);
    expect(accept).toHaveBeenCalledWith(sessionId, [item.id], expect.any(Function), new Map([[item.id, 1]]));
    expect(write.mock.calls).toEqual([[drained[0]]]);
    expect(store.listPending(sessionId)).toEqual([later]);
  });

  it('clears both modes only for the selected session', () => {
    const queue = new SteeringQueue();
    queue.enqueue({ sessionId, mode: 'steer', content: 'now' });
    queue.enqueue({ sessionId, mode: 'follow_up', content: 'later' });
    const other = queue.enqueue({ sessionId: 'other', mode: 'steer', content: 'keep' });
    queue.clear(sessionId);
    expect(queue.listPending(sessionId)).toEqual([]);
    expect(queue.listPending('other')).toEqual([other]);
  });
});
