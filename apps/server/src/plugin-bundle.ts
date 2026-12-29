import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  canonicalJSON, computeDigest, sha256Hex,
  type PluginBundleLifecycleSummary, type PluginPublicSettingsView, type PluginUpgradePreview,
  type CapabilityContract,
  type PermissionManifest,
  type PluginSettingFieldSchema,
  type PluginUiPanelSpec,
} from '@harness/protocol';
import {
  type KernelPlugin,
  type Microkernel,
  type PluginLifecycleState,
} from '@harness/kernel';
import {
  auditCapabilitySource,
  HostResourceBroker,
  runBrokeredCapability,
  runPureFragment,
} from '@harness/sandbox';
import type { SecretVault } from '@harness/provider';
import type { HarnessStore, StoredCustomTool } from './store.js';
import { legacyBundleKey, replaceLegacyTool, toolBundleId, toolSecretKey, validateToolName } from './tool-manager.js';
import { bundleLimit, checkPath, fileLimit, scanUi, validPanel } from './plugins/ui-plugin-files.js';
import type { WorkspacePresetScript } from './plugins/trace-crystallizer.js';
import { DEFAULT_PLUGIN_KV_QUOTA_BYTES, type BundleVersion } from './store-plugins.js';
import { dependency, effectivePermissions, permissionDiff, satisfiesVersion, validateField, validateManifest }
  from './plugins/extensions/track9-plugin-lifecycle.js';

export interface PluginBundleToolSpec {
  name: string;
  description: string;
  entry: string;
  tier?: StoredCustomTool['tier'];
  sampleInput?: Record<string, unknown>;
  permissions?: Partial<PermissionManifest>;
}

export interface PluginBundleManifest {
  id: string;
  name: string;
  version: string;
  description: string;
  author?: string;
  apiVersion?: 1 | 2;
  engineVersion?: string;
  changelog?: string;
  /** Plugin IDs, service:name, or plugin@range (space-separated SemVer AND). */
  requires?: string[];
  tools?: PluginBundleToolSpec[];
  skills?: string[];
  presetsFile?: string;
  uiPanels?: PluginUiPanelSpec[];
  /** L3 receives frozen input.settings / broker.settings. Secrets require a secretNames grant. */
  settingsSchema?: PluginSettingFieldSchema[];
}

export interface PortablePluginBundlePackage {
  format: 'o-agent-plugin-bundle/v1' | 'o-agent-plugin-bundle/v2';
  exportedAt: string;
  manifest: PluginBundleManifest;
  /** Map of relative posix file path -> UTF-8 file content (excluding plugin.json which is in `manifest`). */
  files: Record<string, string>;
}

export interface LoadedPluginBundleView {
  id: string;
  name: string;
  version: string;
  apiVersion: 1 | 2;
  engineVersion?: string;
  description: string;
  author?: string;
  sourceDir: string;
  requires: string[];
  enabled: boolean;
  lifecycleState: PluginLifecycleState;
  tools: string[];
  skills: Array<{ name: string; content: string; relPath: string }>;
  presets: WorkspacePresetScript[];
  uiPanels: PluginUiPanelSpec[];
  settingsSchema: PluginSettingFieldSchema[];
  error?: string;
}

export type PluginBundleChangeEvent = {
  kind: 'loaded' | 'toggled' | 'deleted' | 'upgraded' | 'rolled_back';
  pluginId: string;
  version?: string;
};

interface InternalBundleRecord {
  manifest: PluginBundleManifest;
  sourceDir: string;
  toolSources: Array<{ spec: PluginBundleToolSpec; sourceCode: string; permissions: PermissionManifest }>;
  skills: Array<{ name: string; content: string; relPath: string }>;
  presets: WorkspacePresetScript[];
  error?: string;
}

type Files = Record<string, string | Buffer>;

export const BUNDLE_MANAGER_SERVICE = 'plugins.bundles';

export interface BundleDraft {
  id?: string;
  pluginId?: string;
  version?: string;
  name?: string;
  description?: string;
  sourceCode?: string;
  tier?: PluginBundleToolSpec['tier'];
  sampleInput?: Record<string, unknown>;
  permissions?: Partial<PermissionManifest>;
  manifest?: PluginBundleManifest;
  files?: Record<string, string>;
  bundle?: PortablePluginBundlePackage;
}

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
  if (timeoutMs < 500 || timeoutMs > 30000 || maxMemoryMb < 32 || maxMemoryMb > 256)
    throw new Error('工具资源限制应为 500~30000 ms、32~256 MiB');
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

function relativeFile(raw: string) {
  const rel = raw.replaceAll('\\', '/');
  if (rel.split('/').some(segment => !segment || /[ .]$|[<>:"|?*\x00-\x1f]/.test(segment) ||
      /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(segment))) throw new Error('非法插件路径');
  return rel;
}

function sanitizeDirName(id: string) {
  return relativeFile(id.replace(/[^a-zA-Z0-9._-]/g, '_'));
}

async function directory(dir: string, create = false) {
  if (create) await fs.mkdir(dir, { recursive: true });
  const stat = await fs.lstat(dir);
  if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error('插件目录无效或包含符号链接');
}

async function snapshot(dir: string): Promise<Files> {
  const files: Files = Object.create(null);
  async function visit(current: string, prefix: string) {
    await directory(current);
    for (const entry of await fs.readdir(current, { withFileTypes: true })) {
      const rel = relativeFile(prefix + entry.name);
      if (rel !== prefix + entry.name || entry.isSymbolicLink()) throw new Error('不安全的插件文件');
      const abs = path.join(current, entry.name);
      if (entry.isDirectory()) await visit(abs, rel + '/');
      else if (entry.isFile()) {
        const bytes = await fs.readFile(abs);
        const text = bytes.toString('utf8');
        files[rel] = Buffer.from(text).equals(bytes) ? text : bytes;
      } else throw new Error('不支持的插件文件');
    }
  }
  await visit(dir, '');
  return files;
}

// Sorted POSIX names + per-file byte hashes include plugin.json, UI assets and unreferenced files.
function digest(files: Files) {
  return sha256Hex(canonicalJSON(Object.keys(files).sort().map(key => [key, sha256Hex(files[key])])));
}

function portableFiles(files: Files): Record<string, string> {
  const result: Record<string, string> = Object.create(null);
  for (const [key, value] of Object.entries(files)) {
    if (key === 'plugin.json') continue;
    if (typeof value !== 'string') throw new Error('便携包仅支持 UTF-8 文件，无法无损导出：' + key);
    result[key] = value;
  }
  return result;
}

// A replay-verified L2 capsule retains its tier, but its execution permissions
// and static audit must be as strict as those of the L1 pure worker.
function validateBundleManifest(manifest: PluginBundleManifest) {
  if (!Array.isArray(manifest?.tools) || !manifest.tools.some(t => t?.tier === 'L2_CAPSULE'))
    return validateManifest(manifest);
  validateManifest({ ...manifest, tools: manifest.tools.map(t =>
    t.tier === 'L2_CAPSULE' ? { ...t, tier: 'L1_FRAGMENT' } : t) });
}

function packageFiles(pkg: PortablePluginBundlePackage): Files {
  if (!pkg || !['o-agent-plugin-bundle/v1', 'o-agent-plugin-bundle/v2'].includes(pkg.format))
    throw new Error('无效的插件包格式');
  validateBundleManifest(pkg.manifest);
  const files: Files = Object.create(null);
  files['plugin.json'] = canonicalJSON(pkg.manifest) + '\n';
  const names = new Set(['plugin.json']);
  for (const [key, value] of Object.entries(pkg.files ?? {})) {
    const rel = relativeFile(key);
    if (typeof value !== 'string' || names.has(rel.toLowerCase())) throw new Error('重复路径或文件格式无效');
    names.add(rel.toLowerCase());
    files[rel] = value;
  }
  return files;
}

function prepare(files: Files, sourceDir: string): InternalBundleRecord {
  const json = files['plugin.json'];
  if (typeof json !== 'string') throw new Error('缺少 UTF-8 plugin.json');
  const manifest: PluginBundleManifest = JSON.parse(json.replace(/^\uFEFF/, ''));
  validateBundleManifest(manifest);
  const file = (raw: string) => {
    const name = relativeFile(raw);
    const text = files[name];
    if (typeof text !== 'string') throw new Error('缺少 UTF-8 插件文件：' + name);
    return text;
  };
  const toolSources = (manifest.tools ?? []).map(spec => {
    const sourceCode = file(spec.entry);
    const audit = auditCapabilitySource(sourceCode, spec.tier === 'L3_RELEASE' ? 'L3_RELEASE' : 'L1_FRAGMENT');
    if (!audit.passed) throw new Error('插件安全审计未通过：' + audit.issues.map(i => i.message).join(', '));
    return { spec, sourceCode, permissions: effectivePermissions(spec) };
  });
  const skills = (manifest.skills ?? []).map(raw => {
    const relPath = relativeFile(raw);
    return { relPath, content: file(raw), name: path.posix.basename(relPath, path.posix.extname(relPath)) };
  });
  for (const panel of manifest.uiPanels ?? []) {
    if (panel.entry || panel.renderMode === 'sandbox_html') file(panel.entry!);
  }
  const presetFile = manifest.presetsFile && JSON.parse(file(manifest.presetsFile));
  const presets: WorkspacePresetScript[] = Array.isArray(presetFile?.presets)
    ? presetFile.presets.filter((p: WorkspacePresetScript) => p && typeof p.name === 'string' && typeof p.command === 'string') : [];
  return { manifest, sourceDir, toolSources, skills, presets };
}

export class PluginBundleManager {
  private readonly bundles = new Map<string, InternalBundleRecord>();
  private readonly listeners = new Set<(event: PluginBundleChangeEvent) => void>();

  constructor(
    private readonly kernel: Microkernel,
    private readonly store: HarnessStore,
    public readonly pluginsRootDir: string,
    public readonly vault?: SecretVault,
  ) {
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

  private getEnabledOverrides(): Record<string, boolean> {
    return this.store.getSetting<Record<string, boolean>>('plugin_bundle_overrides', {});
  }

  private setEnabledOverride(id: string, enabled: boolean): void {
    const cur = this.getEnabledOverrides();
    cur[id] = enabled;
    this.store.setSetting('plugin_bundle_overrides', cur);
    if (this.getEnabledOverrides()[id] !== enabled) throw new Error('启用状态保存失败');
  }

  private get dao() { return this.store.plugins; }
  private writes = Promise.resolve();

  // Serialize mutations across the dependency graph, without holding a DB lock during await.
  private exclusive<T>(fn: () => Promise<T>): Promise<T> {
    const task = this.writes.then(fn);
    this.writes = task.then(() => undefined, () => undefined);
    return task;
  }

  private root(id: string) {
    const dir = sanitizeDirName(id);
    if (this.dao.pluginIds().some(other => other !== id && sanitizeDirName(other).toLowerCase() === dir.toLowerCase()))
      throw new Error('插件目录名称冲突');
    return path.join(this.pluginsRootDir, dir);
  }

  private async versionsDir(id: string, create = false) {
    const base = this.root(id);
    await directory(this.pluginsRootDir, create);
    await directory(base, create);
    const versions = path.join(base, 'versions');
    await directory(versions, create);
    return versions;
  }

  private async checked(row: BundleVersion) {
    const dir = path.join(await this.versionsDir(row.pluginId), relativeFile(row.version));
    const files = await snapshot(dir);
    if (digest(files) !== row.digestSha256) throw new Error('插件归档 SHA-256 摘要不匹配，拒绝加载');
    const rec = prepare(files, dir);
    if (rec.manifest.id !== row.pluginId || rec.manifest.version !== row.version ||
        canonicalJSON(rec.manifest) !== canonicalJSON(row.manifest)) throw new Error('归档清单与版本记录不符');
    return { rec, files };
  }

  private async archive(files: Files, manifest: PluginBundleManifest) {
    const { id, version } = manifest;
    const hash = digest(files);
    const existing = this.dao.versions(id).find(v => v.version === version);
    if (existing) {
      const stored = await this.checked(existing);
      if (existing.digestSha256 !== hash) {
        // Flat installs may use indentation/BOM different from the portable serializer.
        const canonical = { ...stored.files, 'plugin.json': canonicalJSON(stored.rec.manifest) + '\n' };
        if (digest(canonical) !== hash) throw new Error('同一版本不可覆盖，请使用新版本号');
      }
      return existing;
    }
    if (!this.dao.versions(id).length) {
      const dir = this.root(id);
      await directory(this.pluginsRootDir, true);
      await fs.mkdir(dir, { recursive: true });
      await directory(dir);
      const entries = await fs.readdir(dir);
      if (entries.length && (entries.length !== 1 || entries[0] !== 'versions'))
        throw new Error('插件目录已被占用');
      if (entries.length && (await fs.readdir(await this.versionsDir(id))).length)
        throw new Error('存在未登记归档，拒绝覆盖');
    }
    const base = await this.versionsDir(id, true);
    const target = path.join(base, version);
    const staging = await fs.mkdtemp(path.join(base, '.install-'));
    let published = false;
    try {
      for (const [name, text] of Object.entries(files)) {
        const dest = path.join(staging, relativeFile(name));
        await fs.mkdir(path.dirname(dest), { recursive: true });
        await fs.writeFile(dest, text, { flag: 'wx' });
      }
      if (digest(await snapshot(staging)) !== hash) throw new Error('归档回读失败');
      await fs.rename(staging, target);
      published = true;
      return this.dao.atomic(() => this.dao.insertVersion(manifest, hash));
    } catch (err) {
      await fs.rm(published ? target : staging, { recursive: true, force: true });
      throw err;
    }
  }

  private async trim(id: string) {
    const rows = this.dao.versions(id);
    const obsolete = [
      ...rows.filter(v => v.status === 'archived').slice(5),
      ...rows.filter(v => v.status === 'incompatible' || v.status === 'quarantined').slice(5),
    ];
    for (const row of obsolete) {
      const base = await this.versionsDir(id);
      const dir = path.join(base, relativeFile(row.version));
      try { await directory(dir); }
      catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
        this.dao.forgetVersion(id, row.version);
        continue;
      }
      const tomb = await fs.mkdtemp(path.join(base, '.prune-'));
      const moved = path.join(tomb, 'version');
      await fs.rename(dir, moved);
      try { this.dao.forgetVersion(id, row.version); }
      catch (err) { await fs.rename(moved, dir); throw err; }
      await fs.rm(tomb, { recursive: true });
    }
  }
  // Flat Phase 1 installs were already trusted by their operator. Move the entire
  // directory (including unknown assets) without rewriting its manifest or files.
  private async migrate(dir: string) {
    const files = await snapshot(dir);
    const { manifest } = prepare(files, dir);
    const { id, version } = manifest;
    if (this.dao.versions(id).length || this.kernel.getPluginState(id) !== 'unmounted')
      throw new Error('旧版插件与现有记录冲突');
    const final = this.root(id);
    const temporary = await fs.mkdtemp(path.join(this.pluginsRootDir, '.migrate-'));
    const source = path.join(temporary, 'legacy');
    await fs.rename(dir, source);
    let moved = source;
    let created = false;
    try {
      await fs.mkdir(final);
      created = true;
      const target = path.join(await this.versionsDir(id, true), version);
      await fs.rename(source, target);
      moved = target;
      this.dao.atomic(() => {
        this.dao.insertVersion(manifest, digest(files));
        this.dao.mark(id, version, 'active');
        this.setEnabledOverride(id, this.getEnabledOverrides()[id] ?? true);
      });
    } catch (err) {
      if (moved !== source) await fs.rename(moved, source);
      if (created) {
        const children = await fs.readdir(final);
        if (children.includes('versions')) await fs.rmdir(path.join(final, 'versions'));
        await fs.rmdir(final);
      }
      await fs.rename(source, dir);
      throw err;
    } finally {
      await fs.rmdir(temporary);
    }
  }

  async init(): Promise<void> {
    await directory(this.pluginsRootDir, true);
    for (const item of await fs.readdir(this.pluginsRootDir, { withFileTypes: true })) {
      if (!item.isDirectory()) continue;
      const dir = path.join(this.pluginsRootDir, item.name);
      try {
        if ((await fs.readdir(dir)).includes('plugin.json')) await this.migrate(dir);
      } catch (err) {
        console.warn('插件迁移失败，已跳过', item.name, String(err));
      }
    }

    const remaining = new Map<string, InternalBundleRecord>();
    for (const id of this.dao.pluginIds()) {
      const row = this.dao.versions(id).find(v => v.isActive);
      if (!row) continue;
      try {
        const { rec } = await this.checked(row);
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
            await this.mountRecord(rec, !!this.incompatibility(rec.manifest));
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
          // The legacy tool already passed its sample. Do not repeat L3 side effects.
          const pkg = singleToolBundle({ ...tool, id, version: tool.version || '1.0.0' });
          const files = packageFiles(pkg);
          const { manifest } = prepare(files, '');
          // Resume an interrupted archive only when the bytes match exactly.
          if (rows.length && (rows.length !== 1 || rows[0].digestSha256 !== digest(files) ||
              Object.hasOwn(this.getEnabledOverrides(), id))) {
            skipped++;
            continue;
          }
          const row = await this.archive(files, manifest);
          await replaceLegacyTool(this.kernel, tool, async () => {
            await this.switchTo(row, false, tool);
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

  private incompatibility(m: PluginBundleManifest, restoring = false): string | undefined {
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

  private async unmount(id: string) {
    const report = await this.kernel.unmountPlugin(id);
    if (report.errors.length || this.kernel.getPluginState(id) !== 'unmounted')
      throw new Error('卸载插件失败：' + report.errors.join(', '));
    return report.suspendedDependents;
  }

  private async switchTo(row: BundleVersion, rollback = false, legacy?: StoredCustomTool): Promise<LoadedPluginBundleView> {
    const { pluginId: id, version } = row;
    const { rec } = await this.checked(row);
    const reason = this.incompatibility(rec.manifest);
    if (reason) throw new Error(reason);
    const prior = this.bundles.get(id);
    const state = this.kernel.getPluginState(id);
    if (!prior && state !== 'unmounted') throw new Error('插件 ID 已被占用');
    if (prior?.manifest.version === version && state === 'mounted') return this.toView(prior);
    try {
      const dependents = prior ? await this.unmount(id) : [];
      const enabled = legacy?.enabled ?? true;
      if (enabled) await this.mountRecord(rec);
      if (dependents.some(dep => this.kernel.getPluginState(dep) !== 'mounted'))
        throw new Error('下游依赖恢复失败');
      this.dao.atomic(() => {
        this.dao.mark(id, version, 'active');
        this.setEnabledOverride(id, enabled);
        if (legacy) {
          const latest = this.store.getCustomTool(legacy.id);
          if (latest?.digest !== legacy.digest || latest.enabled !== legacy.enabled)
            throw new Error('迁移期间旧工具已变化');
          this.store.saveCustomTool({ ...latest, enabled: false });
          this.store.setSetting(legacyBundleKey(legacy.id), id);
          if (this.store.getCustomTool(legacy.id)?.enabled !== false ||
              this.store.getSetting(legacyBundleKey(legacy.id), '') !== id ||
              this.kernel.listActiveCapabilities().some(c => c.id === legacy.id))
            throw new Error('旧工具未正确停用');
        }
      });
    } catch (err) {
      try {
        await this.unmount(id);
        if (prior && state !== 'unmounted') await this.mountRecord(prior, state === 'suspended');
      } catch (restoreError) {
        if (prior) prior.error = '恢复失败：' + String(restoreError);
        throw new Error('插件切换失败且原版本无法恢复：' + String(restoreError));
      }
      throw new Error('插件切换失败，已恢复原状态：' + String(err));
    }
    this.bundles.set(id, rec);
    this.notifyChange({ kind: rollback ? 'rolled_back' : prior ? 'upgraded' : 'loaded', pluginId: id, version });
    return this.toView(rec);
  }

  async installVersion(pkg: PortablePluginBundlePackage, approveEscalation = false) {
    const files = packageFiles(pkg);
    const { manifest } = prepare(files, '');
    return this.exclusive(() => this.installPrepared(files, manifest, approveEscalation));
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
          Object.hasOwn(this.getEnabledOverrides(), id))) throw new Error('插件已存在，请使用 update');
      const previous = action === 'update' ? await this.exportBundle(id) : undefined;
      const version = input.version ?? manifest?.version ??
        (previous ? nextVersion(previous.manifest.version, versions) : '1.0.0');
      // After an interrupted first mount, archive() permits an exact byte-for-byte retry.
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
      return this.installPrepared(files, rec.manifest, false);
    });
  }

  private async installPrepared(files: Files, manifest: PluginBundleManifest, approveEscalation: boolean) {
    const { id, version } = manifest;
    if (!this.bundles.has(id) && this.kernel.getPluginState(id) !== 'unmounted')
      throw new Error('插件 ID 已被占用');
    const preview = this.preview(manifest);
    const row = await this.archive(files, manifest);
    if (!preview.compatible) {
      if (!row.isActive) this.dao.atomic(() => this.dao.mark(id, version, 'incompatible', preview.incompatibleReason));
      await this.trim(id);
      return { status: 'incompatible' as const, preview };
    }
    if (preview.requiresApproval && approveEscalation !== true) {
      this.dao.atomic(() => this.dao.mark(id, version, 'pending_approval'));
      await this.trim(id);
      return { status: 'pending_approval' as const, preview };
    }
    let bundle: LoadedPluginBundleView;
    try { bundle = await this.switchTo(row); }
    catch (err) {
      if (row.status === 'quarantined') this.dao.mark(id, version, 'quarantined', String(err));
      await this.trim(id);
      throw err;
    }
    await this.trim(id);
    return { status: 'active' as const, bundle, summary: this.lifecycle(id) };
  }

  async approveUpgrade(id: string, version: string) {
    return this.exclusive(async () => {
      const row = this.dao.version(id, version);
      if (row.status !== 'pending_approval') throw new Error('版本未处于待审批状态');
      const bundle = await this.switchTo(row);
      await this.trim(id);
      return { bundle, summary: this.lifecycle(id) };
    });
  }

  async rejectUpgrade(id: string, version: string) {
    return this.exclusive(async () => {
      if (this.dao.version(id, version).status !== 'pending_approval') throw new Error('版本未处于待审批状态');
      this.dao.atomic(() => this.dao.mark(id, version, 'quarantined', '升级已拒绝'));
      await this.trim(id);
      return this.lifecycle(id);
    });
  }

  async rollback(id: string, version: string) {
    return this.exclusive(async () => {
      const row = this.dao.version(id, version);
      if (row.status !== 'archived') throw new Error('只能回滚到已激活过的归档版本');
      const bundle = await this.switchTo(row, true);
      return { bundle, summary: this.lifecycle(id) };
    });
  }
  private requireBundle(id: string) {
    const rec = this.bundles.get(id);
    if (!rec) throw new Error('插件包不存在');
    return rec;
  }

  getSettings(id: string): PluginPublicSettingsView {
    const schema = structuredClone(this.requireBundle(id).manifest.settingsSchema ?? []);
    const saved = this.dao.settings(id);
    const values: PluginPublicSettingsView['values'] = {};
    const secretHints: PluginPublicSettingsView['secretHints'] = {};
    for (const field of schema) {
      const key = field.key;
      if (field.type === 'secret') {
        secretHints[key] = saved.encrypted[key] ? { configured: true, hint: '••••••••' } : { configured: false };
      } else {
        const value = saved.values[key] ?? field.default;
        if (value !== undefined) values[key] = value;
      }
    }
    return { pluginId: id, schema, values, secretHints, updatedAt: saved.updatedAt };
  }

  async putSettings(id: string, values: Record<string, unknown>, secrets: Record<string, unknown> = {}) {
    return this.exclusive(async () => {
      const { schema } = this.getSettings(id);
      for (const [secret, data] of [[false, values], [true, secrets]] as const) {
        if (!data || typeof data !== 'object' || Array.isArray(data) ||
            Object.keys(data).some(k => !schema.some(f => f.key === k && (f.type === 'secret') === secret)))
          throw new Error('未知字段或 secret 分区错误');
      }
      const next = this.dao.settings(id);
      for (const f of schema) {
        const k = f.key;
        if (f.type === 'secret') {
          delete next.values[k];
          const rawSecret = Object.hasOwn(secrets, k) ? secrets[k] :
            next.encrypted[k] ? this.vault?.decrypt(next.encrypted[k]) : undefined;
          const value = rawSecret === null ? undefined : rawSecret;
          validateField(f, value);
          if (value === '' || value === undefined) delete next.encrypted[k];
          else {
            if (!this.vault || typeof value !== 'string') throw new Error('插件密钥不可用');
            next.encrypted[k] = this.vault.encrypt(value);
            if (this.vault.decrypt(next.encrypted[k]) !== value) throw new Error('密钥加密校验失败');
          }
        } else {
          const value = Object.hasOwn(values, k) ? values[k] : f.default;
          validateField(f, value);
          if (value === undefined) delete next.values[k];
          else next.values[k] = value as string | number | boolean;
        }
      }
      return this.dao.atomic(() => {
        this.dao.saveSettings(id, next);
        return this.getSettings(id);
      });
    });
  }

  async purgeData(id: string) {
    return this.exclusive(async () => {
      this.dao.purgeData(id);
    });
  }

  private async invokeRelease(rec: InternalBundleRecord, item: InternalBundleRecord['toolSources'][number],
    contract: CapabilityContract, workspace: string, args: Record<string, unknown>) {
    const { id } = rec.manifest;
    if (this.bundles.get(id) !== rec || this.kernel.getPluginState(id) !== 'mounted')
      throw new Error('插件版本已失效');
    const { schema, values, secretHints } = this.getSettings(id);
    const secrets = new Map<string, string>();
    const legacy = item.permissions.secretNames.length && this.store.getCustomTool(item.spec.name);
    if (legacy && this.vault && this.store.getSetting(legacyBundleKey(legacy.id), '') === id) {
      // Old credentials stay bound to the exact original code and authority.
      for (const name of item.permissions.secretNames) {
        const key = toolSecretKey(legacy.id, item.sourceCode, item.permissions, name);
        const secret = this.store.getSetting(key, '');
        if (secret) secrets.set(name, this.vault.decrypt(secret));
      }
    }
    const { encrypted } = this.dao.settings(id);
    for (const field of schema) {
      const key = field.key;
      if (field.type !== 'secret') validateField(field, values[key]);
      else {
        if (field.required && !secretHints[key].configured) throw new Error('插件密钥尚未配置');
        if (item.permissions.secretNames.includes(key) && encrypted[key]) {
          if (!this.vault) throw new Error('插件 Vault 不可用');
          const value = this.vault.decrypt(encrypted[key]);
          validateField(field, value);
          secrets.set(key, value);
        }
      }
    }
    const broker = new HostResourceBroker(contract.id, workspace, item.permissions, secrets);
    // JSON worker transfer drops frozen descriptors. Freeze the scalar-only schema
    // snapshot inside the worker. Only the broker receives the scoped secret map.
    const sourceCode = schema.length ? `(input, broker) => {
      const settings = Object.freeze(input.settings);
      Object.defineProperty(input, 'settings', { value: settings, writable: false, configurable: false });
      return (\n${item.sourceCode}\n)(input, Object.freeze({ ...broker, settings }), settings);
    }` : item.sourceCode;
    try {
      const result = await runBrokeredCapability({ sourceCode, broker,
        input: schema.length ? { ...args, settings: values } : args,
        timeoutMs: item.permissions.timeoutMs, maxMemoryMb: item.permissions.maxMemoryMb });
      if (secrets.size) {
        const serialized = JSON.stringify(result.output);
        for (const value of secrets.values()) {
          if (serialized.includes(JSON.stringify(value).slice(1, -1))) throw new Error('密钥回显');
        }
      }
      return result;
    } catch (err) {
      if (secrets.size) throw new Error('插件执行失败或输出包含受保护的密钥');
      throw err;
    }
  }

  private async mountRecord(rec: InternalBundleRecord, suspended = false): Promise<void> {
    const plugin: KernelPlugin = {
      id: rec.manifest.id,
      name: rec.manifest.name,
      requires: rec.manifest.requires?.map(raw => dependency(raw).id),
      setup: (kernel, scope) => {
        for (const item of rec.toolSources) {
          const { spec, sourceCode, permissions } = item;
          const now = new Date().toISOString();
          const tier = spec.tier ?? 'L1_FRAGMENT';
          if (tier === 'L2_CAPSULE') {
            // A portable manifest alone cannot confer local replay verification.
            const proof = computeDigest({ tier, name: spec.name, version: rec.manifest.version, sourceCode, permissions });
            if (!this.store.getSetting('verified:' + proof, false) && this.store.getCustomTool(spec.name)?.digest !== proof)
              throw new Error('L2 工具缺少本地回放验证记录');
          }
          const contract: CapabilityContract = {
            id: `bundle.${rec.manifest.id}.${spec.name}`,
            name: spec.name,
            version: rec.manifest.version,
            tier,
            digest: computeDigest({ version: rec.manifest.version, bundleId: rec.manifest.id, name: spec.name, sourceCode, permissions }),
            runtimeScope: 'portable',
            effectClass:
              tier === 'L3_RELEASE' && permissions.netHttpsHosts.length > 0
                ? 'irreversible'
                : tier === 'L3_RELEASE' && permissions.fsWritePaths.length > 0
                  ? 'compensatable'
                  : 'read_only',
            description: `[插件包:${rec.manifest.name}] ${spec.description}`,
            tags: ['plugin-bundle', rec.manifest.id, tier.toLowerCase()],
            inputSchema: { type: 'object' },
            outputSchema: { type: 'object' },
            permissions,
            status: 'active',
            sourceCode,
            evidenceCount: 1,
            createdAt: now,
            updatedAt: now,
          };

          kernel.registerScopedCapability(scope, contract, async (args, ctx) => {
            if (tier === 'L3_RELEASE') {
              const res = await this.invokeRelease(rec, item, contract, ctx.workspaceDir, args);
              return { output: res.output, summary: `调用插件包工具 ${spec.name} (${res.durationMs}ms)` };
            }
            const res = await runPureFragment({
              sourceCode,
              input: args,
              timeoutMs: permissions.timeoutMs,
              maxMemoryMb: permissions.maxMemoryMb,
            });
            return { output: res.output, summary: `调用插件包工具 ${spec.name} (${res.durationMs}ms)` };
          });
        }
      },
    };
    await this.kernel.mountPlugin(plugin);
    const expected = suspended ? 'suspended' : 'mounted';
    const active = this.kernel.listActiveCapabilities();
    if (this.kernel.getPluginState(plugin.id) !== expected || (!suspended && rec.toolSources.some(item =>
        !active.some(c => c.id === `bundle.${plugin.id}.${item.spec.name}` && c.name === item.spec.name &&
          c.version === rec.manifest.version && c.status === 'active' && c.sourceCode === item.sourceCode)))) {
      await this.unmount(plugin.id);
      throw new Error('内核挂载状态校验失败');
    }
  }

  async importBundle(pkg: PortablePluginBundlePackage): Promise<LoadedPluginBundleView> {
    const result = await this.installVersion(pkg);
    if (result.status === 'active') return result.bundle;
    throw new Error(result.status === 'pending_approval' ? '升级待审批 pending_approval' : result.preview.incompatibleReason);
  }

  async loadDirectory(bundleDir: string): Promise<LoadedPluginBundleView> {
    const files = await snapshot(bundleDir);
    const { manifest } = prepare(files, bundleDir);
    if (path.resolve(bundleDir) === path.resolve(this.root(manifest.id)) && !this.dao.versions(manifest.id).length) {
      return this.exclusive(async () => {
        await this.migrate(bundleDir);
        const row = this.dao.version(manifest.id, manifest.version);
        const reason = this.incompatibility(manifest);
        if (reason) {
          this.dao.mark(manifest.id, manifest.version, 'incompatible', reason);
          throw new Error(reason);
        }
        try { return await this.switchTo(row); }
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
    const rec = this.requireBundle(id);
    const { files } = await this.checked(this.dao.version(id, rec.manifest.version));
    return { format: rec.manifest.apiVersion === 2 ? 'o-agent-plugin-bundle/v2' : 'o-agent-plugin-bundle/v1',
      exportedAt: new Date().toISOString(), manifest: structuredClone(rec.manifest), files: portableFiles(files) };
  }

  async toggleBundle(id: string, enabled: boolean): Promise<LoadedPluginBundleView> {
    return this.exclusive(async () => {
      const rec = this.requireBundle(id);
      const state = this.kernel.getPluginState(id);
      if (enabled) {
        const reason = this.incompatibility(rec.manifest);
        if (reason) throw new Error(reason);
        await this.checked(this.dao.version(id, rec.manifest.version));
      }
      try {
        if (!enabled) await this.unmount(id);
        else if (state !== 'mounted') await this.mountRecord(rec);
        this.dao.atomic(() => this.setEnabledOverride(id, enabled));
      } catch (err) {
        if (this.kernel.getPluginState(id) !== state) {
          await this.unmount(id);
          if (state !== 'unmounted') await this.mountRecord(rec, state === 'suspended');
        }
        throw err;
      }
      this.notifyChange({ kind: 'toggled', pluginId: id, version: rec.manifest.version });
      return this.toView(rec);
    });
  }

  async deleteBundle(id: string): Promise<void> {
    return this.exclusive(async () => {
      if (!this.dao.versions(id).length) return;
      const rec = this.bundles.get(id);
      const state = this.kernel.getPluginState(id);
      const dir = this.root(id);
      await directory(this.pluginsRootDir);
      await directory(dir);
      const tomb = await fs.mkdtemp(path.join(this.pluginsRootDir, '.delete-'));
      const moved = path.join(tomb, 'bundle');
      await fs.rename(dir, moved);
      try {
        if (rec) await this.unmount(id);
        this.dao.atomic(() => {
          const overrides = this.getEnabledOverrides();
          delete overrides[id];
          this.store.setSetting('plugin_bundle_overrides', overrides);
          this.dao.removeBundle(id);
        });
      } catch (err) {
        await fs.rename(moved, dir);
        if (rec && state !== 'unmounted' && this.kernel.getPluginState(id) === 'unmounted')
          await this.mountRecord(rec, state === 'suspended');
        throw err;
      }
      this.bundles.delete(id);
      await fs.rm(tomb, { recursive: true });
      this.notifyChange({ kind: 'deleted', pluginId: id });
    });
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
        out.push(...rec.presets);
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
      uiPanels: Array.isArray(rec.manifest.uiPanels) ? rec.manifest.uiPanels : [],
      settingsSchema: Array.isArray(rec.manifest.settingsSchema) ? rec.manifest.settingsSchema : [],
      error: rec.error,
    });
  }
}
