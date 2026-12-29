import { promises as fs } from 'node:fs';
import path from 'node:path';
import {
  computeDigest,
  type CapabilityContract,
  type PermissionManifest,
  type PluginSettingFieldSchema,
  type PluginUiPanelSpec,
} from '@harness/protocol';
import {
  safeResolveReal,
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
import type { HarnessStore } from './store.js';
import type { WorkspacePresetScript } from './plugins/trace-crystallizer.js';
import { DEFAULT_L1_PERMS, DEFAULT_L3_PERMS } from './tool-manager.js';

export interface PluginBundleToolSpec {
  name: string;
  description: string;
  entry: string;
  tier?: 'L1_FRAGMENT' | 'L3_RELEASE';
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
  requires?: string[];
  tools?: PluginBundleToolSpec[];
  skills?: string[];
  presetsFile?: string;
  uiPanels?: PluginUiPanelSpec[];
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

function assertSafeRelPath(rel: string): string {
  const clean = rel.replaceAll('\\', '/').trim();
  if (!clean || clean.startsWith('/') || /^[A-Za-z]:/.test(clean) || clean.split('/').some((s) => s === '..' || s === '.')) {
    throw new Error(`非法的插件包相对路径：${rel}`);
  }
  return clean;
}

function sanitizeDirName(pluginId: string): string {
  return pluginId.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 64) || `bundle_${Date.now().toString(36)}`;
}

/**
 * Standard Copy-and-Paste Portable Plugin Bundle Loader.
 * Discovers self-contained directories containing `plugin.json` (+ sandboxed `tools/*.js`,
 * `skills/*.md`, `presets.json`), enforces static audit + sandbox isolation, mounts each bundle
 * as a real KernelPlugin with Scope/Disposer + `requires` cascade, and supports 1-click JSON export/import.
 */
export class PluginBundleManager {
  private readonly bundles = new Map<string, InternalBundleRecord>();
  private readonly listeners = new Set<(event: PluginBundleChangeEvent) => void>();

  constructor(
    private readonly kernel: Microkernel,
    private readonly store: HarnessStore,
    public readonly pluginsRootDir: string,
    public readonly vault?: SecretVault,
  ) {}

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
      } catch {
        // Isolate observer errors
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
  }

  async init(): Promise<void> {
    await fs.mkdir(this.pluginsRootDir, { recursive: true });
    const entries = await fs.readdir(this.pluginsRootDir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const dir = path.join(this.pluginsRootDir, entry.name);
      const manifestPath = path.join(dir, 'plugin.json');
      const exists = await fs
        .stat(manifestPath)
        .then((s) => s.isFile())
        .catch(() => false);
      if (!exists) continue;
      try {
        await this.loadDirectory(dir);
      } catch {
        // Non-fatal: individual malformed plugin never crashes host startup
      }
    }
  }

  async loadDirectory(bundleDir: string): Promise<LoadedPluginBundleView> {
    const manifestRaw = await fs.readFile(path.join(bundleDir, 'plugin.json'), 'utf8');
    const manifest = JSON.parse(manifestRaw) as PluginBundleManifest;
    if (!manifest.id?.trim() || !manifest.name?.trim() || !manifest.version?.trim()) {
      throw new Error('plugin.json 缺少必填字段（id / name / version）');
    }
    if (!/^[a-zA-Z0-9:._-]{2,64}$/.test(manifest.id)) {
      throw new Error(`非法插件 ID：${manifest.id}`);
    }

    const toolSources: InternalBundleRecord['toolSources'] = [];
    for (const spec of manifest.tools ?? []) {
      const safeRel = assertSafeRelPath(spec.entry);
      const abs = await safeResolveReal(bundleDir, safeRel);
      const sourceCode = await fs.readFile(abs, 'utf8');
      const tier: 'L1_FRAGMENT' | 'L3_RELEASE' = spec.tier === 'L3_RELEASE' ? 'L3_RELEASE' : 'L1_FRAGMENT';
      const audit = auditCapabilitySource(sourceCode, tier);
      if (!audit.passed) {
        throw new Error(`插件 ${manifest.id} 工具 ${spec.name} 安全审计未通过：${audit.issues.map((i) => i.message).join('；')}`);
      }
      const base = tier === 'L3_RELEASE' ? DEFAULT_L3_PERMS : DEFAULT_L1_PERMS;
      const permissions: PermissionManifest = {
        fsReadPaths: tier === 'L3_RELEASE' ? (spec.permissions?.fsReadPaths ?? base.fsReadPaths) : [],
        fsWritePaths: tier === 'L3_RELEASE' ? (spec.permissions?.fsWritePaths ?? base.fsWritePaths) : [],
        netHttpsHosts: tier === 'L3_RELEASE' ? (spec.permissions?.netHttpsHosts ?? base.netHttpsHosts) : [],
        secretNames: tier === 'L3_RELEASE' ? (spec.permissions?.secretNames ?? base.secretNames) : [],
        trustedCommands: [],
        maxMemoryMb: spec.permissions?.maxMemoryMb ?? base.maxMemoryMb,
        timeoutMs: spec.permissions?.timeoutMs ?? base.timeoutMs,
      };
      toolSources.push({ spec: { ...spec, tier }, sourceCode, permissions });
    }

    const skills: InternalBundleRecord['skills'] = [];
    for (const rel of manifest.skills ?? []) {
      const safeRel = assertSafeRelPath(rel);
      const abs = await safeResolveReal(bundleDir, safeRel);
      const content = await fs.readFile(abs, 'utf8');
      skills.push({
        name: path.basename(safeRel, path.extname(safeRel)),
        content,
        relPath: safeRel,
      });
    }

    let presets: WorkspacePresetScript[] = [];
    if (manifest.presetsFile) {
      const safeRel = assertSafeRelPath(manifest.presetsFile);
      const abs = await safeResolveReal(bundleDir, safeRel);
      const raw = JSON.parse(await fs.readFile(abs, 'utf8')) as { presets?: WorkspacePresetScript[] };
      if (Array.isArray(raw.presets)) {
        presets = raw.presets.filter((p) => p && typeof p.name === 'string' && typeof p.command === 'string');
      }
    }

    const rec: InternalBundleRecord = {
      manifest,
      sourceDir: bundleDir,
      toolSources,
      skills,
      presets,
    };

    // Unmount prior copy if reloading
    if (this.bundles.has(manifest.id)) {
      await this.kernel.unmountPlugin(manifest.id);
    }
    this.bundles.set(manifest.id, rec);

    const overrides = this.getEnabledOverrides();
    const shouldEnable = overrides[manifest.id] ?? true;
    if (shouldEnable) {
      await this.mountRecord(rec);
    }
    this.notifyChange({ kind: 'loaded', pluginId: manifest.id, version: manifest.version });
    return this.toView(rec);
  }

  private async mountRecord(rec: InternalBundleRecord): Promise<void> {
    const plugin: KernelPlugin = {
      id: rec.manifest.id,
      name: rec.manifest.name,
      requires: rec.manifest.requires,
      setup: (kernel, scope) => {
        for (const item of rec.toolSources) {
          const { spec, sourceCode, permissions } = item;
          const now = new Date().toISOString();
          const tier = spec.tier === 'L3_RELEASE' ? 'L3_RELEASE' : 'L1_FRAGMENT';
          const contract: CapabilityContract = {
            id: `bundle.${rec.manifest.id}.${spec.name}`,
            name: spec.name,
            version: rec.manifest.version,
            tier,
            digest: computeDigest({ bundleId: rec.manifest.id, name: spec.name, sourceCode, permissions }),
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
              const broker = new HostResourceBroker(contract.id, ctx.workspaceDir, permissions, new Map());
              const res = await runBrokeredCapability({
                sourceCode,
                input: args,
                broker,
                timeoutMs: permissions.timeoutMs,
              });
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
  }

  async toggleBundle(id: string, enabled: boolean): Promise<LoadedPluginBundleView> {
    const rec = this.bundles.get(id);
    if (!rec) throw new Error(`插件包 ${id} 不存在`);
    this.setEnabledOverride(id, enabled);
    if (enabled) {
      if (this.kernel.getPluginState(id) === 'unmounted') {
        await this.mountRecord(rec);
      }
    } else {
      await this.kernel.unmountPlugin(id);
    }
    this.notifyChange({ kind: 'toggled', pluginId: id, version: rec.manifest.version });
    return this.toView(rec);
  }

  async importBundle(pkg: PortablePluginBundlePackage): Promise<LoadedPluginBundleView> {
    if (
      !pkg ||
      (pkg.format !== 'o-agent-plugin-bundle/v1' && pkg.format !== 'o-agent-plugin-bundle/v2') ||
      !pkg.manifest?.id
    ) {
      throw new Error('无效的插件包格式（需要 format = o-agent-plugin-bundle/v1 或 v2）');
    }
    const targetDir = path.join(this.pluginsRootDir, sanitizeDirName(pkg.manifest.id));
    await fs.mkdir(targetDir, { recursive: true });
    await fs.writeFile(path.join(targetDir, 'plugin.json'), `${JSON.stringify(pkg.manifest, null, 2)}\n`, 'utf8');

    for (const [rel, content] of Object.entries(pkg.files ?? {})) {
      const safeRel = assertSafeRelPath(rel);
      const abs = await safeResolveReal(targetDir, safeRel);
      await fs.mkdir(path.dirname(abs), { recursive: true });
      await fs.writeFile(abs, String(content), 'utf8');
    }

    try {
      this.setEnabledOverride(pkg.manifest.id, true);
      return await this.loadDirectory(targetDir);
    } catch (err) {
      await fs.rm(targetDir, { recursive: true, force: true }).catch(() => {});
      throw err;
    }
  }

  async exportBundle(id: string): Promise<PortablePluginBundlePackage> {
    const rec = this.bundles.get(id);
    if (!rec) throw new Error(`插件包 ${id} 不存在`);
    const files: Record<string, string> = {};
    for (const item of rec.toolSources) {
      files[assertSafeRelPath(item.spec.entry)] = item.sourceCode;
    }
    for (const sk of rec.skills) {
      files[sk.relPath] = sk.content;
    }
    if (rec.manifest.presetsFile) {
      const safeRel = assertSafeRelPath(rec.manifest.presetsFile);
      const abs = await safeResolveReal(rec.sourceDir, safeRel);
      files[safeRel] = await fs.readFile(abs, 'utf8');
    }
    return {
      format: 'o-agent-plugin-bundle/v1',
      exportedAt: new Date().toISOString(),
      manifest: rec.manifest,
      files,
    };
  }

  async deleteBundle(id: string): Promise<void> {
    const rec = this.bundles.get(id);
    if (!rec) return;
    await this.kernel.unmountPlugin(id);
    this.bundles.delete(id);
    await fs.rm(rec.sourceDir, { recursive: true, force: true }).catch(() => {});
    this.notifyChange({ kind: 'deleted', pluginId: id });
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
    return {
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
    };
  }
}
