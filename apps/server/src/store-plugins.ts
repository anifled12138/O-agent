import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import type { PluginOperationView, PluginRegistryItemView } from '@harness/protocol';
import type { DatabaseSync } from 'node:sqlite';
import type { PluginKvItem, PluginVersionRecord, PluginVersionStatus, PluginPublicSettingsView } from '@harness/protocol';

import type { PluginBundleManifest } from './plugin-bundle.js';

export type Binding = Pick<PluginRegistryItemView, 'id' | 'origin' | 'desiredState' | 'desiredVersion' |
  'overrideBundleId' | 'generation'> & { deprecated: boolean; updatedAt: string };

export interface BundleVersion extends PluginVersionRecord {
  manifest: PluginBundleManifest;
}

export interface BundleSettings {
  values: PluginPublicSettingsView['values'];
  encrypted: Record<string, string>;
  updatedAt?: string;
}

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
      CREATE TABLE IF NOT EXISTS extension_calls (
        id TEXT PRIMARY KEY, plugin TEXT NOT NULL, capability TEXT NOT NULL, grant_id TEXT NOT NULL,
        session TEXT, workflow TEXT, status TEXT NOT NULL, charged INTEGER NOT NULL, created TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS extension_usage ON extension_calls(grant_id,status);
      CREATE TABLE IF NOT EXISTS extension_jobs (
        id TEXT PRIMARY KEY, plugin TEXT NOT NULL, revision TEXT NOT NULL, workflow TEXT NOT NULL,
        event_id TEXT NOT NULL, session TEXT NOT NULL, status TEXT NOT NULL, detail TEXT, created TEXT NOT NULL,
        UNIQUE(plugin, revision, workflow, event_id)
      );
      CREATE TABLE IF NOT EXISTS extension_inputs (
        id TEXT PRIMARY KEY, payload TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS extension_progress (
        binding TEXT PRIMARY KEY, cursor INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS extension_state (
        binding TEXT NOT NULL, session TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY(binding,session)
      );
      CREATE TABLE IF NOT EXISTS plugin_bindings (
        plugin_id TEXT PRIMARY KEY, origin TEXT NOT NULL, desired_state TEXT NOT NULL,
        selected_version TEXT, override_bundle_id TEXT, generation INTEGER NOT NULL DEFAULT 1,
        deprecated INTEGER NOT NULL DEFAULT 0, updated_at TEXT NOT NULL
      );
      CREATE UNIQUE INDEX IF NOT EXISTS idx_plugin_override ON plugin_bindings(override_bundle_id);
      CREATE TABLE IF NOT EXISTS plugin_operations (
        id TEXT PRIMARY KEY, plugin_id TEXT NOT NULL, action TEXT NOT NULL, status TEXT NOT NULL,
        expected_generation INTEGER, resulting_generation INTEGER, detail_json TEXT, error TEXT,
        created_at TEXT NOT NULL, completed_at TEXT
      );
      CREATE TABLE IF NOT EXISTS plugin_health_events (
        id TEXT PRIMARY KEY, plugin_id TEXT NOT NULL, level TEXT NOT NULL,
        message TEXT NOT NULL, created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_plugin_health ON plugin_health_events(plugin_id, level);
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

      CREATE UNIQUE INDEX IF NOT EXISTS idx_plugin_selected
        ON plugin_bundle_versions(plugin_id) WHERE is_active = 1;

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
    const columns = new Set(db.prepare('PRAGMA table_info(plugin_bundle_versions)').all().map(row => row.name));
    for (const [name, definition] of Object.entries({
      disposition: "TEXT NOT NULL DEFAULT 'normal'", delete_after: 'TEXT', deprecation_reason: 'TEXT',
    })) {
      if (!columns.has(name)) db.exec(`ALTER TABLE plugin_bundle_versions ADD COLUMN ${name} ${definition}`);
    }
  }

  // Never hold a SQLite transaction across asynchronous kernel or filesystem work.
  atomic<T>(fn: () => T): T {
    this.db.exec('SAVEPOINT plugin_change');
    try {
      const result = fn();
      this.db.exec('RELEASE plugin_change');
      return result;
    } catch (err) {
      this.db.exec('ROLLBACK TO plugin_change; RELEASE plugin_change');
      throw err;
    }
  }

  // Legacy manager calls commit immediately. The coordinator commits all affected
  // bindings together after runtime verification, including compensating toggles.
  readonly coordinated = new AsyncLocalStorage<boolean>();

  syncSelection(id: string, enabled: boolean) {
    if (this.coordinated.getStore()) return;
    const version = this.versions(id).find(v => v.isActive)?.version;
    if (!version) throw Error('Missing selected plugin version');
    const bindings = this.bindings();
    if (!bindings.some(b => b.id === id)) {
      this.saveBinding({ id, origin: 'custom', desiredState: enabled ? 'enabled' : 'disabled',
        desiredVersion: version, generation: 1, deprecated: false, updatedAt: new Date().toISOString() });
    }
    for (const b of bindings) {
      if (b.id !== id && b.overrideBundleId !== id) continue;
      if (b.overrideBundleId === id && (b.desiredState === 'enabled') !== enabled)
        throw Error('Toggle this override through the system plugin');
      const desiredState = enabled ? 'enabled' : 'disabled';
      if (version === b.desiredVersion && desiredState === b.desiredState) continue;
      this.saveBinding({ ...b, desiredVersion: version, desiredState, deprecated: !enabled && b.deprecated,
        generation: b.generation + 1, updatedAt: new Date().toISOString() });
    }
  }

  bindings(): Binding[] {
    return this.db.prepare('SELECT * FROM plugin_bindings').all().map(r => ({
      id: String(r.plugin_id), origin: r.origin as Binding['origin'], desiredState: r.desired_state as Binding['desiredState'],
      desiredVersion: r.selected_version as string || undefined, overrideBundleId: r.override_bundle_id as string || undefined,
      generation: Number(r.generation), deprecated: !!r.deprecated, updatedAt: String(r.updated_at),
    }));
  }

  saveBinding(b: Binding) {
    this.db.prepare(`INSERT INTO plugin_bindings
      (plugin_id,origin,desired_state,selected_version,override_bundle_id,generation,deprecated,updated_at)
      VALUES (?,?,?,?,?,?,?,?) ON CONFLICT(plugin_id) DO UPDATE SET
      origin=excluded.origin, desired_state=excluded.desired_state, selected_version=excluded.selected_version,
      override_bundle_id=excluded.override_bundle_id, generation=excluded.generation,
      deprecated=excluded.deprecated, updated_at=excluded.updated_at`)
      .run(b.id, b.origin, b.desiredState, b.desiredVersion ?? null, b.overrideBundleId ?? null,
        b.generation, Number(b.deprecated), b.updatedAt);
    const row = this.bindings().find(r => r.id === b.id);
    if (!row || (Object.keys(row) as (keyof Binding)[]).some(k => row[k] !== b[k]))
      throw Error('Plugin binding verification failed');
  }

  operation(id: string): PluginOperationView | undefined {
    const r = this.db.prepare('SELECT * FROM plugin_operations WHERE id=?').get(id);
    if (!r) return;
    return { id, pluginId: String(r.plugin_id), action: String(r.action), status: r.status as PluginOperationView['status'],
      expectedGeneration: r.expected_generation == null ? undefined : Number(r.expected_generation),
      resultingGeneration: r.resulting_generation == null ? undefined : Number(r.resulting_generation),
      error: r.error as string || undefined, createdAt: String(r.created_at), completedAt: r.completed_at as string || undefined };
  }

  recordOperation(o: PluginOperationView, detail?: object) {
    this.db.prepare(`INSERT INTO plugin_operations
      (id,plugin_id,action,status,expected_generation,resulting_generation,detail_json,error,created_at,completed_at)
      VALUES (?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET status=excluded.status,
      resulting_generation=excluded.resulting_generation,error=excluded.error,completed_at=excluded.completed_at,
      detail_json=COALESCE(excluded.detail_json,plugin_operations.detail_json)`)
      .run(o.id, o.pluginId, o.action, o.status, o.expectedGeneration ?? null, o.resultingGeneration ?? null,
        detail ? JSON.stringify(detail) : null, o.error ?? null, o.createdAt, o.completedAt ?? null);
    const saved = this.operation(o.id);
    if (!saved || (Object.keys(saved) as (keyof PluginOperationView)[]).some(k => o[k] !== saved[k]))
      throw Error('Plugin operation verification failed');
    return saved;
  }

  recordError(id: string, error: string) {
    const key = randomUUID();
    this.db.prepare('INSERT INTO plugin_health_events VALUES (?,?,?,?,?)')
      .run(key, id, 'error', error, new Date().toISOString());
    if (this.db.prepare('SELECT message FROM plugin_health_events WHERE id=?').get(key)?.message !== error)
      throw Error('Plugin error verification failed');
  }

  errors(id: string) {
    const row = this.db.prepare(`SELECT COUNT(*) AS total, MAX(created_at) AS updated
      FROM plugin_health_events WHERE plugin_id=? AND level='error'`).get(id)!;
    return { count: Number(row.total), updated: row.updated as string | undefined };
  }

  pluginIds(): string[] {
    return this.db.prepare('SELECT DISTINCT plugin_id FROM plugin_bundle_versions ORDER BY plugin_id')
      .all().map(row => String(row.plugin_id));
  }

  versions(id: string): BundleVersion[] {
    return this.db.prepare(
      'SELECT * FROM plugin_bundle_versions WHERE plugin_id = ? ORDER BY installed_at DESC, rowid DESC',
    ).all(id).map(row => {
      const manifest: PluginBundleManifest = JSON.parse(String(row.manifest_json));
      return {
        pluginId: id, version: String(row.version), manifest,
        digestSha256: String(row.digest_sha256), engineVersion: manifest.engineVersion,
        status: row.status as PluginVersionStatus, isActive: row.is_active === 1,
        installedAt: String(row.installed_at), changelog: manifest.changelog,
        incompatibleReason: row.incompatible_reason ? String(row.incompatible_reason) : undefined,
        disposition: row.disposition as BundleVersion['disposition'],
        deleteAfter: row.delete_after == null ? undefined : String(row.delete_after),
        deprecationReason: row.deprecation_reason == null ? undefined : String(row.deprecation_reason),
      };
    });
  }

  version(id: string, version: string): BundleVersion {
    const row = this.versions(id).find(v => v.version === version);
    if (!row) throw new Error('插件版本不存在');
    return row;
  }

  // Never update the digest of an existing version, including on re-import.
  insertVersion(manifest: PluginBundleManifest, digest: string): BundleVersion {
    this.db.prepare(`INSERT INTO plugin_bundle_versions
      (plugin_id, version, digest_sha256, manifest_json, status, installed_at, changelog)
      VALUES (?, ?, ?, ?, 'quarantined', ?, ?)`).run(manifest.id, manifest.version, digest,
        JSON.stringify(manifest), new Date().toISOString(), manifest.changelog ?? null);
    const row = this.version(manifest.id, manifest.version);
    if (row.digestSha256 !== digest) throw new Error('版本摘要回读失败');
    return row;
  }

  mark(id: string, version: string, status: PluginVersionStatus, reason?: string): void {
    if (status === 'active') {
      this.db.prepare(`UPDATE plugin_bundle_versions SET status='archived', is_active=0
        WHERE plugin_id=? AND is_active=1`).run(id);
    }
    if (status === 'pending_approval') {
      this.db.prepare(`UPDATE plugin_bundle_versions SET status='quarantined'
        WHERE plugin_id=? AND status='pending_approval'`).run(id);
    }
    this.db.prepare(`UPDATE plugin_bundle_versions SET status=?,is_active=?,incompatible_reason=?
      WHERE plugin_id=? AND version=?`).run(status, Number(status === 'active'), reason ?? null, id, version);
    const row = this.version(id, version);
    if (row.status !== status || row.isActive !== (status === 'active')) throw new Error('插件状态回读失败');
  }

  forgetVersion(id: string, version: string): void {
    this.db.prepare('DELETE FROM plugin_bundle_versions WHERE plugin_id=? AND version=? AND is_active=0')
      .run(id, version);
    if (this.versions(id).some(v => v.version === version)) throw new Error('清理归档失败');
  }

  markPendingDelete(id: string, version: string, options: {
    disposition?: BundleVersion['disposition']; deleteAfter?: string; reason?: string;
  }) {
    return this.atomic(() => {
      const prior = this.version(id, version);
      if (prior.isActive) throw Error('不能标记删除当前版本');
      const disposition = options.disposition ?? prior.disposition ?? 'normal';
      if (!['normal', 'broken', 'unsatisfactory'].includes(disposition)) throw Error('Invalid disposition');
      if (options.deleteAfter !== undefined && !Number.isFinite(Date.parse(options.deleteAfter))) throw Error('Invalid deleteAfter');
      const reason = options.reason ?? prior.deprecationReason;
      this.db.prepare(`UPDATE plugin_bundle_versions SET status='pending_delete', disposition=?,
        delete_after=?, deprecation_reason=? WHERE plugin_id=? AND version=? AND is_active=0`)
        .run(disposition, options.deleteAfter ?? null, reason ?? null, id, version);
      const row = this.version(id, version);
      if (row.isActive || row.status !== 'pending_delete' || row.disposition !== disposition ||
          row.deleteAfter !== options.deleteAfter || row.deprecationReason !== reason) throw Error('待删除状态回读失败');
      return row;
    });
  }

  restoreArchived(id: string, version: string) {
    return this.atomic(() => {
      const prior = this.version(id, version);
      if (prior.isActive || prior.status !== 'pending_delete') throw Error('只能恢复非当前的待删除版本');
      this.db.prepare(`UPDATE plugin_bundle_versions SET status='archived', delete_after=NULL,
        deprecation_reason=NULL WHERE plugin_id=? AND version=? AND is_active=0`).run(id, version);
      const row = this.version(id, version);
      if (row.isActive || row.status !== 'archived' || row.deleteAfter || row.deprecationReason) throw Error('恢复版本回读失败');
      return row;
    });
  }

  settings(id: string): BundleSettings {
    const row = this.db.prepare('SELECT * FROM plugin_bundle_settings WHERE plugin_id=?').get(id);
    return row ? {
      values: JSON.parse(String(row.settings_json)),
      encrypted: JSON.parse(String(row.encrypted_secrets_json)),
      updatedAt: String(row.updated_at),
    } : { values: {}, encrypted: {} };
  }

  saveSettings(id: string, settings: BundleSettings): void {
    const { values, encrypted } = settings;
    this.db.prepare(`INSERT INTO plugin_bundle_settings(plugin_id,settings_json,encrypted_secrets_json,updated_at)
      VALUES (?,?,?,?) ON CONFLICT(plugin_id) DO UPDATE SET settings_json=excluded.settings_json,
      encrypted_secrets_json=excluded.encrypted_secrets_json,updated_at=excluded.updated_at`)
      .run(id, JSON.stringify(values), JSON.stringify(encrypted), new Date().toISOString());
    const saved = this.settings(id);
    if (JSON.stringify(saved.values) !== JSON.stringify(values) || JSON.stringify(saved.encrypted) !== JSON.stringify(encrypted))
      throw new Error('插件配置回读失败');
  }

  purgeData(id: string): void {
    this.atomic(() => {
      this.kvPurge(id);
      this.db.prepare('DELETE FROM plugin_bundle_settings WHERE plugin_id=?').run(id);
      if (this.settings(id).updatedAt || this.kvList(id, 1).length) throw new Error('插件数据清除失败');
    });
  }

  removeBundle(id: string): void {
    this.purgeData(id);
    this.db.prepare('DELETE FROM plugin_bundle_versions WHERE plugin_id=?').run(id);
    if (this.versions(id).length) throw new Error('插件版本清除失败');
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
