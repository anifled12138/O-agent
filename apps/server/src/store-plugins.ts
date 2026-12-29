import type { DatabaseSync } from 'node:sqlite';
import type { PluginKvItem } from '@harness/protocol';

export const DEFAULT_PLUGIN_KV_QUOTA_BYTES = 5 * 1024 * 1024;
const MAX_KV_KEY_LENGTH = 160;
const MAX_KV_VALUE_BYTES = 512 * 1024;

/**
 * Plugin Lifecycle, Settings & Private KV Store (Phase 2 — Track 9 exclusive territory;
 * KV read/write contract is pre-stabilized here so Track 8 UI Plugins can consume it conflict-free).
 */
export class PluginsStore {
  constructor(public readonly db: DatabaseSync) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS plugin_bundle_versions (
        plugin_id TEXT NOT NULL,
        version TEXT NOT NULL,
        digest_sha256 TEXT NOT NULL,
        manifest_json TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'archived',
        is_active INTEGER NOT NULL DEFAULT 0,
        installed_at TEXT NOT NULL,
        changelog TEXT,
        incompatible_reason TEXT,
        PRIMARY KEY (plugin_id, version)
      );
      CREATE INDEX IF NOT EXISTS idx_plugin_versions_active
        ON plugin_bundle_versions(plugin_id, is_active);

      CREATE TABLE IF NOT EXISTS plugin_bundle_settings (
        plugin_id TEXT PRIMARY KEY,
        settings_json TEXT NOT NULL DEFAULT '{}',
        encrypted_secrets_json TEXT NOT NULL DEFAULT '{}',
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS plugin_kv_store (
        plugin_id TEXT NOT NULL,
        key TEXT NOT NULL,
        value_json TEXT NOT NULL,
        byte_size INTEGER NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (plugin_id, key)
      );
      CREATE INDEX IF NOT EXISTS idx_plugin_kv_plugin ON plugin_kv_store(plugin_id);
    `);
  }

  private assertValidId(pluginId: string): void {
    if (!pluginId || typeof pluginId !== 'string' || !/^[a-zA-Z0-9:._-]{2,64}$/.test(pluginId)) {
      throw new Error('非法的插件 ID');
    }
  }

  private assertValidKey(key: string): void {
    if (!key || typeof key !== 'string' || key.length > MAX_KV_KEY_LENGTH || /[\0\r\n]/.test(key)) {
      throw new Error('非法的插件存储键名');
    }
  }

  kvUsageBytes(pluginId: string): number {
    this.assertValidId(pluginId);
    const row = this.db
      .prepare('SELECT COALESCE(SUM(byte_size), 0) AS total FROM plugin_kv_store WHERE plugin_id = ?')
      .get(pluginId) as { total?: number } | undefined;
    return Number(row?.total ?? 0);
  }

  kvGet(pluginId: string, key: string): PluginKvItem | undefined {
    this.assertValidId(pluginId);
    this.assertValidKey(key);
    const row = this.db
      .prepare('SELECT key, value_json, byte_size, updated_at FROM plugin_kv_store WHERE plugin_id = ? AND key = ?')
      .get(pluginId, key) as
      | { key: string; value_json: string; byte_size: number; updated_at: string }
      | undefined;
    if (!row) return undefined;
    return {
      key: row.key,
      value: JSON.parse(row.value_json),
      byteSize: Number(row.byte_size),
      updatedAt: row.updated_at,
    };
  }

  kvList(pluginId: string, limit = 200): PluginKvItem[] {
    this.assertValidId(pluginId);
    const rows = this.db
      .prepare(
        'SELECT key, value_json, byte_size, updated_at FROM plugin_kv_store WHERE plugin_id = ? ORDER BY updated_at DESC LIMIT ?',
      )
      .all(pluginId, Math.max(1, Math.min(limit, 500))) as Array<{
      key: string;
      value_json: string;
      byte_size: number;
      updated_at: string;
    }>;
    return rows.map((row) => ({
      key: row.key,
      value: JSON.parse(row.value_json),
      byteSize: Number(row.byte_size),
      updatedAt: row.updated_at,
    }));
  }

  kvSet(
    pluginId: string,
    key: string,
    value: unknown,
    quotaBytes = DEFAULT_PLUGIN_KV_QUOTA_BYTES,
  ): PluginKvItem {
    this.assertValidId(pluginId);
    this.assertValidKey(key);
    const serialized = JSON.stringify(value === undefined ? null : value);
    const byteSize = Buffer.byteLength(serialized, 'utf8');
    if (byteSize > MAX_KV_VALUE_BYTES) {
      throw new Error(`单条插件存储超过上限 (${MAX_KV_VALUE_BYTES} bytes)`);
    }
    const existing = this.kvGet(pluginId, key);
    const currentTotal = this.kvUsageBytes(pluginId) - (existing?.byteSize ?? 0);
    if (currentTotal + byteSize > quotaBytes) {
      throw new Error(`插件私有存储空间已达配额上限 (${quotaBytes} bytes)`);
    }
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO plugin_kv_store (plugin_id, key, value_json, byte_size, updated_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(plugin_id, key) DO UPDATE SET
           value_json = excluded.value_json,
           byte_size = excluded.byte_size,
           updated_at = excluded.updated_at`,
      )
      .run(pluginId, key, serialized, byteSize, now);
    const saved = this.kvGet(pluginId, key);
    if (!saved || JSON.stringify(saved.value) !== serialized) {
      throw new Error('插件 KV 写入回读校验失败');
    }
    return saved;
  }

  kvDelete(pluginId: string, key: string): boolean {
    this.assertValidId(pluginId);
    this.assertValidKey(key);
    const res = this.db
      .prepare('DELETE FROM plugin_kv_store WHERE plugin_id = ? AND key = ?')
      .run(pluginId, key);
    return Number(res.changes) > 0;
  }

  kvPurge(pluginId: string): void {
    this.assertValidId(pluginId);
    this.db.prepare('DELETE FROM plugin_kv_store WHERE plugin_id = ?').run(pluginId);
  }
}
