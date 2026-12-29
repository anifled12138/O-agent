import type { DatabaseSync } from 'node:sqlite';

/**
 * Reserved Track 3 standalone SQLite DAO (`feat/t3-subagent-tier`).
 * Owns custom Subagent role profiles & multi-agent task records.
 */
export class AgentsStore {
  constructor(public readonly db: DatabaseSync) {
    // Tables initialized by Track 3.
  }
}
