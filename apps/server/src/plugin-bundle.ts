import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Microkernel } from '@harness/kernel';
import { HostResourceBroker, runBrokeredCapability, runPureFragment } from '@harness/sandbox';
import type { SecretVault } from '@harness/provider';
import type { HarnessStore } from './store.js';
import { legacyBundleKey, replaceLegacyTool, toolBundleId, validateToolName } from './tool-manager.js';
import { bundleLimit, checkPath, fileLimit, scanUi, validPanel } from './plugins/ui-plugin-files.js';
import type { WorkspacePresetScript } from './plugins/trace-crystallizer.js';
import type { BundleVersion } from './store-plugins.js';
import { digest, packageFiles, portableFiles, prepare, snapshot } from './plugin-bundle-archive.js';
import { BundleLifecycle } from './plugin-bundle-lifecycle.js';
import type {
  BundleDraft, InternalBundleRecord, LoadedPluginBundleView, PluginBundleChangeEvent, PortablePluginBundlePackage,
} from './plugin-bundle-types.js';

export type {
  BundleDraft, LoadedPluginBundleView, PluginBundleChangeEvent, PluginBundleManifest, PluginBundleToolSpec,
  PortablePluginBundlePackage,
} from './plugin-bundle-types.js';
export const BUNDLE_MANAGER_SERVICE = 'plugins.bundles';

function singleToolBundle(input: BundleDraft, previous?: PortablePluginBundlePackage): PortablePluginBundlePackage {
  const prior = previous?.manifest;
  const tool = prior?.tools?.[0];
  if (prior && (prior.tools?.length !== 1 || (input.name && input.name !== tool?.name)))
    throw new Error('请使用 manifest 和 files 更新多工具插件或更名');
  const name = (input.name ?? tool?.name ?? '').trim();
  const description = input.description ?? tool?.description ?? name;
  const entry = tool?.entry ?? 'tools/main.js';
  if (!input.sourceCode?.trim()) throw new Error('缺少工具源码 sourceCode');
  return {
    format: 'o-agent-plugin-bundle/v2', exportedAt: new Date().toISOString(),
    manifest: {
      ...prior, id: input.pluginId ?? input.id ?? toolBundleId(name), name: prior?.name ?? name,
      version: input.version ?? '1.0.0', description: prior?.description ?? description, apiVersion: 2,
      tools: [{ name, description, entry, tier: input.tier ?? (tool?.tier === 'L3_RELEASE' ? 'L3_RELEASE' : 'L1_FRAGMENT'),
        sampleInput: input.sampleInput ?? tool?.sampleInput ?? {}, permissions: input.permissions ?? tool?.permissions }],
    },
    files: { ...previous?.files, [entry]: input.sourceCode },
  };
}

function nextVersion(current: string, versions: BundleVersion[]) {
  const [major, minor, patch] = current.split(/[-+]/)[0].split('.');
  let next = BigInt(patch);
  let candidate: string;
  do { candidate = `${major}.${minor}.${++next}`; }
  while (versions.some(v => v.version === candidate));
  return candidate;
}

// Validate author-supplied samples without granting access to live data,
// credentials or the network, including while an upgrade awaits approval.
async function probeTool(item: InternalBundleRecord['toolSources'][number]) {
  const { spec, sourceCode, permissions } = item;
  const { timeoutMs, maxMemoryMb } = permissions;
  const input = spec.sampleInput ?? {};
  if (typeof input !== 'object' || Array.isArray(input)) throw new Error('sampleInput 必须是对象');
  if (![timeoutMs, maxMemoryMb].every(value => Number.isSafeInteger(value) && value > 0))
    throw new Error('工具超时和内存配置须为正整数');
  const params = { sourceCode, input, timeoutMs, maxMemoryMb };
  if (spec.tier !== 'L3_RELEASE') return runPureFragment(params);
  const scratch = await fs.mkdtemp(path.join(os.tmpdir(), 'o-agent-probe-'));
  try {
    const broker = new HostResourceBroker('probe.' + spec.name, scratch,
      { ...permissions, netHttpsHosts: [], secretNames: [] });
    return await runBrokeredCapability({ ...params, broker });
  } finally {
    await fs.rm(scratch, { recursive: true, force: true });
  }
}

export class PluginBundleManager {
  private readonly versions: BundleLifecycle;
  private readonly listeners = new Set<(event: PluginBundleChangeEvent) => void>();

  constructor(
    private readonly kernel: Microkernel,
    private readonly store: HarnessStore,
    public readonly pluginsRootDir: string,
    public readonly vault?: SecretVault,
    options: { drainTimeoutMs?: number } = {},
  ) {
    this.versions = new BundleLifecycle(kernel, store, pluginsRootDir, vault,
      event => this.notifyChange(event), options.drainTimeoutMs);
    kernel.provideService(kernel.rootScope, BUNDLE_MANAGER_SERVICE, this);
  }

  subscribe(listener: (event: PluginBundleChangeEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  protected notifyChange(event: PluginBundleChangeEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch (error) {
        console.warn('插件变更监听器失败', event.pluginId, error);
      }
    }
  }

  private get dao() { return this.store.plugins; }
  private writes = Promise.resolve();

  // Serialize mutations across the dependency graph, without holding a DB lock during await.
  private exclusive<T>(fn: () => Promise<T>): Promise<T> {
    const task = this.writes.then(fn);
    this.writes = task.then(() => undefined, () => undefined);
    return task;
  }

  async init(): Promise<void> {
    await this.versions.restore();
    try {
      await this.migrateLegacyCustomTools(this.store);
    } catch (error) {
      // Hydration will still load the enabled originals for any failed conversions.
      console.warn('旧工具自动迁移未完成', error);
    }
  }

  async migrateLegacyCustomTools(store: HarnessStore): Promise<{ migrated: number; skipped: number }> {
    if (store !== this.store) throw new Error('迁移必须使用当前插件库');
    return this.exclusive(async () => {
      let migrated = 0, skipped = 0;
      const failures: unknown[] = [];
      for (const tool of store.listCustomTools()) {
        const id = toolBundleId(tool.name);
        const rows = this.dao.versions(id);
        // Keep a per-row marker as well, so deleting a migrated bundle is durable.
        if (store.getSetting(legacyBundleKey(tool.id), '') || rows.some(r => r.status !== 'quarantined')) {
          skipped++;
          continue;
        }
        try {
          // Do not repeat L3 sample side effects during conversion.
          const pkg = singleToolBundle({ ...tool, id, version: tool.version || '1.0.0' });
          const files = packageFiles(pkg);
          const { manifest } = prepare(files, '');
          // Resume an interrupted archive only when the bytes match exactly.
          if (rows.length && (rows.length !== 1 || rows[0].digestSha256 !== digest(files) ||
              Object.hasOwn(this.versions.getEnabledOverrides(), id))) {
            skipped++;
            continue;
          }
          const row = await this.versions.archive.save(files, manifest);
          await replaceLegacyTool(this.kernel, tool, async () => {
            await this.versions.switchTo(row, false, tool);
          });
          migrated++;
        } catch (error) {
          failures.push(new Error(tool.name + '：' + String(error), { cause: error }));
        }
      }
      const key = 'legacy_custom_tools_migrated';
      const complete = failures.length === 0;
      if (store.getSetting<boolean | null>(key, null) !== complete) store.setSetting(key, complete);
      if (store.getSetting<boolean | null>(key, null) !== complete) throw new Error('迁移标记回读失败');
      if (failures.length) throw new AggregateError(failures, '旧工具迁移失败：' + failures.join(', '));
      return { migrated, skipped };
    });
  }

  previewUpgrade(pkg: PortablePluginBundlePackage) {
    return this.versions.previewUpgrade(pkg);
  }

  lifecycle(id: string) {
    return this.versions.lifecycle(id);
  }

  listLifecycle() {
    return this.versions.listLifecycle();
  }

  async installVersion(pkg: PortablePluginBundlePackage, approveEscalation = false) {
    const files = packageFiles(pkg);
    const { manifest } = prepare(files, '');
    return this.exclusive(() => this.versions.installPrepared(files, manifest, approveEscalation));
  }

  /** Authoring path shared by manage_plugin and tools/create with asBundle. */
  async publishDraft(action: 'create' | 'update', input: BundleDraft, signal?: AbortSignal) {
    return this.exclusive(async () => {
      signal?.throwIfAborted();
      const manifest = input.bundle?.manifest ?? input.manifest;
      const id = input.pluginId ?? input.id ?? manifest?.id ?? toolBundleId(input.name?.trim() ?? '');
      if (/^core:/i.test(id) || (manifest && manifest.id !== id)) throw new Error('保留或不匹配的插件 ID');
      const versions = this.dao.versions(id);
      if (action === 'create' && (versions.some(v => v.status !== 'quarantined') ||
          Object.hasOwn(this.versions.getEnabledOverrides(), id))) throw new Error('插件已存在，请使用 update');
      const previous = action === 'update' ? await this.exportBundle(id) : undefined;
      const version = input.version ?? manifest?.version ??
        (previous ? nextVersion(previous.manifest.version, versions) : '1.0.0');
      // After an interrupted first mount, the archive permits an exact byte-for-byte retry.
      if (previous && versions.some(v => v.version === version)) throw new Error('请使用新版本号');
      const patch = input.bundle?.files ?? input.files;
      if (input.sourceCode !== undefined && (manifest || patch)) throw new Error('单脚本和多文件不能混用');
      const pkg: PortablePluginBundlePackage = manifest || (previous && patch) ? {
        format: 'o-agent-plugin-bundle/v2', exportedAt: new Date().toISOString(),
        manifest: { ...(manifest ?? previous!.manifest), apiVersion: 2, version },
        files: manifest ? patch ?? {} : { ...previous!.files, ...patch },
      } : singleToolBundle({ ...input, id, version }, previous);
      const files = packageFiles(pkg);
      let total = 0;
      for (const [file, content] of Object.entries(files)) {
        checkPath(file);
        const bytes = Buffer.byteLength(content);
        total += bytes;
        if (bytes > fileLimit || total > bundleLimit) throw new Error('单文件上限 512 KiB，插件包上限 2 MiB');
        if (file.startsWith('ui/')) scanUi(file, String(content));
      }
      const rec = prepare(files, '');
      if (rec.manifest.uiPanels?.some(p => !validPanel(p))) throw new Error('无效的 UI 面板');
      const active = this.kernel.listActiveCapabilities();
      for (const item of rec.toolSources) {
        validateToolName(item.spec.name);
        if (active.some(c => c.name === item.spec.name && c.id !== `bundle.${id}.${item.spec.name}`))
          throw new Error('已挂载同名工具：' + item.spec.name);
        if (item.spec.tier === 'L2_CAPSULE') throw new Error('新脚本请使用 L1_FRAGMENT，L2 需要独立回放验证');
        signal?.throwIfAborted();
        await probeTool(item);
      }
      signal?.throwIfAborted();
      return this.versions.installPrepared(files, rec.manifest, false);
    });
  }

  async approveUpgrade(id: string, version: string) {
    return this.exclusive(async () => {
      const row = this.dao.version(id, version);
      if (row.status !== 'pending_approval') throw new Error('版本未处于待审批状态');
      const bundle = await this.versions.switchTo(row);
      await this.versions.archive.trim(id);
      return { bundle, summary: this.lifecycle(id) };
    });
  }

  async rejectUpgrade(id: string, version: string) {
    return this.exclusive(async () => {
      if (this.dao.version(id, version).status !== 'pending_approval') throw new Error('版本未处于待审批状态');
      this.dao.atomic(() => this.dao.mark(id, version, 'quarantined', '升级已拒绝'));
      await this.versions.archive.trim(id);
      return this.lifecycle(id);
    });
  }

  async rollback(id: string, version: string) {
    return this.exclusive(async () => {
      const row = this.dao.version(id, version);
      if (row.status !== 'archived') throw new Error('只能回滚到已激活过的归档版本');
      const bundle = await this.versions.switchTo(row, true);
      return { bundle, summary: this.lifecycle(id) };
    });
  }

  getSettings(id: string) {
    return this.versions.runtime.getSettings(id);
  }

  async putSettings(id: string, values: Record<string, unknown>, secrets: Record<string, unknown> = {}) {
    return this.exclusive(async () => this.versions.runtime.putSettings(id, values, secrets));
  }

  async purgeData(id: string) {
    return this.exclusive(async () => {
      this.dao.purgeData(id);
    });
  }

  async checkedBundle(id: string) {
    const rec = this.versions.runtime.requireBundle(id);
    return this.versions.archive.checked(this.dao.version(id, rec.manifest.version));
  }

  async importBundle(pkg: PortablePluginBundlePackage): Promise<LoadedPluginBundleView> {
    const result = await this.installVersion(pkg);
    if (result.status === 'active') return result.bundle;
    throw new Error(result.status === 'pending_approval' ? '升级待审批 pending_approval' : result.preview.incompatibleReason);
  }

  async loadDirectory(bundleDir: string): Promise<LoadedPluginBundleView> {
    const files = await snapshot(bundleDir);
    const { manifest } = prepare(files, bundleDir);
    if (path.resolve(bundleDir) === path.resolve(this.versions.archive.root(manifest.id)) && !this.dao.versions(manifest.id).length) {
      return this.exclusive(async () => {
        await this.versions.migrateDirectory(bundleDir);
        const row = this.dao.version(manifest.id, manifest.version);
        const reason = this.versions.incompatibility(manifest);
        if (reason) {
          this.dao.mark(manifest.id, manifest.version, 'incompatible', reason);
          throw new Error(reason);
        }
        try { return await this.versions.switchTo(row); }
        catch (err) {
          this.dao.mark(manifest.id, manifest.version, 'quarantined', String(err));
          throw err;
        }
      });
    }
    return this.importBundle({ format: manifest.apiVersion === 2 ? 'o-agent-plugin-bundle/v2' : 'o-agent-plugin-bundle/v1',
      exportedAt: new Date().toISOString(), manifest, files: portableFiles(files) });
  }

  async exportBundle(id: string): Promise<PortablePluginBundlePackage> {
    const rec = this.versions.runtime.requireBundle(id);
    const { files } = await this.versions.archive.checked(this.dao.version(id, rec.manifest.version));
    return { format: rec.manifest.apiVersion === 2 ? 'o-agent-plugin-bundle/v2' : 'o-agent-plugin-bundle/v1',
      exportedAt: new Date().toISOString(), manifest: structuredClone(rec.manifest), files: portableFiles(files) };
  }

  async toggleBundle(id: string, enabled: boolean): Promise<LoadedPluginBundleView> {
    return this.exclusive(() => this.versions.toggleBundle(id, enabled));
  }

  async deleteBundle(id: string): Promise<void> {
    return this.exclusive(() => this.versions.deleteBundle(id));
  }

  getBundle(id: string): LoadedPluginBundleView | undefined {
    return this.versions.getBundle(id);
  }

  listBundles(): LoadedPluginBundleView[] {
    return this.versions.listBundles();
  }

  listActiveBundlePresets(): WorkspacePresetScript[] {
    return this.versions.listActiveBundlePresets();
  }
}
