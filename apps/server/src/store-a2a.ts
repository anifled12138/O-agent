import type { DatabaseSync } from 'node:sqlite';
import { terminal } from '@harness/a2a';
import type { A2APeerRecord, A2ATaskSummary } from '@harness/protocol';

export type Peer = A2APeerRecord & { encryptedToken?: string };
export type Task = A2ATaskSummary & { runId?: string; remoteId?: string; messageId?: string };

export class A2AStore {
  constructor(public readonly db: DatabaseSync) {
    db.exec('CREATE TABLE IF NOT EXISTS a2a_peers(id TEXT PRIMARY KEY, data TEXT NOT NULL);' +
      'CREATE TABLE IF NOT EXISTS a2a_tasks(id TEXT PRIMARY KEY, message_id TEXT UNIQUE, data TEXT NOT NULL);');
  }

  listPeers(): Peer[] {
    return this.db.prepare('SELECT data FROM a2a_peers ORDER BY rowid DESC').all()
      .map(row => JSON.parse(String(row.data)));
  }

  peer(id: string): Peer | undefined {
    const row = this.db.prepare('SELECT data FROM a2a_peers WHERE id=?').get(id);
    return row && JSON.parse(String(row.data));
  }

  savePeer(peer: Peer) {
    this.db.prepare('INSERT INTO a2a_peers VALUES (?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data')
      .run(peer.id, JSON.stringify(peer));
    return this.peer(peer.id)!;
  }

  deletePeer(id: string) {
    this.db.prepare('DELETE FROM a2a_peers WHERE id=?').run(id);
    if (this.peer(id)) throw new Error('Peer still present');
  }

  task(id: string): Task | undefined {
    const row = this.db.prepare('SELECT data FROM a2a_tasks WHERE id=?').get(id);
    return row && JSON.parse(String(row.data));
  }

  byMessage(messageId: string): Task | undefined {
    const row = this.db.prepare('SELECT data FROM a2a_tasks WHERE message_id=?').get(messageId);
    return row && JSON.parse(String(row.data));
  }

  listTasks(): Task[] {
    return this.db.prepare('SELECT data FROM a2a_tasks ORDER BY rowid DESC LIMIT 100').all()
      .map(row => JSON.parse(String(row.data)));
  }

  private readonly listeners = new Map<string, Set<(task: Task) => void>>();

  subscribe(id: string, fn: (task: Task) => void) {
    const listeners = this.listeners.get(id) ?? new Set();
    listeners.add(fn);
    this.listeners.set(id, listeners);
    return () => {
      listeners.delete(fn);
      if (!listeners.size) this.listeners.delete(id);
    };
  }

  saveTask(task: Task): Task {
    const current = this.task(task.id);
    if (current && terminal(current.state)) return current;
    const next = { ...task, updatedAt: new Date().toISOString() };
    this.db.prepare('INSERT INTO a2a_tasks VALUES (?,?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data')
      .run(task.id, task.messageId ?? null, JSON.stringify(next));
    const saved = this.task(task.id)!;
    for (const fn of this.listeners.get(task.id) ?? []) fn(saved);
    return saved;
  }
}
