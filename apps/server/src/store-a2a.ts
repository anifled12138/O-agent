import type { DatabaseSync } from 'node:sqlite';

/**
 * Reserved Track 6 standalone SQLite DAO (`feat/t6-a2a-mcp`).
 * Owns A2A peer registrations & inbound/outbound A2A task mappings.
 */
export class A2AStore {
  constructor(public readonly db: DatabaseSync) {
    // Tables initialized by Track 6.
  }
}
