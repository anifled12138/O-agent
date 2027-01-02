import { canonicalJSON, sha256Hex, type ClientExtensionView, type PluginLifecycle, type PluginOrigin,
  type PluginRegistryItemView as Item, type PluginRevisionView } from '@harness/protocol';
import type { TrackPluginExtensionContext } from '../plugins/extensions/types.js';
import type { PluginBundleManager } from '../plugin-bundle.js';
import { BundleArchive, digest, type Files } from '../plugin-bundle-archive.js';
import { builtinPortableSources, type PortablePluginSource } from './portable-source.js';
import { rendererEvidence } from '../plugins/client-extension-evidence.js';

export interface ClientAdapter {
  list(): Promise<ClientExtensionView[]>;
  update(id: string, enabled: boolean): Promise<void>;
}

export class RegistryError extends Error {
  constructor(message: string, readonly status: 400 | 404 | 409 = 400, public operationId?: string) {
    super(message);
  }
}

type Metadata = Pick<Item, 'id' | 'name' | 'description' | 'category' | 'version' | 'origin' | 'kind' |
  'tools' | 'requires' | 'configurable' | 'replaceable' | 'forkOf'>;

export class PluginCatalog {
  protected clients: ClientExtensionView[] = [];
  protected adapter?: ClientAdapter;
  private readonly started = new Date().toISOString();
  constructor(protected readonly ctx: TrackPluginExtensionContext, protected readonly manager: PluginBundleManager) {}
  protected get dao() { return this.ctx.store.plugins; }
  summary(id: string) { return this.manager.lifecycle(id); }
  settings(id: string) { return this.manager.getSettings(id); }
  operation(id: string) { return this.dao.operation(id); }

  getPortableSource(pluginId: string): PortablePluginSource | undefined {
    const source = this.ctx.pluginCenter.getPortableSource(pluginId) ?? builtinPortableSources.get(pluginId);
    if (!source) return undefined;
    return { files: Object.fromEntries(Object.entries(source.files).map(([name, value]) =>
      [name, Buffer.isBuffer(value) ? Buffer.from(value) : value])), tools: structuredClone(source.tools) };
  }

  private systemDigest(meta: Metadata) {
    const source = this.getPortableSource(meta.id);
    return sha256Hex(canonicalJSON({ ...meta, ...(source ? {
      sourceDigest: digest(source.files), toolDefinitions: source.tools ?? [],
    } : {}) }));
  }

  attachClients(adapter: ClientAdapter) { this.adapter = adapter; }
  async refresh() {
    if (this.adapter) this.clients = await this.adapter.list();
  }

  list(filter: { origin?: PluginOrigin; lifecycle?: PluginLifecycle; query?: string } = {}): Item[] {
    const { kernel, store, pluginCenter } = this.ctx;
    const states = new Map(kernel.listPluginStates().map(s => [s.id, s]));
    const bindings = new Map(this.dao.bindings().map(b => [b.id, b]));
    const items = new Map<string, Item>();
    const add = (meta: Metadata, enabled: boolean, state: Item['runtime']['state'], hash: string,
      count: number, error?: string, installed?: string, initial?: PluginLifecycle) => {
      const { id, version } = meta;
      const b = bindings.get(id);
      const desiredState = b?.desiredState ?? (enabled ? 'enabled' : 'disabled');
      const desiredVersion = b?.desiredVersion ?? version;
      const mounted = state === 'mounted';
      const mismatch = (desiredState === 'enabled') !== mounted || state === 'failed' ||
        state === 'suspended' || desiredVersion !== version;
      const lastError = error || (mismatch ? 'Runtime differs from requested plugin state' : undefined);
      const events = this.dao.errors(id);
      const lifecycle = lastError ? 'degraded' : desiredState === 'uninstalled' ? 'uninstalled'
        : b?.deprecated ? 'deprecated' : !b && initial ? initial : desiredState;
      items.set(id, { ...meta, desiredState, desiredVersion, lifecycle, generation: b?.generation ?? 1,
        appliedVersion: mounted ? version : undefined, hasUserOverride: !!b?.overrideBundleId,
        overrideBundleId: b?.overrideBundleId, revisionCount: count,
        runtime: { state, epoch: kernel.currentEpoch, appliedDigest: mounted ? hash : undefined },
        health: { status: state === 'failed' ? 'error' : lastError ? 'degraded' : 'healthy', lastError,
          errorCount: events.count || Number(!!lastError),
          updatedAt: [events.updated, b?.updatedAt, installed].filter(Boolean).sort().pop() ?? this.started } });
    };
    const defaults = store.getSetting<Record<string, boolean>>('substrate_plugins_enabled', {});
    for (const p of pluginCenter.listPlugins()) {
      const s = states.get(p.id);
      const meta: Metadata = { id: p.id, name: p.name, description: p.description, category: p.category,
        origin: 'system', kind: 'substrate', version: p.version,
        tools: p.tools, requires: p.requires ?? [], configurable: !!p.configurable, replaceable: !!p.replaceable };
      add(meta, defaults[p.id] ?? p.enabled, s?.state ?? 'unmounted', this.systemDigest(meta), 1, s?.lastError);
    }
    for (const id of this.dao.pluginIds()) {
      if (items.has(id)) continue;
      const rows = this.dao.versions(id);
      const selected = bindings.get(id)?.desiredVersion;
      const row = rows.find(r => r.isActive) ?? rows.find(r => r.version === selected) ?? rows[0];
      const m = row.manifest;
      const kind = m.client ? 'client_extension' : 'bundle';
      const bundle = this.manager.getBundle(id);
      const s = states.get(id);
      const forkOf = 'forkOf' in m && typeof m.forkOf === 'string' ? m.forkOf : undefined;
      add({ id, name: m.name, description: m.description ?? '', category: kind, version: m.version,
        origin: 'custom', kind, tools: m.tools?.map(t => t.name) ?? [], requires: m.requires ?? [],
        configurable: !!m.settingsSchema?.length, replaceable: false, forkOf },
        !!bundle?.enabled, s?.state ?? 'unmounted', row.digestSha256, rows.length,
        s?.lastError ?? bundle?.error ?? row.incompatibleReason ??
          (row.isActive && bundle?.version !== row.version ? 'Selected bundle unavailable' : undefined),
        row.installedAt, !row.isActive ? 'draft' : forkOf && !bundle?.enabled ? 'installed' : undefined);
    }
    for (const p of this.clients) {
      if (items.get(p.id)?.kind === 'substrate') continue;
      const builtin = p.activeSource === 'builtin';
      const bundle = p.activeSource === 'installed' ? this.manager.getBundle(p.id) : undefined;
      const { state, error } = rendererEvidence(p);
      add({ id: p.id, name: p.name, description: p.description, category: 'client_extension', version: p.version,
        origin: builtin ? 'system' : 'custom', kind: 'client_extension',
        tools: bundle?.tools ?? [], requires: bundle?.requires ?? [],
        configurable: true, replaceable: builtin }, p.enabled, state, p.revision,
        this.dao.versions(p.id).length || 1, p.enabled ? error : undefined);
      if (p.hasBuiltin && !builtin) items.get(p.id)!.hasUserOverride = true;
    }
    for (const b of bindings.values()) {
      if (!b.overrideBundleId) continue;
      const base = items.get(b.id), target = items.get(b.overrideBundleId);
      if (!base) continue;
      if (base.runtime.state !== 'unmounted' || target?.kind !== 'bundle' ||
          target.desiredState !== b.desiredState || target.version !== b.desiredVersion ||
          target.lifecycle === 'degraded') {
        base.lifecycle = 'degraded';
        base.health = { ...base.health, status: 'error', lastError: 'Override binding does not match runtime' };
      } else {
        Object.assign(base, { runtime: target.runtime, appliedVersion: target.appliedVersion, tools: target.tools,
          health: { ...target.health, errorCount: target.health.errorCount + this.dao.errors(b.id).count },
          lifecycle: b.deprecated ? 'deprecated' : target.lifecycle });
      }
    }
    const q = filter.query?.trim().toLowerCase();
    return [...items.values()].filter(p => (!filter.origin || p.origin === filter.origin) &&
      (!filter.lifecycle || p.lifecycle === filter.lifecycle) &&
      (!q || [p.id, p.name, p.description, ...p.tools].some(s => s.toLowerCase().includes(q))));
  }

  inspect(id: string) { return this.list().find(p => p.id === id); }
  require(id: string) {
    const p = this.inspect(id);
    if (!p) throw new RegistryError('Plugin not found', 404);
    return p;
  }

  history(id: string): PluginRevisionView[] {
    const item = this.require(id);
    const rows = this.dao.versions(id);
    if (rows.length && item.kind !== 'substrate') return rows.map((r, i) => ({
      id: id + '@' + r.version, pluginId: id, version: r.version, digestSha256: r.digestSha256,
      origin: 'custom', status: r.status, createdAt: r.installedAt, summary: r.changelog,
      parentVersion: rows[i + 1]?.version, sourceKind: r.manifest.client ? 'client_extension' : 'bundle',
    }));
    const client = this.clients.find(p => p.id === id);
    const spec = this.ctx.pluginCenter.listPlugins().find(p => p.id === id);
    const source = this.getPortableSource(id);
    const hash = client ? client.activeSource === 'builtin' && source ? digest(source.files) : sha256Hex(client.revision)
      : this.systemDigest({ id, name: item.name, description: item.description, category: item.category,
        version: item.version, origin: item.origin, kind: item.kind, tools: spec?.tools ?? item.tools, requires: item.requires,
        configurable: item.configurable, replaceable: item.replaceable });
    return [{ id: id + '@' + item.version, pluginId: id, version: item.version, digestSha256: hash,
      origin: item.origin, status: item.lifecycle, createdAt: this.started,
      sourceKind: client ? 'client_extension' : 'builtin' }];
  }

  async diff(id: string, fromVersion: string, toVersion: string) {
    const history = this.history(id);
    const item = this.require(id);
    const archived = item.kind !== 'substrate' && this.dao.versions(id).length > 0;
    const archive = new BundleArchive(this.manager.pluginsRootDir, this.dao);
    const read = async (version: string): Promise<Files> => {
      if (!history.some(r => r.version === version)) throw new RegistryError('Revision not found', 404);
      if (!archived) return this.getPortableSource(id)?.files ?? {};
      return (await archive.checked(this.dao.version(id, version))).files;
    };
    const before = await read(fromVersion), after = await read(toVersion);
    const text = (v: string | Buffer | undefined) => Buffer.isBuffer(v) ? 'data:application/octet-stream;base64,' + v.toString('base64') : v;
    const changedFiles: { path: string; status: 'added' | 'removed' | 'modified'; before?: string; after?: string }[] = [];
    for (const path of [...new Set([...Object.keys(before), ...Object.keys(after)])].sort()) {
      const a = before[path], b = after[path];
      if (a === b || (Buffer.isBuffer(a) && Buffer.isBuffer(b) && a.equals(b))) continue;
      const status = a === undefined ? 'added' : b === undefined ? 'removed' : 'modified';
      changedFiles.push({ path, status, before: text(a), after: text(b) });
    }
    return { pluginId: id, fromVersion, toVersion, changedFiles };
  }
}
