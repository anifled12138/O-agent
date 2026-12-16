import {
  computeDigest,
  computePrefixHash,
  newId,
  type EventEnvelope,
  type EventKind,
} from '@harness/protocol';

export type EventListener = (event: EventEnvelope) => void | Promise<void>;

/**
 * Append-only, tree-structured, content-addressed Event Store.
 * Supports tree-structured session branching and deterministic prefix-cache hashing.
 */
export class EventStore {
  private readonly events: EventEnvelope[] = [];
  private readonly byId = new Map<string, EventEnvelope>();
  private readonly listeners = new Set<EventListener>();
  private seqCounter = 0;

  constructor(private readonly runtimeId: string) {}

  append<T extends Record<string, unknown>>(params: {
    taskId: string;
    parentEventId?: string | null;
    nodeId?: string;
    kind: EventKind;
    payload: T;
  }): EventEnvelope<T> {
    const parentId = params.parentEventId ?? this.getLastEventId(params.taskId);
    const parent = parentId ? this.byId.get(parentId) : undefined;
    const seq = ++this.seqCounter;
    const timestamp = new Date().toISOString();
    const prefixHash = computePrefixHash(parent?.prefixHash ?? null, {
      kind: params.kind,
      nodeId: params.nodeId,
      payload: params.payload,
    });
    const baseRecord = {
      id: newId('evt'),
      taskId: params.taskId,
      parentEventId: parentId ?? null,
      nodeId: params.nodeId,
      seq,
      timestamp,
      originRuntimeId: this.runtimeId,
      kind: params.kind,
      payload: params.payload,
      prefixHash,
    };
    const event: EventEnvelope<T> = {
      ...baseRecord,
      digest: computeDigest(baseRecord),
    };
    this.events.push(event);
    this.byId.set(event.id, event);
    for (const listener of this.listeners) {
      try {
        void listener(event);
      } catch {
        // Observer failures never break append-only durability.
      }
    }
    return event;
  }

  /** Import externally synced events (idempotent by event ID & digest verification). */
  importEvents(incoming: EventEnvelope[]): number {
    let imported = 0;
    for (const evt of incoming) {
      if (this.byId.has(evt.id)) continue;
      const { digest, ...rest } = evt;
      const recomputed = computeDigest(rest);
      if (recomputed !== digest) {
        throw new Error(`Event integrity violation for ${evt.id}: digest mismatch`);
      }
      this.events.push(evt);
      this.byId.set(evt.id, evt);
      if (evt.seq > this.seqCounter) {
        this.seqCounter = evt.seq;
      }
      imported++;
    }
    return imported;
  }

  subscribe(listener: EventListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  getById(id: string): EventEnvelope | undefined {
    return this.byId.get(id);
  }

  getTaskEvents(taskId: string, afterSeq = 0): EventEnvelope[] {
    return this.events.filter((e) => e.taskId === taskId && e.seq > afterSeq);
  }

  /** Reconstruct linear ancestry from a branch tip back to root. */
  getBranchAncestry(tipEventId: string): EventEnvelope[] {
    const chain: EventEnvelope[] = [];
    let current = this.byId.get(tipEventId);
    const seen = new Set<string>();
    while (current && !seen.has(current.id)) {
      seen.add(current.id);
      chain.push(current);
      current = current.parentEventId ? this.byId.get(current.parentEventId) : undefined;
    }
    return chain.reverse();
  }

  getLastEventId(taskId: string): string | null {
    for (let i = this.events.length - 1; i >= 0; i--) {
      if (this.events[i].taskId === taskId) {
        return this.events[i].id;
      }
    }
    return null;
  }

  getAll(): EventEnvelope[] {
    return [...this.events];
  }
}
