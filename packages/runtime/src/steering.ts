import { newId, type SteeringMessage } from '@harness/protocol';

export interface SteeringInbox {
  push(item: SteeringMessage): void;
  pending(sessionId: string): SteeringMessage[];
  accept(sessionId: string, ids: string[], writeTurn: () => void): void;
  clearUserMessages(sessionId: string): void;
}

/** Server uses the shared inbox. Standalone hosts can keep a process-local queue. */
export class SteeringQueue {
  private readonly queues = new Map<string, SteeringMessage[]>();
  constructor(private readonly inbox?: SteeringInbox) {}

  enqueue(params: Pick<SteeringMessage, 'sessionId' | 'mode' | 'content' | 'runId'>): SteeringMessage {
    const content = params.content.trim();
    if (!content) throw new Error('引导指令内容不能为空');
    const item = { ...params, content, id: newId('steer'), createdAt: new Date().toISOString() };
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

  accept(sessionId: string, ids: string[], writeTurn: () => void): void {
    if (!ids.length) return writeTurn();
    if (this.inbox) return this.inbox.accept(sessionId, ids, writeTurn);
    writeTurn();
    const rest = this.listPending(sessionId).filter(item => !ids.includes(item.id));
    if (rest.length) this.queues.set(sessionId, rest);
    else this.queues.delete(sessionId);
  }

  drainSteering(sessionId: string, write?: (item: SteeringMessage) => void): SteeringMessage[] {
    const drained = this.listPending(sessionId).filter(item => item.mode === 'steer')
      .map(item => ({ ...item, consumedAt: new Date().toISOString() }));
    if (this.inbox && !write) throw new Error('Durable steering requires a turn writer');
    this.accept(sessionId, drained.map(item => item.id), () => drained.forEach(item => write?.(item)));
    return drained;
  }

  peekFollowUp(sessionId: string): SteeringMessage | undefined {
    return this.listPending(sessionId).find(item => item.mode === 'follow_up');
  }

  clear(sessionId: string): void {
    if (this.inbox) this.inbox.clearUserMessages(sessionId);
    else this.queues.delete(sessionId);
  }
}
