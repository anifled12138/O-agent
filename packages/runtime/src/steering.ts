import { newId, type SteeringMessage } from '@harness/protocol';

/**
 * Pi-Agent / Claude-Code inspired Steering & Follow-Up Queue.
 * - `steer`: injected at the next safe tool/step boundary inside an active run.
 * - `follow_up`: queued to run automatically right after the current run reaches a terminal state.
 */
export class SteeringQueue {
  private readonly queues = new Map<string, SteeringMessage[]>();

  enqueue(params: {
    sessionId: string;
    runId?: string;
    mode: 'steer' | 'follow_up';
    content: string;
  }): SteeringMessage {
    const clean = params.content.trim();
    if (!clean) {
      throw new Error('引导指令内容不能为空');
    }
    const item: SteeringMessage = {
      id: newId('steer'),
      sessionId: params.sessionId,
      runId: params.runId,
      mode: params.mode,
      content: clean,
      createdAt: new Date().toISOString(),
    };
    const list = this.queues.get(params.sessionId) ?? [];
    list.push(item);
    this.queues.set(params.sessionId, list);
    return item;
  }

  /**
   * Drains all pending `steer` messages for the given session, marking them consumed.
   * Leaves `follow_up` messages untouched until the current run finishes.
   */
  drainSteering(sessionId: string): SteeringMessage[] {
    const list = this.queues.get(sessionId);
    if (!list || list.length === 0) return [];
    const now = new Date().toISOString();
    const drained: SteeringMessage[] = [];
    const remaining: SteeringMessage[] = [];
    for (const item of list) {
      if (item.mode === 'steer') {
        drained.push({ ...item, consumedAt: now });
      } else {
        remaining.push(item);
      }
    }
    if (remaining.length > 0) this.queues.set(sessionId, remaining);
    else this.queues.delete(sessionId);
    return drained;
  }

  /** Shifts the next queued `follow_up` message for a session. */
  shiftFollowUp(sessionId: string): SteeringMessage | undefined {
    const list = this.queues.get(sessionId);
    if (!list || list.length === 0) return undefined;
    const idx = list.findIndex((m) => m.mode === 'follow_up');
    if (idx < 0) return undefined;
    const [picked] = list.splice(idx, 1);
    if (list.length === 0) this.queues.delete(sessionId);
    return { ...picked, consumedAt: new Date().toISOString() };
  }

  requeueFollowUp(item: SteeringMessage): void {
    const queue = this.queues.get(item.sessionId) ?? [];
    queue.unshift({ ...item, consumedAt: undefined });
    this.queues.set(item.sessionId, queue);
  }

  listPending(sessionId: string): SteeringMessage[] {
    return [...(this.queues.get(sessionId) ?? [])];
  }

  clear(sessionId: string): void {
    this.queues.delete(sessionId);
  }
}
