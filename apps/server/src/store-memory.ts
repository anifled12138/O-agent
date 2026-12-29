import type { DatabaseSync } from 'node:sqlite';

/**
 * Reserved Track 5 standalone SQLite DAO (`feat/t5-memory-auto`).
 * Owns 3-tier persistent Memory records & `evolution_inbox` auto-distillation queue.
 */
export class MemoryStore {
  constructor(public readonly db: DatabaseSync) {
    // Tables initialized by Track 5.
  }
}
