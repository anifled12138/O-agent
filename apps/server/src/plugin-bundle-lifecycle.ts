import { computeDigest } from '@harness/protocol';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import type { PluginBundleLifecycleSummary, PluginUpgradePreview } from '@harness/protocol';
import type { PluginVersionDeprecation, PluginVersionPruneOptions, PluginVersionPruneResult, PluginVersionStatus } from '@harness/protocol';
import { VersionRetentionPolicyStore, deletionTime, nonnegative, object } from './plugin-version-retention.js';
import type { Microkernel } from '@harness/kernel';
import type { SecretVault } from '@harness/provider';
import type { HarnessStore, StoredCustomTool } from './store.js';
import { legacyBundleKey, readToolSecrets } from './legacy-tool-import.js';
import { bundleSecretKey } from './plugin-bundle-grants.js';
import type { WorkspacePresetScript } from './plugins/trace-crystallizer.js';
import { DEFAULT_PLUGIN_KV_QUOTA_BYTES, type BundleVersion } from './store-plugins.js';
import { dependency, permissionDiff, satisfiesVersion } from './plugins/extensions/track9-plugin-lifecycle.js';
import {
  BundleArchive, digest, directory, packageFiles, prepare, snapshot, type Files,
} from './plugin-bundle-archive.js';
import { BundleRuntime } from './plugin-bundle-runtime.js';
import type {
  InternalBundleRecord, LoadedPluginBundleView, PluginBundleChangeEvent, PluginBundleManifest, PortablePluginBundlePackage,
} from './plugin-bundle-types.js';

// The manager serializes mutations. Only publish a selection after both kernel and SQLite agree.
export class BundleLifecycle {
  private readonly bundles = new Map<string, InternalBundleRecord>();
  readonly runtime: BundleRuntime;
  readonly archive: BundleArchive;
  readonly retention: VersionRetentionPolicyStore;

  constructor(
    private readonly kernel: Microkernel,
    private readonly store: HarnessStore,
    private readonly pluginsRootDir: string,
    private readonly vault: SecretVault | undefined,
    private readonly notifyChange: (event: PluginBundleChangeEvent) => void,
    drainTimeoutMs?: number,
  ) {
    // Uninstall retires the selected record but preserves its immutable archive and user data.
    kernel.provideService(kernel.rootScope, 'plugins.retireBundle', <T>(id: string, version: string, commit: () => T) => {
      if (this.kernel.getPluginState(id) !== 'unmounted' || this.getEnabledOverrides()[id] !== false ||
          this.bundles.get(id)?.manifest.version !== version) throw Error('Bundle changed during uninstall');
      const result = commit();
      this.bundles.delete(id);
      this.notifyChange({ kind: 'deleted', pluginId: id });
      return result;
    });
    this.archive = new BundleArchive(pluginsRootDir, store.plugins);
    this.retention = new VersionRetentionPolicyStore(store);
    this.runtime = new BundleRuntime(kernel, store, this.bundles, vault, drainTimeoutMs);
  }

  getEnabledOverrides(): Record<string, boolean> {
    return this.store.getSetting<Record<string, boolean>>('plugin_bundle_overrides', {});
  }

  private setEnabledOverride(id: string, enabled: boolean): void {
    const cur = this.getEnabledOverrides();
    cur[id] = enabled;
    this.store.setSetting('plugin_bundle_overrides', cur);
    this.dao.syncSelection(id, enabled);
    if (this.getEnabledOverrides()[id] !== enabled) throw new Error('启用状态保存失败');
  }

  private get dao() { return this.store.plugins; }

  async migrateDirectory(dir: string) {
    const files = await snapshot(dir);
    const { manifest } = prepare(files, dir);
    const { id } = manifest;
    if (this.dao.versions(id).length || this.kernel.getPluginState(id) !== 'unmounted')
      throw new Error('旧版插件与现有记录冲突');
    await this.archive.migrateDirectory(dir, manifest, digest(files), () =>
      this.setEnabledOverride(id, this.getEnabledOverrides()[id] ?? true));
  }

  async restore() {
    await directory(this.pluginsRootDir, true);
    await this.archive.recoverDeletions();
    for (const item of await fs.readdir(this.pluginsRootDir, { withFileTypes: true })) {
      if (!item.isDirectory() || item.name.toLowerCase() === '.dev') continue;
      const dir = path.join(this.pluginsRootDir, item.name);
      try {
        if ((await fs.readdir(dir)).includes('plugin.json')) await this.migrateDirectory(dir);
      } catch (err) {
        console.warn('插件迁移失败，已跳过', item.name, String(err));
      }
    }

    const remaining = new Map<string, InternalBundleRecord>();
    for (const id of this.dao.pluginIds()) {
      const row = this.dao.versions(id).find(v => v.isActive);
      if (!row) continue;
      try {
        const { rec } = await this.archive.checked(row);
        remaining.set(id, rec);
      } catch (err) {
        this.markVersion(id, row.version, 'quarantined', String(err));
      }
    }
    // Restore prerequisites first, independently of directory/installation order.
    while (remaining.size) {
      let progressed = false;
      for (const [id, rec] of remaining) {
        const { version } = rec.manifest;
        const reason = this.incompatibility(rec.manifest, true);
        if (reason) continue;
        remaining.delete(id);
        progressed = true;
        try {
          if (this.kernel.getPluginState(id) !== 'unmounted') throw new Error('插件 ID 冲突');
          if (this.getEnabledOverrides()[id] !== false)
            await this.runtime.mountRecord(rec, !!this.incompatibility(rec.manifest));
          this.bundles.set(id, rec);
          this.notifyChange({ kind: 'loaded', pluginId: id, version });
        } catch (err) {
          this.markVersion(id, version, 'quarantined', String(err));
        }
      }
      if (!progressed) {
        for (const [id, rec] of remaining) {
          this.markVersion(id, rec.manifest.version, 'incompatible', this.incompatibility(rec.manifest));
        }
        break;
      }
    }
  }

  incompatibility(m: PluginBundleManifest, restoring = false): string | undefined {
    try {
      const engine = process.env.O_AGENT_ENGINE_VERSION ?? '2.3.0';
      if (m.engineVersion !== undefined && !satisfiesVersion(engine, m.engineVersion))
        return '宿主版本 ' + engine + ' 不满足 ' + m.engineVersion;
      for (const raw of m.requires ?? []) {
        const { id, range } = dependency(raw);
        const service = id.startsWith('service:') ? id.slice(8) : id;
        const version = this.bundles.get(id)?.manifest.version;
        const present = id.startsWith('service:') ? this.kernel.services.has(service)
          : this.kernel.getPluginState(id) === 'mounted' || this.kernel.services.has(id);
        // Only an already-selected bundle may wait on a verified but disabled prerequisite at boot.
        if (id === m.id || (!present && !(restoring && version))) return '缺少已挂载依赖：' + id;
        if (range && (!version || !satisfiesVersion(version, range))) return '依赖不满足：' + raw;
        const visited = new Set<string>();
        const reachesSelf = (name: string): boolean => {
          if (name === m.id) return true;
          if (visited.has(name)) return false;
          visited.add(name);
          return this.bundles.get(name)?.manifest.requires?.some(r => reachesSelf(dependency(r).id)) ?? false;
        };
        if (reachesSelf(id)) return '插件依赖循环：' + id;
      }
      for (const { manifest } of this.bundles.values()) {
        for (const raw of manifest.requires ?? []) {
          const { id, range } = dependency(raw);
          if (id === m.id && range && !satisfiesVersion(m.version, range))
            return '无法满足 ' + manifest.id + ' 的依赖：' + raw;
        }
      }
    } catch { return '无效的 SemVer 范围或插件依赖'; }
  }

  private preview(m: PluginBundleManifest): PluginUpgradePreview {
    const current = this.bundles.get(m.id)?.manifest;
    const incompatibleReason = this.incompatibility(m);
    // A quarantined selection must not make a subsequent upgrade look like a
    // first install, especially while its scoped data still exists.
    const previouslySelected = Object.hasOwn(this.getEnabledOverrides(), m.id) ||
      this.dao.versions(m.id).some(v => v.status === 'archived') || !!this.dao.settings(m.id).updatedAt;
    const baseline = current ?? (previouslySelected ? { ...m, tools: [], uiPanels: [] } : undefined);
    const diff = permissionDiff(baseline, m);
    return { pluginId: m.id, pluginName: m.name, currentVersion: current?.version, targetVersion: m.version,
      compatible: !incompatibleReason, incompatibleReason, permissionDiff: diff, requiresApproval: diff.hasEscalation };
  }

  previewUpgrade(pkg: PortablePluginBundlePackage): PluginUpgradePreview {
    return this.preview(prepare(packageFiles(pkg), '').manifest);
  }

  lifecycle(id: string): PluginBundleLifecycleSummary {
    const rows = this.dao.versions(id).map(row => ({ ...row, sizeBytes: this.archive.sizeBytes(id, row.version) }));
    const selected = rows.find(r => r.isActive);
    const item = selected ?? rows[0];
    if (!item) throw new Error('插件包不存在');
    const pending = rows.find(r => r.status === 'pending_approval');
    const incompatibleReason = item.incompatibleReason ?? this.incompatibility(item.manifest);
    const rule = this.retention.effective(id);
    const inactive = rows.filter(row => !row.isActive);
    const bad = inactive.filter(row => this.isUnwanted(row));
    const retentionAlert = rule.promptWhenArchivedExceeds > 0 && inactive.length > rule.promptWhenArchivedExceeds &&
      inactive.length > (this.retention.get().dismissedAtCount[id] ?? 0) ? {
        pluginId: id, pluginName: item.manifest.name, archivedCount: inactive.length,
        brokenOrUnsatisfactoryCount: bad.length,
        normalArchivedCount: inactive.filter(row => row.status === 'archived' && !this.isUnwanted(row)).length,
        pendingDeleteCount: inactive.filter(row => row.status === 'pending_delete').length,
        totalReclaimableBytes: inactive.reduce((sum, row) => sum + row.sizeBytes, 0),
        brokenOrUnsatisfactoryBytes: bad.reduce((sum, row) => sum + row.sizeBytes, 0),
        threshold: rule.promptWhenArchivedExceeds,
      } : undefined;
    return { id, name: item.manifest.name, activeVersion: selected?.version ?? '', retentionAlert,
      engineVersion: item.engineVersion, compatible: !incompatibleReason && item.status !== 'quarantined',
      incompatibleReason, pendingUpgrade: pending && {
        version: pending.version, installedAt: pending.installedAt,
        permissionDiff: this.preview(pending.manifest).permissionDiff,
      },
      versions: rows.map(({ manifest, ...record }) => record),
      hasSettingsSchema: !!item.manifest.settingsSchema?.length,
      kvBytesUsed: this.dao.kvUsageBytes(id), kvQuotaBytes: DEFAULT_PLUGIN_KV_QUOTA_BYTES };
  }

  listLifecycle() { return this.dao.pluginIds().map(id => this.lifecycle(id)); }

  private isUnwanted(row: BundleVersion) {
    return row.disposition === 'broken' || row.disposition === 'unsatisfactory' ||
      row.status === 'quarantined' || row.status === 'incompatible';
  }

  markVersion(id: string, version: string, status: PluginVersionStatus, reason?: string,
    disposition: 'broken' | 'unsatisfactory' = 'broken') {
    this.dao.atomic(() => {
      const wasActive = this.dao.version(id, version).isActive;
      this.dao.mark(id, version, status, reason);
      if (status === 'quarantined' || status === 'incompatible') {
        this.dao.db.prepare('UPDATE plugin_bundle_versions SET disposition=?,deprecation_reason=? WHERE plugin_id=? AND version=?')
          .run(disposition, reason ?? null, id, version);
        const row = this.dao.version(id, version);
        if (row.disposition !== disposition || row.deprecationReason !== reason) throw Error('Disposition readback failed');
        const rule = this.retention.effective(id);
        if (!wasActive && rule.autoMarkTargets.includes(disposition)) this.dao.markPendingDelete(id, version,
          { disposition, reason, deleteAfter: deletionTime(rule.gracePeriodHours) });
      }
    });
  }

  deprecateVersion(id: string, version: string, rawOptions: PluginVersionDeprecation = {}, now = new Date()) {
    object(rawOptions);
    const options = rawOptions as PluginVersionDeprecation;
    for (const key of Object.keys(options)) if (!['disposition', 'reason', 'gracePeriodHours', 'deleteAfter'].includes(key)) throw Error('Unknown deprecation field: ' + key);
    if (options.reason !== undefined && typeof options.reason !== 'string') throw Error('Invalid reason');
    if (options.deleteAfter !== undefined && (typeof options.deleteAfter !== 'string' ||
        !Number.isFinite(Date.parse(options.deleteAfter)))) throw Error('Invalid deleteAfter');
    if (options.gracePeriodHours !== undefined && options.deleteAfter !== undefined) throw Error('Choose gracePeriodHours or deleteAfter');
    const deleteAfter = options.deleteAfter === undefined
      ? deletionTime(options.gracePeriodHours ?? this.retention.effective(id).gracePeriodHours, now)
      : new Date(options.deleteAfter).toISOString();
    this.dao.markPendingDelete(id, version, { disposition: options.disposition, reason: options.reason, deleteAfter });
    return this.lifecycle(id);
  }

  restoreVersion(id: string, version: string) {
    this.dao.restoreArchived(id, version);
    return this.lifecycle(id);
  }

  async deleteVersion(id: string, version: string) {
    if (this.dao.version(id, version).isActive) throw Error('不能删除当前版本');
    const reclaimedBytes = await this.archive.removeVersion(id, version);
    return { summary: this.dao.versions(id).length ? this.lifecycle(id) : null, reclaimedBytes };
  }

  async pruneVersions(rawOptions: PluginVersionPruneOptions & { now?: Date; respectAutoPurge?: boolean } = {}) {
    object(rawOptions);
    const options = rawOptions as PluginVersionPruneOptions & { now?: Date; respectAutoPurge?: boolean };
    const keys = ['pluginId', 'expiredOnly', 'keepArchivedCount', 'includeNormalArchived', 'markOnly', 'gracePeriodHours', 'now', 'respectAutoPurge'];
    for (const key of Object.keys(options)) if (!keys.includes(key)) throw Error('Unknown prune field: ' + key);
    if (options.pluginId !== undefined && (typeof options.pluginId !== 'string' || !options.pluginId)) throw Error('Invalid pluginId');
    for (const key of ['expiredOnly', 'includeNormalArchived', 'markOnly', 'respectAutoPurge'] as const)
      if (options[key] !== undefined && typeof options[key] !== 'boolean') throw Error('Invalid ' + key);
    if (options.keepArchivedCount !== undefined) nonnegative(options.keepArchivedCount, 'keepArchivedCount', true);
    const now = options.now ?? new Date();
    if (!(now instanceof Date) || !Number.isFinite(now.getTime())) throw Error('Invalid now');
    if (options.gracePeriodHours !== undefined) deletionTime(options.gracePeriodHours, now);
    if (options.expiredOnly && options.markOnly) throw Error('expiredOnly cannot be combined with markOnly');
    const result: PluginVersionPruneResult = { deleted: [], marked: [], skipped: [], reclaimedBytes: 0 };
    const ids = options.pluginId ? [options.pluginId] : this.dao.pluginIds();
    for (const id of ids) {
      const rule = this.retention.effective(id);
      let normalCount = 0;
      for (const row of this.dao.versions(id)) {
        const label = id + '@' + row.version;
        let eligible = !row.isActive;
        if (options.expiredOnly) eligible &&= row.status === 'pending_delete' && !!row.deleteAfter &&
          Date.parse(row.deleteAfter) <= now.getTime() && (!options.respectAutoPurge || rule.autoPurgeExpired);
        else {
          const excess = !row.isActive && row.status === 'archived' && !this.isUnwanted(row) &&
            ++normalCount > (options.keepArchivedCount ?? rule.keepArchivedCount);
          eligible &&= this.isUnwanted(row) || (!!options.includeNormalArchived && excess);
        }
        if (!eligible) { result.skipped.push(label); continue; }
        if (options.markOnly) {
          if (row.status === 'pending_delete') { result.skipped.push(label); continue; }
          this.deprecateVersion(id, row.version, { gracePeriodHours: options.gracePeriodHours ?? rule.gracePeriodHours,
            disposition: this.isUnwanted(row) ? row.disposition === 'unsatisfactory' ? 'unsatisfactory' : 'broken' : 'normal',
            reason: row.deprecationReason ?? '版本保留策略清理' }, now);
          result.marked.push({ pluginId: id, version: row.version, deleteAfter: this.dao.version(id, row.version).deleteAfter });
        } else {
          const { reclaimedBytes: sizeBytes } = await this.deleteVersion(id, row.version);
          result.deleted.push({ pluginId: id, version: row.version, sizeBytes });
          result.reclaimedBytes += sizeBytes;
        }
      }
    }
    return result;
  }

  private markExcessArchived(id: string) {
    const rule = this.retention.effective(id);
    if (!rule.autoMarkTargets.includes('excess_archived')) return;
    let retained = 0;
    for (const row of this.dao.versions(id)) {
      if (row.isActive || row.status !== 'archived' || this.isUnwanted(row)) continue;
      if (++retained <= rule.keepArchivedCount) continue;
      this.dao.markPendingDelete(id, row.version, { disposition: 'normal',
        deleteAfter: deletionTime(rule.gracePeriodHours), reason: '超出普通历史版本保留数' });
    }
  }

  // Import format v2 removes the historical runtime dependency on custom_tools and toolSecret:*.
  importLegacyGrants(original: StoredCustomTool, rec: InternalBundleRecord) {
    const id = rec.manifest.id;
    const marker = 'legacy_tool_grants_v2:' + original.id;
    if (this.store.getSetting(marker, '') === id) return;
    this.dao.atomic(() => {
      const settings = this.dao.settings(id);
      for (const item of rec.toolSources) {
        if (item.spec.name !== original.name || item.sourceCode !== original.sourceCode ||
            computeDigest(item.permissions) !== computeDigest(original.permissions)) continue;
        for (const [name, value] of readToolSecrets(this.store, this.vault, original.id, original.sourceCode, original.permissions)) {
          if (!this.vault) throw Error('Missing migration vault');
          const binding = bundleSecretKey(item.spec.name, item.sourceCode, item.permissions, name);
          if (settings.encrypted[binding]) continue;
          const encrypted = this.vault.encrypt(value);
          if (this.vault.decrypt(encrypted) !== value) throw Error('Migration secret verification failed');
          settings.encrypted[name] = encrypted;
          settings.encrypted[binding] = encrypted;
        }
      }
      this.dao.saveSettings(id, settings);
      this.store.setSetting(marker, id);
      if (this.store.getSetting(marker, '') !== id) throw Error('Migration grant marker readback failed');
    });
  }

  upgradeLegacyGrants(original: StoredCustomTool, id: string) {
    const rec = this.bundles.get(id);
    if (rec) this.importLegacyGrants(original, rec);
  }

  async switchTo(row: BundleVersion, rollback = false, original?: StoredCustomTool, initialEnabled = true): Promise<LoadedPluginBundleView> {
    const { pluginId: id, version } = row;
    const { rec } = await this.archive.checked(row);
    this.runtime.assertHostBridgeGrant(rec);
    const reason = this.incompatibility(rec.manifest);
    if (reason) throw new Error(reason);
    const prior = this.bundles.get(id);
    const addedBridge = rollback && prior && rec.manifest.tools?.some(t => {
      const prev = prior.manifest.tools?.find(p => p.name === t.name);
      return (t.permissions?.hostBridges ?? []).some(b => !(prev?.permissions?.hostBridges ?? []).includes(b));
    });
    if (addedBridge) throw new Error('Host bridge permission approval required for rollback');
    const state = this.kernel.getPluginState(id);
    if (!prior && state !== 'unmounted') throw new Error('插件 ID 已被占用');
    if (prior?.manifest.version === version && state === 'mounted') return this.toView(prior);
    let dependents: string[] = [];
    try {
      if (prior) dependents = await this.runtime.unmount(id);
      const enabled = original?.enabled ?? this.getEnabledOverrides()[id] ?? initialEnabled;
      if (original?.tier === 'L2_CAPSULE') {
        const proof = computeDigest({ tier: original.tier, name: original.name, version: original.version,
          sourceCode: original.sourceCode, permissions: original.permissions });
        if (proof !== original.digest || !this.store.getSetting('verified:' + proof, false))
          throw Error('Legacy L2 verification is missing');
      }
      if (enabled) await this.runtime.mountRecord(rec);
      if (dependents.some(dep => this.kernel.getPluginState(dep) !== 'mounted'))
        throw new Error('下游依赖恢复失败');
      this.dao.atomic(() => {
        this.dao.mark(id, version, 'active');
        this.setEnabledOverride(id, enabled);
        this.markExcessArchived(id);
        if (original) {
          const key = legacyBundleKey(original.id);
          const latest = this.store.getCustomTool(original.id);
          if (latest?.digest !== original.digest || latest.enabled !== original.enabled)
            throw new Error('迁移期间旧工具已变化');
          this.importLegacyGrants(original, rec);
          this.store.setSetting(key, id);
          if (this.store.getSetting(key, '') !== id ||
              this.kernel.listActiveCapabilities().some(c => c.id === original.id))
            throw new Error('旧工具未正确停用');
        }
      });
    } catch (err) {
      try {
        await this.runtime.unmount(id);
        if (prior && state !== 'unmounted') await this.runtime.mountRecord(prior, state === 'suspended');
        if (dependents.some(dep => this.kernel.getPluginState(dep) !== 'mounted'))
          throw new Error('下游依赖恢复失败');
      } catch (restoreError) {
        if (prior) prior.error = '恢复失败：' + String(restoreError);
        throw new Error('插件切换失败且原版本无法恢复：' + String(restoreError));
      }
      throw new Error('插件切换失败，已恢复原状态：' + String(err));
    }
    // Publish and revoke the previous panel tickets synchronously, after the SQLite commit.
    this.bundles.set(id, rec);
    this.notifyChange({ kind: rollback ? 'rolled_back' : prior ? 'upgraded' : 'loaded', pluginId: id, version });
    return this.toView(rec);
  }

  // Prepare mounts without exposing capabilities. Publication and branch metadata share one SQLite transaction.
  async commitStaged<T>(packages: PortablePluginBundlePackage[], commit: () => T): Promise<T> {
    const prepared: Array<{ row: BundleVersion; rec: InternalBundleRecord; publish: () => void }> = [];
    try {
      for (const pkg of packages) {
        const id = pkg.manifest.id;
        if (this.bundles.has(id) || Object.hasOwn(this.getEnabledOverrides(), id)) throw Error('Plugin already exists: ' + id);
        const files = packageFiles(pkg);
        const row = await this.archive.save(files, pkg.manifest);
        const { rec } = await this.archive.checked(row);
        const publish = await this.runtime.mountRecord(rec, false, true);
        prepared.push({ row, rec, publish });
      }
      const result = this.dao.atomic(() => {
        const value = commit();
        for (const { row, publish } of prepared) {
          this.dao.mark(row.pluginId, row.version, 'active');
          this.setEnabledOverride(row.pluginId, true);
          publish();
        }
        return value;
      });
      for (const { rec } of prepared) {
        this.bundles.set(rec.manifest.id, rec);
        this.notifyChange({ kind: 'loaded', pluginId: rec.manifest.id, version: rec.manifest.version });
      }
      return result;
    } catch (error) {
      const failures: unknown[] = [error];
      for (const { row } of prepared.reverse()) {
        try { await this.runtime.unmount(row.pluginId); }
        catch (cleanup) { failures.push(cleanup); }
      }
      if (failures.length > 1) throw new AggregateError(failures, 'Branch publication rollback failed');
      throw error;
    }
  }

  async installPrepared(files: Files, manifest: PluginBundleManifest, approveEscalation: boolean, initialEnabled = true) {
    const { id, version } = manifest;
    if (!this.bundles.has(id) && this.kernel.getPluginState(id) !== 'unmounted')
      throw new Error('插件 ID 已被占用');
    const preview = this.preview(manifest);
    const row = await this.archive.save(files, manifest);
    if (!preview.compatible) {
      if (!row.isActive) this.dao.atomic(() => this.markVersion(id, version, 'incompatible', preview.incompatibleReason));
      return { status: 'incompatible' as const, preview };
    }
    if (preview.requiresApproval && approveEscalation !== true) {
      this.dao.atomic(() => this.dao.mark(id, version, 'pending_approval'));
      return { status: 'pending_approval' as const, preview };
    }
    let bundle: LoadedPluginBundleView;
    try { bundle = await this.switchTo(row, false, undefined, initialEnabled); }
    catch (err) {
      if (row.status === 'quarantined') this.markVersion(id, version, 'quarantined', String(err));
      throw err;
    }
    return { status: 'active' as const, bundle, summary: this.lifecycle(id) };
  }

  async toggleBundle(id: string, enabled: boolean): Promise<LoadedPluginBundleView> {
    const rec = this.runtime.requireBundle(id);
    const state = this.kernel.getPluginState(id);
    if (enabled) {
      this.runtime.assertHostBridgeGrant(rec);
    const reason = this.incompatibility(rec.manifest);
      if (reason) throw new Error(reason);
      await this.archive.checked(this.dao.version(id, rec.manifest.version));
    }
    try {
      if (!enabled) await this.runtime.unmount(id);
      else if (state !== 'mounted') await this.runtime.mountRecord(rec);
      this.dao.atomic(() => this.setEnabledOverride(id, enabled));
    } catch (err) {
      if (this.kernel.getPluginState(id) !== state) {
        await this.runtime.unmount(id);
        if (state !== 'unmounted') await this.runtime.mountRecord(rec, state === 'suspended');
      }
      throw err;
    }
    this.notifyChange({ kind: 'toggled', pluginId: id, version: rec.manifest.version });
    return this.toView(rec);
  }

  async deleteBundle(id: string): Promise<void> {
    if (!this.dao.versions(id).length) return;
    if (this.dao.bindings().some(b => b.overrideBundleId === id))
      throw Error('Restore the system implementation before deleting its override');
    const rec = this.bundles.get(id);
    const state = this.kernel.getPluginState(id);
    const dir = this.archive.root(id);
    await directory(this.pluginsRootDir);
    await directory(dir);
    const tomb = await fs.mkdtemp(path.join(this.pluginsRootDir, '.delete-'));
    const moved = path.join(tomb, 'bundle');
    let renamed = false;
    try {
      if (rec) await this.runtime.unmount(id);
      await fs.rename(dir, moved);
      renamed = true;
      this.dao.atomic(() => {
        const overrides = this.getEnabledOverrides();
        delete overrides[id];
        this.store.setSetting('plugin_bundle_overrides', overrides);
        this.dao.removeBundle(id);
        this.store.setSetting('plugin_host_bridge:' + id, []);
        this.dao.db.prepare('DELETE FROM plugin_bindings WHERE plugin_id=?').run(id);
        if (this.dao.bindings().some(b => b.id === id)) throw Error('Binding removal failed');
      });
    } catch (err) {
      if (renamed) await fs.rename(moved, dir);
      if (rec && state !== 'unmounted' && this.kernel.getPluginState(id) === 'unmounted')
        await this.runtime.mountRecord(rec, state === 'suspended');
      await fs.rmdir(tomb);
      throw err;
    }
    this.bundles.delete(id);
    this.notifyChange({ kind: 'deleted', pluginId: id });
    await fs.rm(tomb, { recursive: true });
  }

  getBundle(id: string): LoadedPluginBundleView | undefined {
    const rec = this.bundles.get(id);
    return rec ? this.toView(rec) : undefined;
  }

  listBundles(): LoadedPluginBundleView[] {
    return Array.from(this.bundles.values()).map((r) => this.toView(r));
  }

  listActiveBundlePresets(): WorkspacePresetScript[] {
    const out: WorkspacePresetScript[] = [];
    for (const rec of this.bundles.values()) {
      if (this.kernel.getPluginState(rec.manifest.id) === 'mounted') {
        out.push(...rec.presets.map(p => ({ ...p, sourceRevision: rec.manifest.id + '@' + rec.manifest.version })));
      }
    }
    return out;
  }

  private toView(rec: InternalBundleRecord): LoadedPluginBundleView {
    const state = this.kernel.getPluginState(rec.manifest.id);
    const overrides = this.getEnabledOverrides();
    return structuredClone({
      id: rec.manifest.id,
      name: rec.manifest.name,
      version: rec.manifest.version,
      apiVersion: rec.manifest.apiVersion === 2 ? 2 : 1,
      engineVersion: rec.manifest.engineVersion,
      description: rec.manifest.description,
      author: rec.manifest.author,
      sourceDir: rec.sourceDir,
      requires: rec.manifest.requires ?? [],
      enabled: overrides[rec.manifest.id] ?? true,
      lifecycleState: state,
      tools: rec.toolSources.map((t) => t.spec.name),
      skills: rec.skills,
      presets: rec.presets,
      client: rec.manifest.client,
      uiPanels: Array.isArray(rec.manifest.uiPanels) ? rec.manifest.uiPanels : [],
      settingsSchema: Array.isArray(rec.manifest.settingsSchema) ? rec.manifest.settingsSchema : [],
      error: rec.error,
    });
  }
}
