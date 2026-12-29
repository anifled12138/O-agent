import type { DatabaseSync } from 'node:sqlite';

/**
 * Unattended Cloud Triggers, IM Notification Channels & Ops Logs SQLite DAO (Phase 2 — Track 10 exclusive territory).
 * Pre-mounted as `store.ops` on `HarnessStore` so Track 10 never touches `store.ts`.
 */
export class OpsStore {
  constructor(public readonly db: DatabaseSync) {
    // Track 10 initializes `ops_triggers`, `ops_trigger_deliveries`,
    // `ops_notification_channels`, `ops_notification_logs`, and `ops_approval_tokens` here.
  }
}
