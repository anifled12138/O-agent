import { newId, type SteeringMessage } from '@harness/protocol';

export type SteeringPatch = Partial<Pick<SteeringMessage, 'content' | 'mode'>> & { expectedRevision?: number };
export type InterruptInput = { existingSteerId?: string; content?: string; expectedRevision?: number };

export class SteeringError extends Error {
  constructor(readonly code: 'NOT_FOUND' | 'CONFLICT', message: string) { super(message); }
}

export interface SteeringInbox {
  listUserPending?(sessionId: string): SteeringMessage[];
  update?(sessionId: string, id: string, patch: SteeringPatch): SteeringMessage;
  remove?(sessionId: string, id: string, expectedRevision?: number): void;
  promotePriorityFollowUp?(sessionId: string, input: InterruptInput): SteeringMessage;
  push(item: SteeringMessage): void;
  pending(sessionId: string): SteeringMessage[];
  accept(sessionId: string, ids: string[], writeTurn: () => void, revisions?: ReadonlyMap<string, number>): void;
  clearUserMessages(sessionId: string): void;
}

/** Server uses the shared inbox. Standalone hosts can keep a process-local queue. */
export class SteeringQueue {
  // Protect the selected row while the host prepares the turn asynchronously.
  private readonly claims = new Map<string, SteeringMessage>();

  claimFollowUp(sessionId: string, id: string, content: string) {
    if (this.claims.has(sessionId)) throw new SteeringError('CONFLICT', 'Follow-up already starting');
    const item = this.peekFollowUp(sessionId);
    if (!item || item.id !== id || item.content !== content)
      throw new SteeringError('CONFLICT', 'Follow-up changed before admission');
    this.claims.set(sessionId, item);
    return () => { this.claims.delete(sessionId); };
  }

  private assertEditable(sessionId: string, id: string) {
    if (this.claims.get(sessionId)?.id === id) throw new SteeringError('CONFLICT', 'Follow-up already starting');
  }

  private readonly queues = new Map<string, SteeringMessage[]>();
  constructor(private readonly inbox?: SteeringInbox) {}

  enqueue(params: Pick<SteeringMessage, 'sessionId' | 'mode' | 'content' | 'runId'>): SteeringMessage {
    const content = params.content.trim();
    if (!content) throw new Error('引导指令内容不能为空');
    const item: SteeringMessage = {
      ...params, content, source: 'user', priority: 0, revision: 1, id: newId('steer'), createdAt: new Date().toISOString(),
    };
    if (this.inbox) this.inbox.push(item);
    else {
      const list = this.queues.get(item.sessionId) ?? [];
      list.push(item);
      this.queues.set(item.sessionId, list);
    }
    return item;
  }

  listPending(sessionId: string): SteeringMessage[] {
    return this.inbox?.pending(sessionId) ?? [...(this.queues.get(sessionId) ?? [])];
  }

  listUserPending(sessionId: string): SteeringMessage[] {
    return this.inbox?.listUserPending?.(sessionId) ?? this.listPending(sessionId)
      .filter(m => m.source !== 'async' && (m.mode === 'steer' || m.mode === 'follow_up'))
      .sort((a, b) => (b.priority ?? 0) - (a.priority ?? 0));
  }

  private localItem(sessionId: string, id: string, revision?: number) {
    if (this.inbox) throw new Error('Inbox does not support this mutation');
    const item = this.listUserPending(sessionId).find(m => m.id === id);
    if (!item) throw new SteeringError('NOT_FOUND', 'No pending user input');
    if (revision !== undefined && revision !== item.revision)
      throw new SteeringError('CONFLICT', 'Steering revision changed');
    return item;
  }

  update(sessionId: string, id: string, patch: SteeringPatch): SteeringMessage {
    this.assertEditable(sessionId, id);
    if (this.inbox?.update) return this.inbox.update(sessionId, id, patch);
    const item = this.localItem(sessionId, id, patch.expectedRevision);
    const content = (patch.content ?? item.content).trim();
    if (!content) throw new Error('Empty steering content');
    const mode = patch.mode ?? item.mode;
    const updated = { ...item, content, mode, revision: item.revision! + 1, priority: mode === 'steer' ? 0 : item.priority };
    const queue = this.queues.get(sessionId)!;
    queue[queue.indexOf(item)] = updated;
    return updated;
  }

  remove(sessionId: string, id: string, expectedRevision?: number): void {
    this.assertEditable(sessionId, id);
    if (this.inbox?.remove) return this.inbox.remove(sessionId, id, expectedRevision);
    this.localItem(sessionId, id, expectedRevision);
    this.accept(sessionId, [id], () => {});
  }

  promoteToPriorityFollowUp(sessionId: string, input: InterruptInput): SteeringMessage {
    if (input.existingSteerId !== undefined) this.assertEditable(sessionId, input.existingSteerId);
    if (this.inbox?.promotePriorityFollowUp) return this.inbox.promotePriorityFollowUp(sessionId, input);
    if (this.inbox) throw new Error('Inbox does not support interrupt');
    const priority = (this.listUserPending(sessionId)[0]?.priority ?? 0) + 1;
    const item = input.existingSteerId !== undefined
      ? this.update(sessionId, input.existingSteerId, {
          mode: 'follow_up',
          expectedRevision: input.expectedRevision,
          ...(input.content !== undefined ? { content: input.content } : {}),
        })
      : this.enqueue({ sessionId, mode: 'follow_up', content: input.content ?? '' });
    item.priority = priority;
    return item;
  }

  accept(sessionId: string, ids: string[], writeTurn: () => void, revisions?: ReadonlyMap<string, number>): void {
    if (!ids.length) return writeTurn();
    if (this.inbox) {
      const claim = this.claims.get(sessionId);
      if (claim?.revision !== undefined && ids.includes(claim.id)) revisions = new Map([[claim.id, claim.revision]]);
      return this.inbox.accept(sessionId, ids, writeTurn, revisions);
    }
    writeTurn();
    const rest = this.listPending(sessionId).filter(item => !ids.includes(item.id));
    if (rest.length) this.queues.set(sessionId, rest);
    else this.queues.delete(sessionId);
  }

  drainSteering(sessionId: string, write?: (item: SteeringMessage) => void): SteeringMessage[] {
    const drained = this.listPending(sessionId).filter(item => item.mode === 'steer')
      .map(item => ({ ...item, consumedAt: new Date().toISOString() }));
    if (this.inbox && !write) throw new Error('Durable steering requires a turn writer');
    const revisions = new Map<string, number>();
    for (const item of drained) if (item.revision !== undefined) revisions.set(item.id, item.revision);
    this.accept(sessionId, drained.map(item => item.id), () => drained.forEach(item => write?.(item)), revisions);
    return drained;
  }

  peekFollowUp(sessionId: string): SteeringMessage | undefined {
    return this.listUserPending(sessionId).find(item => item.mode === 'follow_up');
  }

  clear(sessionId: string): void {
    if (this.inbox) this.inbox.clearUserMessages(sessionId);
    else this.queues.delete(sessionId);
  }
}
