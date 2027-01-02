import { spawn } from 'node:child_process';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Microkernel } from '@harness/kernel';
import type { PluginVersionDeprecation, PluginVersionPruneOptions, PluginVersionRetentionUpdate } from '@harness/protocol';
import { HostResourceBroker, runBrokeredCapability, runPureFragment } from '@harness/sandbox';
import type { SecretVault } from '@harness/provider';
import type { HarnessStore, StoredCustomTool } from './store.js';
import { computeDigest } from '@harness/protocol';
import { effectivePermissions } from './plugins/extensions/track9-plugin-lifecycle.js';
import { legacyBundleKey, replaceLegacyTool } from './legacy-tool-import.js';
import { toolBundleId, validateToolName } from './tool-manager-definitions.js';
import { bundleLimit, checkPath, fileLimit, scanUi, validPanel } from './plugins/ui-plugin-files.js';
import type { WorkspacePresetScript } from './plugins/trace-crystallizer.js';
import type { BundleVersion } from './store-plugins.js';
import { digest, relativeFile, packageFiles, portableFiles, prepare, snapshot } from './plugin-bundle-archive.js';
import { validateManifest } from './plugins/extensions/track9-plugin-lifecycle.js';
import { BundleLifecycle } from './plugin-bundle-lifecycle.js';
import type {
  BundleDraft, InternalBundleRecord, LoadedPluginBundleView, PluginBundleChangeEvent, PortablePluginBundlePackage,
} from './plugin-bundle-types.js';

export type {
  BundleDraft, LoadedPluginBundleView, PluginBundleChangeEvent, PluginBundleManifest, PluginBundleToolSpec,
  PortablePluginBundlePackage,
} from './plugin-bundle-types.js';
export const BUNDLE_MANAGER_SERVICE = 'plugins.bundles';

export const slots = ['sidebar_nav', 'right_drawer_tab', 'settings_tab', 'message_card_renderer', 'topbar_widget'];
// Only mounted ExtensionOutlet regions can satisfy renderer maintenance evidence.
export const regions = ['background', 'overlay', 'sidebar-sessions', 'sidebar-footer',
  'topbar-left', 'topbar-actions', 'composer-toolbar'];

export function invalid(field: string, message: string, allowed?: string[]): never {
  throw Object.assign(new Error(field + ': ' + message + (allowed ? ' 可选值 / allowed: ' + allowed.join(', ') : '')),
    { field, allowed });
}

export function diagnostic(error: unknown) {
  const { field, allowed } = (error ?? {}) as { field?: string; allowed?: string[] };
  return { ok: false, valid: false, normalizedFiles: [], warnings: [],
    error: { field: field ?? 'plugin.json', message: String(error), allowed }, slots, regions };
}

export function validated(files: Record<string, unknown>, warnings: string[] = []) {
  return { ok: true, valid: true, normalizedFiles: Object.keys(files).sort(), warnings };
}

function authorPath(value: unknown, field: string) {
  if (typeof value !== 'string') invalid(field, 'Expected a relative path');
  try { return relativeFile(value.replaceAll('\\', '/').replace(/^(\.\/)+/, '')); }
  catch { return invalid(field, '非法路径 / use a relative path without drives or traversal: ' + JSON.stringify(value)); }
}

export function authorFiles(raw: unknown) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) invalid('files', 'Expected a UTF-8 file map');
  const files: Record<string, string> = Object.create(null);
  const names = new Set<string>();
  const folders = new Set<string>();
  for (const [key, value] of Object.entries(raw)) {
    const field = 'files[' + JSON.stringify(key) + ']';
    const name = authorPath(key, field);
    const lower = name.toLowerCase();
    if (typeof value !== 'string') invalid(field, 'Expected UTF-8 text');
    if (names.has(lower) || folders.has(lower)) invalid(field, '重复路径 / duplicate or conflicting path: ' + name);
    for (let i = lower.indexOf('/'); i !== -1; i = lower.indexOf('/', i + 1)) {
      const parent = lower.substring(0, i);
      if (names.has(parent) || parent === 'plugin.json') invalid(field, 'File conflicts with directory ' + parent);
      folders.add(parent);
    }
    names.add(lower);
    files[name] = value;
  }
  return files;
}

export function authorManifest(raw: unknown) {
  if (typeof raw === 'string') {
    try { raw = JSON.parse(raw.replace(/^\uFEFF/, '')); }
    catch (e) { invalid('plugin.json', 'Invalid manifest JSON: ' + String(e)); }
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) invalid('manifest', 'Expected a JSON object');
  const m = structuredClone(raw) as PortablePluginBundlePackage['manifest'];
  for (const key of ['id', 'name', 'version'] as const)
    if (typeof m[key] !== 'string' || !m[key].trim()) invalid('manifest.' + key, 'Required non-empty string');
  for (const key of ['tools', 'skills', 'uiPanels', 'requires', 'settingsSchema'] as const)
    if (m[key] !== undefined && !Array.isArray(m[key])) invalid('manifest.' + key, 'Expected an array');
  if (m.client !== undefined) {
    const c = m.client;
    if (c?.execution !== 'trusted-main') invalid('manifest.client.execution', 'Expected trusted-main');
    c.entry = authorPath(c.entry, 'manifest.client.entry');
    if (c.style !== undefined) c.style = authorPath(c.style, 'manifest.client.style');
    if (c.maintenance !== undefined) {
      const a = c.maintenance;
      if (!regions.includes(a?.region)) invalid('manifest.client.maintenance.region', 'Unknown region', regions);
      if (!['observe', 'visibility'].includes(a.repair))
        invalid('manifest.client.maintenance.repair', 'Unknown repair', ['observe', 'visibility']);
      if (typeof a.className !== 'string' || !/^[a-zA-Z_][\w-]*$/.test(a.className))
        invalid('manifest.client.maintenance.className', 'Expected a CSS class name without a dot');
    }
  }
  const ids = new Set<string>();
  const permissions = ['read_session_meta', 'invoke_own_tools', 'read_own_kv', 'write_own_kv',
    'notify_toast', 'open_workspace_file', 'request_chat_prompt'];
  for (const [i, p] of (m.uiPanels ?? []).entries()) {
    const field = 'manifest.uiPanels[' + i + ']';
    if (!slots.includes(p?.slot)) invalid(field + '.slot', 'Unknown slot', slots);
    if (!p.id || ids.has(p.id)) invalid(field + '.id', 'Expected a unique panel ID');
    ids.add(p.id);
    if (typeof p.title !== 'string' || !p.title.trim()) invalid(field + '.title', 'Required panel title');
    if (!Array.isArray(p.permissions) || p.permissions.some(value => !permissions.includes(value)))
      invalid(field + '.permissions', 'Expected an array of permissions', permissions);
    if (p.renderMode !== undefined && !['sandbox_html', 'declarative'].includes(p.renderMode))
      invalid(field + '.renderMode', 'Unknown render mode', ['sandbox_html', 'declarative']);
    if (p.renderMode === 'sandbox_html' && !p.entry) invalid(field + '.entry', 'Required ui/*.html path');
    if (p.entry !== undefined) p.entry = authorPath(p.entry, field + '.entry');
    if (!validPanel(p)) invalid(field, 'Check panel id and entry (sandbox_html needs ui/*.html, declarative uses declarativeSchema)');
  }
  for (const [i, tool] of (m.tools ?? []).entries()) {
    const field = 'manifest.tools[' + i + ']';
    if (!tool?.name) invalid(field + '.name', 'Required tool name');
    tool.entry = authorPath(tool.entry, field + '.entry');
  }
  if (m.skills) m.skills = m.skills.map((v, i) => authorPath(v, 'manifest.skills[' + i + ']'));
  if (m.presetsFile !== undefined) m.presetsFile = authorPath(m.presetsFile, 'manifest.presetsFile');
  // Use the lifecycle validator for ID and SemVer syntax, including prerelease identifiers.
  try { validateManifest({ id: m.id, name: m.name, version: m.version, description: m.description }); }
  catch (error) { invalid(String(error).includes('SemVer') ? 'manifest.version' : 'manifest.id', String(error)); }
  return m;
}

// Parse with the host V8 grammar without importing the module or resolving its dependencies.
export async function checkModule(name: string, source: string) {
  const child = spawn(process.execPath, ['--check', '--input-type=module'], {
    windowsHide: true, env: { ...process.env, NODE_OPTIONS: '', ELECTRON_RUN_AS_NODE: '1' },
  });
  const errors: Buffer[] = [];
  child.stderr.on('data', chunk => errors.push(chunk));
  child.stdout.resume();
  const code = await new Promise<number | null>((resolve, reject) => {
    child.once('error', reject);
    child.once('close', resolve);
    child.stdin.once('error', reject);
    child.stdin.end(source);
  });
  if (code !== 0) invalid(name, 'ESM syntax error: ' + Buffer.concat(errors).toString().trim());
}

// Preserve localPackage's symbol-keyed binary assets and the legacy import contract.
function normalizePackage(pkg: PortablePluginBundlePackage) {
  const manifest = structuredClone(pkg.manifest);
  if (manifest?.client) {
    manifest.client.entry = authorPath(manifest.client.entry, 'manifest.client.entry');
    if (manifest.client.style !== undefined)
      manifest.client.style = authorPath(manifest.client.style, 'manifest.client.style');
  }
  return { ...pkg, manifest, files: authorFiles(pkg.files ?? {}) };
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
      settingsSchema: prior?.settingsSchema ?? (input.permissions?.secretNames ?? []).map(key => ({ key, type: 'secret' as const, label: key })),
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
      { ...permissions, netHttpsHosts: [], secretNames: [] }, new Map(), undefined,
      permissions.hostBridges?.includes('web_fetch') ? {
        // Authoring probe is explicitly synthetic, with no live network or credentials.
        webFetch: async () => ({ output: { content: 'Sandbox probe fixture', provider: 'probe' }, summary: 'probe' }),
      } : undefined);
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
      // Failed legacy rows remain read-only and can be retried; never mount a second runtime.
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
        const importedId = store.getSetting(legacyBundleKey(tool.id), '');
        if (importedId || rows.some(r => r.status !== 'quarantined')) {
          try {
            if (importedId) this.versions.upgradeLegacyGrants(tool, importedId);
            skipped++;
          } catch (error) { failures.push(error); }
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
    return this.versions.previewUpgrade(normalizePackage(pkg));
  }

  lifecycle(id: string) {
    return this.versions.lifecycle(id);
  }

  listLifecycle() {
    return this.versions.listLifecycle();
  }

  getRetentionPolicy() { return this.versions.retention.get(); }
  effectiveRetentionRule(id: string) { return this.versions.retention.effective(id); }
  updateRetentionPolicy(patch: PluginVersionRetentionUpdate) {
    return this.exclusive(async () => this.versions.retention.update(patch));
  }
  dismissRetentionAlert(id: string, count?: number) {
    return this.exclusive(async () => {
      const actual = this.lifecycle(id).versions.filter(row => !row.isActive).length;
      if (count !== undefined && count !== actual) throw Error('Version count changed; refresh before dismissing');
      return this.versions.retention.dismiss(id, actual);
    });
  }
  deprecateVersion(id: string, version: string, options: PluginVersionDeprecation = {}) {
    return this.exclusive(async () => this.versions.deprecateVersion(id, version, options));
  }
  restoreVersion(id: string, version: string) {
    return this.exclusive(async () => this.versions.restoreVersion(id, version));
  }
  deleteVersion(id: string, version: string) {
    return this.exclusive(() => this.versions.deleteVersion(id, version));
  }
  pruneVersions(options: PluginVersionPruneOptions & { now?: Date; respectAutoPurge?: boolean } = {}) {
    return this.exclusive(() => this.versions.pruneVersions(options));
  }

  async installVersion(pkg: PortablePluginBundlePackage, approveEscalation = false) {
    const files = packageFiles(normalizePackage(pkg));
    const { manifest } = prepare(files, '');
    return this.exclusive(() => this.versions.installPrepared(files, manifest, approveEscalation));
  }

  /** Authoring path shared by manage_plugin and tools/create with asBundle. */
  async publishDraft(action: 'create' | 'update', input: BundleDraft, signal?: AbortSignal,
    fork?: { toolNames: readonly string[]; hostBridgeTools?: readonly string[] }) {
    return this.exclusive(async () => {
      signal?.throwIfAborted();
      const manifest = input.bundle?.manifest ?? input.manifest;
      const id = input.pluginId ?? input.id ?? manifest?.id ?? toolBundleId(input.name?.trim() ?? '');
      if (/^core:/i.test(id) || (manifest && manifest.id !== id)) throw new Error('保留或不匹配的插件 ID');
      const versions = this.dao.versions(id);
      if (action === 'create' && (versions.some(v => v.status !== 'quarantined' && !(v.status === 'pending_delete' && v.disposition === 'broken')) ||
          Object.hasOwn(this.versions.getEnabledOverrides(), id))) throw new Error('插件已存在，请使用 update');
      const previous = action === 'update' ? await this.exportBundle(id) : undefined;
      const version = input.version ?? manifest?.version ??
        (previous ? nextVersion(previous.manifest.version, versions) : '1.0.0');
      // After an interrupted first mount, the archive permits an exact byte-for-byte retry.
      if (previous && versions.some(v => v.version === version)) throw new Error('请使用新版本号');
      const rawPatch = input.bundle?.files ?? input.files;
      const patch = rawPatch === undefined ? undefined : authorFiles(rawPatch);
      if (input.sourceCode !== undefined && (manifest || patch)) throw new Error('单脚本和多文件不能混用');
      const pkg: PortablePluginBundlePackage = manifest || (previous && patch) ? {
        format: 'o-agent-plugin-bundle/v2', exportedAt: new Date().toISOString(),
        manifest: { ...(manifest ?? previous!.manifest), apiVersion: 2, version },
        files: manifest ? patch ?? {} : { ...previous!.files, ...patch },
      } : singleToolBundle({ ...input, id, version }, previous);
      pkg.manifest = authorManifest(pkg.manifest);
      const files = packageFiles(pkg);
      if (pkg.manifest.client) await checkModule(pkg.manifest.client.entry, String(files[pkg.manifest.client.entry] ?? ''));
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
      const enabled = this.versions.getEnabledOverrides()[id] ?? !fork;
      const bridgeTools = fork?.hostBridgeTools ?? this.store.getSetting<string[]>('plugin_host_bridge:' + id, []);
      for (const item of rec.toolSources) {
        if (item.permissions.hostBridges?.length && !bridgeTools.includes(item.spec.name))
          throw new Error('Host bridge permission denied: verified system fork required');
        // Only the trusted coordinator can introduce reserved portable names.
        // Later revisions may retain a name already present in the checked archive.
        if (!fork?.toolNames.includes(item.spec.name) && !previous?.manifest.tools?.some(t => t.name === item.spec.name))
          validateToolName(item.spec.name);
        if (enabled && active.some(c => c.name === item.spec.name && c.id !== `bundle.${id}.${item.spec.name}`))
          throw new Error('已挂载同名工具：' + item.spec.name);
        if (item.spec.tier === 'L2_CAPSULE') throw new Error('新脚本请使用 L1_FRAGMENT，L2 需要独立回放验证');
        signal?.throwIfAborted();
        await probeTool(item);
      }
      signal?.throwIfAborted();
      if (!fork?.hostBridgeTools?.length) return this.versions.installPrepared(files, rec.manifest, false, !fork);
      const key = 'plugin_host_bridge:' + id;
      this.store.setSetting(key, [...fork.hostBridgeTools]);
      try {
        if (JSON.stringify(this.store.getSetting(key, [])) !== JSON.stringify(fork.hostBridgeTools))
          throw new Error('Host bridge grant persistence failed');
        return await this.versions.installPrepared(files, rec.manifest, false, false);
      } catch (error) {
        this.store.setSetting(key, []);
        throw error;
      }
    });
  }

  commitStagedTools<T>(tools: BundleDraft[], commit: () => T): Promise<T> {
    return this.exclusive(() => {
      const packages = tools.map(tool => {
        validateToolName(tool.name ?? '');
        const pkg = singleToolBundle(tool);
        prepare(packageFiles(pkg), '');
        return pkg;
      });
      return this.versions.commitStaged(packages, commit);
    });
  }

  async approveUpgrade(id: string, version: string) {
    return this.exclusive(async () => {
      const row = this.dao.version(id, version);
      if (row.status !== 'pending_approval') throw new Error('版本未处于待审批状态');
      const bundle = await this.versions.switchTo(row);
      return { bundle, summary: this.lifecycle(id) };
    });
  }

  async rejectUpgrade(id: string, version: string) {
    return this.exclusive(async () => {
      if (this.dao.version(id, version).status !== 'pending_approval') throw new Error('版本未处于待审批状态');
      this.versions.markVersion(id, version, 'quarantined', '升级已拒绝', 'unsatisfactory');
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

  // HTTP workshop DTOs are projections of the selected canonical archive, never custom_tools rows.
  listToolRecords(): Array<{ bundleId: string; tool: StoredCustomTool }> {
    return this.listBundles().flatMap(bundle => {
      const rec = this.versions.runtime.requireBundle(bundle.id);
      return rec.toolSources.map(item => {
        const { spec, sourceCode, permissions } = item;
        const tier = spec.tier ?? 'L1_FRAGMENT';
        const row = this.dao.version(bundle.id, bundle.version);
        const id = `bundle.${bundle.id}.${spec.name}`;
        const toolDigest = computeDigest({ version: bundle.version, bundleId: bundle.id, name: spec.name, sourceCode, permissions });
        const versions = this.dao.versions(bundle.id).filter(v => v.status === 'archived').flatMap(v => {
          const previous = v.manifest.tools?.find(t => t.name === spec.name);
          if (!previous) return [];
          const code = this.versions.archive.checkedSync(v).toolSources.find(t => t.spec.name === spec.name)!.sourceCode;
          const perms = effectivePermissions(previous);
          return [{ version: v.version, tier: previous.tier ?? 'L1_FRAGMENT' as const,
            sourceCode: code, permissions: perms, sampleInput: previous.sampleInput ?? {},
            digest: computeDigest({ version: v.version, bundleId: bundle.id, name: spec.name, sourceCode: code, permissions: perms }),
            note: v.manifest.changelog ?? '', savedAt: v.installedAt }];
        });
        return { bundleId: bundle.id, tool: {
          id, name: spec.name, description: spec.description, version: bundle.version, tier,
          digest: toolDigest,
          sourceCode, permissions, inputSchema: spec.inputSchema ?? { type: 'object' }, outputSchema: { type: 'object' },
          sampleInput: spec.sampleInput ?? {}, enabled: bundle.enabled, evidenceCount: this.store.getSetting('toolEvidence:' + toolDigest, 1), versions,
          createdAt: row.installedAt, updatedAt: row.installedAt,
        } };
      });
    });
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
