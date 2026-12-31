import { computeDigest, computePrefixHash, newId, type EventEnvelope, type EventKind } from '@harness/protocol';
import type { Scope } from './scope.js';

export type EventListener = (event: EventEnvelope) => void | Promise<void>;

/** A durable host supplies indexed reads and serializes parent selection with insertion. */
export interface EventJournal {
  transaction<T>(write: () => T): T;
  lastSeq(): number;
  lastId(taskId: string): string | null;
  get(id: string): EventEnvelope | undefined;
  read(taskId?: string, afterSeq?: number): EventEnvelope[];
  put(event: EventEnvelope): void;
}

function freeze<T>(value: T): T {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    for (const child of Object.values(value)) freeze(child);
    Object.freeze(value);
  }
  return value;
}

export class EventStore {
  private readonly byId = new Map<string, EventEnvelope>();
  private readonly heads = new Map<string, string>();
  private readonly listeners = new Set<EventListener>();
  private seqCounter = 0;
  private readonly pending: EventEnvelope[] = [];
  private notifying = false;
  private failures = 0;

  constructor(private readonly runtimeId: string, private readonly journal?: EventJournal) {}

  get observerFailures() { return this.failures; }

  private put(event: EventEnvelope) {
    if (this.journal) return this.journal.put(event);
    this.byId.set(event.id, event);
    this.heads.set(event.taskId, event.id);
    this.seqCounter = Math.max(this.seqCounter, event.seq);
  }

  append<T extends Record<string, unknown>>(params: {
    taskId: string;
    parentEventId?: string | null;
    nodeId?: string;
    kind: EventKind;
    payload: T;
  }): EventEnvelope<T> {
    // Snapshot the JSON representation before hashing; callers retain their own mutable objects.
    const payload: T = JSON.parse(JSON.stringify(params.payload));
    const write = () => {
      const parentId = params.parentEventId ?? this.getLastEventId(params.taskId);
      const parent = parentId ? this.getById(parentId) : undefined;
      if (parentId && !parent) throw new Error('Missing event parent: ' + parentId);
      const { taskId, kind, nodeId } = params;
      const base = {
        id: newId('evt'), taskId, parentEventId: parentId, nodeId,
        seq: (this.journal?.lastSeq() ?? this.seqCounter) + 1,
        timestamp: new Date().toISOString(), originRuntimeId: this.runtimeId, kind, payload,
        prefixHash: computePrefixHash(parent?.prefixHash ?? null, { kind, nodeId, payload }),
      };
      const event = freeze({ ...base, digest: computeDigest(base) });
      this.put(event);
      return event;
    };
    const event = this.journal ? this.journal.transaction(write) : write();
    this.notify(event);
    return event;
  }

  private notify(event: EventEnvelope) {
    this.pending.push(event);
    if (this.notifying) return;
    this.notifying = true;
    try {
      for (const next of this.pending) {
        for (const listener of [...this.listeners]) {
          try {
            const result = listener(next);
            if (result) void Promise.resolve(result).catch(() => { this.failures++; });
          } catch { this.failures++; }
        }
      }
    } finally {
      this.pending.length = 0;
      this.notifying = false;
    }
  }

  importEvents(incoming: EventEnvelope[]): number {
    const write = () => {
      const batch = new Map<string, EventEnvelope>();
      for (const evt of incoming) {
        const { digest, ...rest } = evt;
        const known = batch.get(evt.id) ?? this.getById(evt.id);
        if (computeDigest(rest) !== digest || (known && known.digest !== digest)) {
          throw new Error('Event integrity violation for ' + evt.id + ': digest mismatch');
        }
        if (known) continue;
        const parent = evt.parentEventId ? (batch.get(evt.parentEventId) ?? this.getById(evt.parentEventId)) : undefined;
        if (evt.parentEventId !== null && !parent) {
          throw new Error('Event integrity violation for ' + evt.id + ': missing parent ' + evt.parentEventId);
        }
        const expectedPrefix = computePrefixHash(parent?.prefixHash ?? null, {
          kind: evt.kind, nodeId: evt.nodeId, payload: evt.payload,
        });
        if (evt.prefixHash !== expectedPrefix) {
          throw new Error('Event integrity violation for ' + evt.id + ': prefixHash mismatch');
        }
        batch.set(evt.id, freeze(structuredClone(evt)));
      }
      for (const evt of batch.values()) this.put(evt);
      return batch.size;
    };
    return this.journal ? this.journal.transaction(write) : write();
  }

  subscribe(listener: EventListener, scope?: Scope): () => void {
    const entry: EventListener = (event) => listener(event);
    const unsubscribe = () => { this.listeners.delete(entry); };
    scope?.effect('event-subscription', unsubscribe);
    this.listeners.add(entry);
    return unsubscribe;
  }

  getById(id: string): EventEnvelope | undefined {
    return this.journal ? freeze(this.journal.get(id)) : this.byId.get(id);
  }

  getTaskEvents(taskId: string, afterSeq = 0): EventEnvelope[] {
    if (this.journal) return this.journal.read(taskId, afterSeq).map(freeze);
    return this.getAll().filter(e => e.taskId === taskId && e.seq > afterSeq);
  }

  getBranchAncestry(tipEventId: string): EventEnvelope[] {
    const chain: EventEnvelope[] = [];
    let current = this.getById(tipEventId);
    const seen = new Set<string>();
    while (current && !seen.has(current.id)) {
      seen.add(current.id);
      chain.push(current);
      current = current.parentEventId ? this.getById(current.parentEventId) : undefined;
    }
    return chain.reverse();
  }

  getLastEventId(taskId: string): string | null {
    return this.journal ? this.journal.lastId(taskId) : this.heads.get(taskId) ?? null;
  }

  getAll(): EventEnvelope[] {
    return this.journal ? this.journal.read().map(freeze) : [...this.byId.values()];
  }
}
