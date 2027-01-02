import { computeDigest, type PermissionManifest } from '@harness/protocol';
import type { Microkernel } from '@harness/kernel';
import type { SecretVault } from '@harness/provider';
import { auditCapabilitySource, HostResourceBroker, runBrokeredCapability, runPureFragment } from '@harness/sandbox';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { HarnessStore, StoredCustomTool } from './store.js';
import { BUNDLE_MANAGER_SERVICE, type PluginBundleManager } from './plugin-bundle.js';
import { bumpPatchVersion, toolBundleId, toolEffectClass, type WorkshopToolView } from './tool-manager-definitions.js';

// Authoring validation and HTTP DTO adaptation only. The bundle manager owns every publication.
export class CanonicalToolAuthoring {
  constructor(private readonly kernel: Microkernel, private readonly store: HarnessStore,
    private readonly workspaceDir: string, _vault?: SecretVault) {}

  private get bundles() { return this.kernel.services.require<PluginBundleManager>(BUNDLE_MANAGER_SERVICE); }

  private record(id: string) {
    const row = this.bundles.listToolRecords().find(r => r.tool.id === id || r.tool.name === id);
    if (!row) throw Error('工具不存在');
    return row;
  }

  listPublishedTools() { return this.bundles.listToolRecords().map(r => r.tool); }

  getTool(id: string) {
    return this.bundles.listToolRecords().find(r => r.tool.id === id || r.tool.name === id)?.tool;
  }

  assertNewName(name: string) {
    if (this.bundles.listToolRecords().some(r => r.tool.name === name) ||
        this.kernel.listActiveCapabilities().some(c => c.name === name)) throw Error('已存在同名工具：' + name);
  }

  assertWritable(id: string) { this.record(id); }

  availableVersion(id: string, candidate: string, tier: StoredCustomTool['tier']) {
    const versions = this.bundles.lifecycle(this.record(id).bundleId).versions;
    while (versions.some(v => v.version === candidate)) candidate = bumpPatchVersion(candidate, tier);
    return candidate;
  }

  async setSecret(id: string, name: string, value: string) {
    const { bundleId, tool } = this.record(id);
    if (tool.tier !== 'L3_RELEASE' || !tool.permissions.secretNames.includes(name)) throw Error('Missing secret grant');
    return this.bundles.putSettings(bundleId, this.bundles.getSettings(bundleId).values, { [name]: value });
  }

  listAllTools(): WorkshopToolView[] {
    return [...this.bundles.listToolRecords().map(({ tool }) => ({ ...tool,
      runtimeScope: 'portable', effectClass: toolEffectClass(tool.tier, tool.permissions),
      form: tool.tier === 'L1_FRAGMENT' ? 'Fragment' as const : tool.tier === 'L2_CAPSULE' ? 'Capsule' as const : 'Plugin' as const,
    })), ...this.kernel.listActiveCapabilities().filter(c => c.tier === 'BUILTIN' && c.name !== 'fs_write')
      .map(c => ({ ...c, enabled: true }))];
  }

  async publishRevision(next: StoredCustomTool, previous?: StoredCustomTool) {
    const bundleId = previous ? this.record(previous.id).bundleId : toolBundleId(next.name);
    if (previous && this.record(previous.id).tool.digest !== previous.digest) throw Error('Concurrent tool change');
    const pkg = previous ? await this.bundles.exportBundle(bundleId) : {
      format: 'o-agent-plugin-bundle/v2' as const, exportedAt: new Date().toISOString(),
      manifest: { id: bundleId, name: next.name, version: next.version, description: next.description,
        apiVersion: 2 as const, tools: [], settingsSchema: [] }, files: {},
    };
    const entry = pkg.manifest.tools?.find(t => t.name === next.name)?.entry ?? 'tools/main.js';
    const spec = { name: next.name, description: next.description, entry, tier: next.tier,
      permissions: next.permissions, sampleInput: next.sampleInput, inputSchema: next.inputSchema };
    if (pkg.manifest.tools?.some(t => t.name !== next.name && t.entry === entry))
      throw Error('Shared tool entry must be edited through the bundle API');
    pkg.manifest.version = next.version;
    pkg.manifest.changelog = next.versions[0]?.note;
    pkg.manifest.tools = [...(pkg.manifest.tools ?? []).filter(t => t.name !== next.name), spec];
    pkg.manifest.settingsSchema ??= [];
    for (const key of next.permissions.secretNames) if (!pkg.manifest.settingsSchema.some(f => f.key === key))
      pkg.manifest.settingsSchema.push({ key, type: 'secret', label: key });
    pkg.files[entry] = next.sourceCode;
    const result = await this.bundles.installVersion(pkg);
    if (result.status !== 'active') throw Object.assign(Error('工具版本未激活：' + result.status), { result });
    const published = this.record(next.id).tool;
    if (published.version !== next.version || published.sourceCode !== next.sourceCode) throw Error('Tool publication readback failed');
    return published;
  }

  async setEnabled(id: string, enabled: boolean) {
    const { bundleId } = this.record(id);
    if (this.bundles.getBundle(bundleId)?.tools.length !== 1) throw Error('Use bundle management for multi-tool enablement');
    await this.bundles.toggleBundle(bundleId, enabled);
    return this.record(id).tool;
  }

  async rollback(id: string, version: string) {
    await this.bundles.rollback(this.record(id).bundleId, version);
    return this.record(id).tool;
  }

  async deleteTool(id: string) {
    const { bundleId } = this.record(id);
    if (this.bundles.getBundle(bundleId)?.tools.length !== 1) throw Error('Use bundle management for multi-tool deletion');
    await this.bundles.deleteBundle(bundleId);
  }

  async executeInSandbox(params: { capabilityId: string; tier: StoredCustomTool['tier']; sourceCode: string;
    input: Record<string, unknown>; permissions: PermissionManifest; workspaceDir: string }) {
    const audit = auditCapabilitySource(params.sourceCode, params.tier === 'L3_RELEASE' ? 'L3_RELEASE' : 'L1_FRAGMENT');
    if (!audit.passed) throw Error('安全审计未通过：' + audit.issues.map(i => i.message).join(', '));
    const { sourceCode, input, permissions: { timeoutMs, maxMemoryMb } } = params;
    if (params.tier !== 'L3_RELEASE') return runPureFragment({ sourceCode, input, timeoutMs, maxMemoryMb });
    const workspace = params.workspaceDir || this.workspaceDir;
    await fs.mkdir(workspace, { recursive: true });
    const scratch = await fs.mkdtemp(path.join(os.tmpdir(), 'tool-authoring-'));
    try {
      await fs.cp(workspace, scratch, { recursive: true });
      // Samples and negative checks cannot repeat writes, network calls or secret usage on live resources.
      const broker = new HostResourceBroker(params.capabilityId, scratch,
        { ...params.permissions, netHttpsHosts: [], secretNames: [] }, new Map());
      return await runBrokeredCapability({ sourceCode, input, timeoutMs, maxMemoryMb, broker });
    } finally { await fs.rm(scratch, { recursive: true, force: true }); }
  }
}
