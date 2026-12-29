import type { DatabaseSync } from 'node:sqlite';

/**
 * Reserved Track 2 standalone SQLite DAO (`feat/t2-code-intel-git`).
 * Owns Git worktree tracking & LSP workspace metadata tables.
 */
export class GitStore {
  constructor(public readonly db: DatabaseSync) {
    // Tables initialized by Track 2.
  }
}
