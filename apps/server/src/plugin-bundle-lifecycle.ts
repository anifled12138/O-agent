import { promises as fs } from 'node:fs';
import path from 'node:path';
import type { PluginBundleLifecycleSummary, PluginUpgradePreview } from '@harness/protocol';
import type { Microkernel } from '@harness/kernel';
import type { SecretVault } from '@harness/provider';
import type { HarnessStore, StoredCustomTool } from './store.js';
import { legacyBundleKey } from './tool-manager-runtime.js';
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

  constructor(
    private readonly kernel: Microkernel,
    private readonly store: HarnessStore,
    private readonly pluginsRootDir: string,
    vault: SecretVault | undefined,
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
        this.dao.mark(id, row.version, 'quarantined', String(err));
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
          this.dao.mark(id, version, 'quarantined', String(err));
        }
      }
      if (!progressed) {
        for (const [id, rec] of remaining) {
          this.dao.mark(id, rec.manifest.version, 'incompatible', this.incompatibility(rec.manifest));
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
    const rows = this.dao.versions(id);
    const selected = rows.find(r => r.isActive);
    const item = selected ?? rows[0];
    if (!item) throw new Error('插件包不存在');
    const pending = rows.find(r => r.status === 'pending_approval');
    const incompatibleReason = item.incompatibleReason ?? this.incompatibility(item.manifest);
    return { id, name: item.manifest.name, activeVersion: selected?.version ?? '',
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
      if (enabled) await this.runtime.mountRecord(rec);
      if (dependents.some(dep => this.kernel.getPluginState(dep) !== 'mounted'))
        throw new Error('下游依赖恢复失败');
      this.dao.atomic(() => {
        this.dao.mark(id, version, 'active');
        this.setEnabledOverride(id, enabled);
        if (original) {
          const key = legacyBundleKey(original.id);
          const latest = this.store.getCustomTool(original.id);
          if (latest?.digest !== original.digest || latest.enabled !== original.enabled)
            throw new Error('迁移期间旧工具已变化');
          this.store.saveCustomTool({ ...latest, enabled: false });
          this.store.setSetting(key, id);
          if (this.store.getCustomTool(original.id)?.enabled !== false ||
              this.store.getSetting(key, '') !== id ||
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

  async installPrepared(files: Files, manifest: PluginBundleManifest, approveEscalation: boolean, initialEnabled = true) {
    const { id, version } = manifest;
    if (!this.bundles.has(id) && this.kernel.getPluginState(id) !== 'unmounted')
      throw new Error('插件 ID 已被占用');
    const preview = this.preview(manifest);
    const row = await this.archive.save(files, manifest);
    if (!preview.compatible) {
      if (!row.isActive) this.dao.atomic(() => this.dao.mark(id, version, 'incompatible', preview.incompatibleReason));
      return { status: 'incompatible' as const, preview };
    }
    if (preview.requiresApproval && approveEscalation !== true) {
      this.dao.atomic(() => this.dao.mark(id, version, 'pending_approval'));
      return { status: 'pending_approval' as const, preview };
    }
    let bundle: LoadedPluginBundleView;
    try { bundle = await this.switchTo(row, false, undefined, initialEnabled); }
    catch (err) {
      if (row.status === 'quarantined') this.dao.mark(id, version, 'quarantined', String(err));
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
