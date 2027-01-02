import { randomUUID } from 'node:crypto';
import type { PluginOperationInput as Input, PluginOperationView, PluginRegistryItemView as Item } from '@harness/protocol';
import { portableFiles } from '../plugin-bundle-archive.js';
import { permissionDiff } from '../plugins/extensions/track9-plugin-lifecycle.js';
import { PluginCatalog, RegistryError } from './catalog.js';

export { RegistryError };
export class GenerationConflict extends RegistryError {
  constructor(expected: number, actual: number) {
    super('Expected generation ' + expected + ', found ' + actual, 409);
  }
}

const now = () => new Date().toISOString();
type Undo = () => Promise<void>;

export class PluginLifecycleCoordinator extends PluginCatalog {
  private tail = Promise.resolve();

  executeOperation(id: string, input: Input) {
    const result = this.tail.then(() => this.dao.coordinated.run(true, () => this.execute(id, input)));
    // The original rejection is returned to the caller. Keep the queue usable after errors.
    this.tail = result.then(() => undefined, () => undefined);
    return result;
  }

  private async toggle(p: Item, enabled: boolean) {
    const { id } = p;
    if (p.kind === 'client_extension') {
      if (!this.adapter) throw Error('Client runtime unavailable');
      await this.adapter.update(id, enabled);
      await this.refresh();
      const client = this.clients.find(c => c.id === id);
      if (client?.enabled !== enabled || (enabled && this.require(id).runtime.state !== 'mounted'))
        throw Error('Client activation has not been verified by the renderer');
      return;
    }
    const system = p.kind === 'substrate';
    if (system) await this.ctx.pluginCenter.togglePlugin(id, enabled);
    else await this.manager.toggleBundle(id, enabled);
    const setting = system ? 'substrate_plugins_enabled' : 'plugin_bundle_overrides';
    if (this.ctx.store.getSetting<Record<string, boolean>>(setting, {})[id] !== enabled ||
        this.ctx.kernel.getPluginState(id) !== (enabled ? 'mounted' : 'unmounted'))
      throw Error('Plugin runtime or saved toggle did not converge: ' + id);
  }

  private async fork(p: Item, input: Input, undo: Undo[]) {
    if (p.origin !== 'system') throw Error('A system plugin is required');
    const id = 'fork.' + randomUUID();
    const source = this.getPortableSource(p.id);
    const manifest = { id, name: input.forkName?.trim() || p.name + ' (fork)', description: p.description,
      version: '1.0.0', forkOf: p.id, ...(source?.tools ? { tools: source.tools } : {}) };
    // Native factories and renderer trust never cross the fork boundary.
    const files = { ...(source ? portableFiles(source.files) : {}), ...input.sourceFiles,
      'origin.json': JSON.stringify({ id: p.id, name: p.name, description: p.description,
      category: p.category, tools: p.tools, requires: p.requires, version: p.version }, null, 2),
    };
    undo.push(async () => {
      await this.manager.deleteBundle(id);
      if (this.manager.getBundle(id) || this.dao.versions(id).length) throw Error('Fork cleanup failed');
    });
    const result = await this.manager.publishDraft('create', { manifest, files }, undefined,
      { toolNames: source?.tools?.map(t => t.name) ?? [],
        hostBridgeTools: p.id === 'core:web-fetch' ? ['web_fetch'] : [] });
    if (result.status !== 'active') throw Error('Fork was not installed: ' + result.status);
    await this.manager.toggleBundle(id, false);
    const checked = await this.manager.checkedBundle(id);
    const fork = this.require(id);
    if (fork.forkOf !== p.id || fork.lifecycle !== 'installed' || checked.rec.manifest.id !== id)
      throw Error('Fork readback failed');
    return fork;
  }

  private async execute(id: string, input: Input) {
    const action = input?.action;
    if (input && [input.targetVersion, input.forkName, input.overrideBundleId].some(v =>
      v !== undefined && typeof v !== 'string')) throw new RegistryError('Invalid operation parameters');
    if (input?.sourceFiles !== undefined && (!input.sourceFiles || Array.isArray(input.sourceFiles) ||
        typeof input.sourceFiles !== 'object' || Object.values(input.sourceFiles).some(v => typeof v !== 'string')))
      throw new RegistryError('Expected a map of UTF-8 source files');
    if (typeof action !== 'string') throw new RegistryError('Action required');
    const expectedGeneration = input.expectedGeneration;
    if (expectedGeneration !== undefined && !Number.isSafeInteger(expectedGeneration))
      throw new RegistryError('Invalid generation');
    const pending: PluginOperationView = { id: randomUUID(), pluginId: id, action, expectedGeneration,
      status: 'pending', createdAt: now() };
    this.dao.recordOperation(pending, { targetVersion: input.targetVersion, overrideBundleId: input.overrideBundleId });
    const undo: Undo[] = [];
    try {
      await this.refresh();
      const p = this.require(id);
      if (expectedGeneration !== undefined && expectedGeneration !== p.generation)
        throw new GenerationConflict(expectedGeneration, p.generation);
      const bindings = this.dao.bindings();
      if (bindings.some(b => b.overrideBundleId === id))
        throw new RegistryError('Manage this override through its system plugin', 409);
      const installedClient = (item: Item) => item.kind === 'client_extension' &&
        this.clients.some(c => c.id === item.id && c.activeSource === 'installed');
      const backedByBundle = (item: Item) => item.kind === 'bundle' || installedClient(item);
      if (p.lifecycle === 'uninstalled' && backedByBundle(p)) throw Error('Reinstall the bundle first');
      let override = p.overrideBundleId;
      const target = override ? this.require(override) : p;
      let desired = p.desiredState;
      let version = target.version;
      let deprecated = !!bindings.find(b => b.id === id)?.deprecated;
      let fork: Item | undefined;
      const changes = new Map<string, { item: Item; desired: Item['desiredState']; version: string }>();
      const set = async (item: Item, on: boolean) => {
        // Installed extensions can also contribute worker tools. Retire both
        // surfaces, and restore the bundle before asking the renderer to re-enable.
        const bundle = installedClient(item) && this.manager.getBundle(item.id);
        const setBundle = async () => {
          if (!bundle || bundle.enabled === on) return;
          const worker: Item = { ...item, kind: 'bundle' };
          undo.push(() => this.toggle(worker, bundle.enabled));
          await this.toggle(worker, on);
        };
        if (on) await setBundle();
        const was = item.kind === 'bundle' ? this.manager.getBundle(item.id)?.enabled :
          item.kind === 'substrate' ? this.ctx.pluginCenter.isEnabled(item.id) :
          this.clients.find(c => c.id === item.id)?.enabled;
        if (was === undefined) throw Error('Plugin is not installed');
        undo.push(async () => {
          if (item.kind === 'client_extension' && this.adapter) {
            await this.adapter.update(item.id, was);
            await this.refresh();
            if (this.clients.find(c => c.id === item.id)?.enabled !== was) throw Error('Client recovery failed');
          } else await this.toggle(item, was);
        });
        await this.toggle(item, on);
        if (!on) await setBundle();
        if (item.id !== id) changes.set(item.id, { item, desired: on ? 'enabled' : 'disabled', version: item.version });
      };
      switch (action) {
        case 'fork':
          fork = await this.fork(p, input, undo);
          break;
        case 'override': {
          if (p.origin !== 'system' || !p.replaceable || !input.overrideBundleId) throw Error('Invalid override');
          const replacement = this.require(input.overrideBundleId);
          if (replacement.kind !== 'bundle' || replacement.origin !== 'custom' ||
              ['deprecated', 'uninstalled', 'draft', 'degraded'].includes(replacement.lifecycle) ||
              bindings.some(b => b.id !== id && b.overrideBundleId === replacement.id))
            throw Error('Override requires an available custom bundle');
          const { rec } = await this.manager.checkedBundle(replacement.id);
          if (rec.manifest.client || rec.manifest.version !== replacement.version)
            throw Error('Only verified sandbox bundles may override system plugins');
          if (override && override !== replacement.id) await set(target, false);
          await set(p, false);
          await set(replacement, true);
          override = replacement.id;
          version = replacement.version;
          desired = 'enabled';
          deprecated = false;
          break;
        }
        case 'restore_system':
          if (p.origin !== 'system') throw Error('A system plugin is required');
          if (override) await set(target, false);
          await set(p, true);
          override = undefined;
          desired = 'enabled';
          version = p.version;
          deprecated = false;
          break;
        case 'rollback': {
          if (!input.targetVersion || !backedByBundle(target)) throw Error('A bundle targetVersion is required');
          const next = this.dao.version(target.id, input.targetVersion);
          const prior = this.dao.version(target.id, target.version);
          if (permissionDiff(prior.manifest, next.manifest).hasEscalation)
            throw Error('Rollback requires explicit permission approval');
          await this.manager.rollback(target.id, next.version);
          undo.push(async () => {
            await this.manager.rollback(target.id, prior.version);
            if (target.kind === 'client_extension') await this.refresh();
            if (this.manager.getBundle(target.id)?.version !== prior.version) throw Error('Version recovery failed');
          });
          if (installedClient(target)) await this.refresh();
          version = next.version;
          if (target.id !== id) changes.set(target.id, { item: target, desired, version });
          break;
        }
        case 'reload':
          if (desired !== 'enabled') throw Error('Enable the plugin before reloading');
          await set(target, false);
          await set(target, true);
          break;
        case 'enable':
        case 'disable':
        case 'deprecate':
        case 'uninstall':
          desired = action === 'enable' ? 'enabled' : action === 'uninstall' ? 'uninstalled' : 'disabled';
          deprecated = action === 'deprecate';
          await set(target, desired === 'enabled');
          if (action === 'uninstall' && override) {
            override = undefined;
            version = p.version;
          }
          break;
        default: throw new RegistryError('Unsupported plugin action');
      }
      if (action !== 'fork' && (override || backedByBundle(p))) {
        const bundleId = override ?? id;
        const checked = await this.manager.checkedBundle(bundleId);
        if (checked.rec.manifest.version !== version || !this.dao.version(bundleId, version).isActive)
          throw Error('Selected archive verification failed');
      }
      const completedAt = now();
      const commit = () => this.dao.atomic(() => {
        const generation = this.require(id).generation;
        if (generation !== p.generation) throw new GenerationConflict(p.generation, generation);
        for (const change of changes.values()) {
          const current = this.require(change.item.id);
          if (current.generation !== change.item.generation)
            throw new GenerationConflict(change.item.generation, current.generation);
          this.dao.saveBinding({ id: change.item.id, origin: change.item.origin, desiredState: change.desired,
            desiredVersion: change.version, generation: change.item.generation + 1, deprecated: false, updatedAt: completedAt });
        }
        if (action === 'uninstall' && backedByBundle(p)) this.dao.mark(id, version, 'archived');
        if (action !== 'fork') this.dao.saveBinding({ id, origin: p.origin, desiredState: desired,
          desiredVersion: version, generation: generation + 1, overrideBundleId: override, deprecated, updatedAt: completedAt });
        const plugin = this.require(fork?.id ?? id);
        if (!fork && (plugin.lifecycle !== (deprecated ? 'deprecated' : desired) ||
            plugin.overrideBundleId !== override || (desired === 'enabled' && plugin.appliedVersion !== version)))
          throw Error(plugin.health.lastError ?? 'Lifecycle verification failed');
        const operation = this.dao.recordOperation({ ...pending, status: 'succeeded', completedAt,
          resultingGeneration: fork ? generation : plugin.generation }, fork ? { forkId: fork.id } : undefined);
        return { operation, plugin };
      });
      if (action === 'uninstall' && backedByBundle(p)) {
        const retire = this.ctx.kernel.services.require<
          <T>(id: string, version: string, commit: () => T) => T
        >('plugins.retireBundle');
        return retire(id, version, commit);
      }
      return commit();
    } catch (cause) {
      const failures: string[] = [];
      for (const restore of undo.reverse()) {
        try { await restore(); } catch (e) { failures.push(String(e)); }
      }
      const error = cause instanceof RegistryError && !failures.length ? cause :
        new RegistryError([String(cause), ...failures].join(' / '));
      error.operationId = pending.id;
      this.dao.atomic(() => {
        if (error.status !== 409) this.dao.recordError(id, error.message);
        this.dao.recordOperation({ ...pending, status: undo.length && !failures.length ? 'rolled_back' : 'failed',
          completedAt: now(), error: error.message });
      });
      throw error;
    }
  }
}
