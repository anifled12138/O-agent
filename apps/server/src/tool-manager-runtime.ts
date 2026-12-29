import { promises as fs } from 'node:fs';
import { computeDigest, type PermissionManifest } from '@harness/protocol';
import type { CapabilityHandler, Microkernel } from '@harness/kernel';
import {
  auditCapabilitySource,
  HostResourceBroker,
  runBrokeredCapability,
  runPureFragment,
} from '@harness/sandbox';
import type { HarnessStore, StoredCustomTool } from './store.js';
import type { SecretVault } from '@harness/provider';
import { makeContract, toolBundleId, toolEffectClass, type WorkshopToolView } from './tool-manager-definitions.js';

export const legacyBundleKey = (id: string) => 'legacy_tool_bundle:' + id;
export function toolSecretKey(id: string, code: string, permissions: PermissionManifest, name: string) {
  return 'toolSecret:' + computeDigest({ id, code, permissions, name });
}

export function readToolSecrets(
  store: HarnessStore, vault: SecretVault | undefined, id: string, code: string, permissions: PermissionManifest,
) {
  const secrets = new Map<string, string>();
  if (!vault) return secrets;
  for (const name of permissions.secretNames) {
    const encrypted = store.getSetting<string>(toolSecretKey(id, code, permissions, name), '');
    if (encrypted) secrets.set(name, vault.decrypt(encrypted));
  }
  return secrets;
}

// Boot migration precedes hydration. A live migration must also replace the
// current hot-swap handler and retain it until the bundle selection commits.
export async function replaceLegacyTool(kernel: Microkernel, tool: StoredCustomTool, select: () => Promise<void>) {
  const lease = kernel.acquireLease();
  try {
    const old = lease.getCapability(tool.id);
    if (!old) return await select();
    if (old.contract.id !== tool.id || old.contract.digest !== tool.digest || old.contract.name !== tool.name)
      throw new Error('旧工具已发生变化，无法迁移');
    if (!await kernel.unregisterCapability(tool.id)) throw new Error('旧工具卸载失败');
    try {
      await select();
    } catch (error) {
      try {
        await kernel.hotSwapCapability({ contract: old.contract, prepare: async () => ({ handler: old.handler }) });
        if (!kernel.listActiveCapabilities().some(c => c.id === tool.id && c.digest === tool.digest))
          throw new Error('旧工具恢复校验失败');
      } catch (restore) {
        throw new AggregateError([error, restore], '迁移失败且无法恢复旧工具 ' + tool.name);
      }
      throw error;
    }
  } finally { await lease.release(); }
}

export class WorkshopRuntime {
  constructor(
    private readonly kernel: Microkernel,
    private readonly store: HarnessStore,
    private readonly defaultTestWorkspaceDir: string,
    private readonly vault?: SecretVault,
  ) {}

  // Bind grants to the exact code and authority, never to a provider key or a display name.
  setSecret(id: string, name: string, value: string) {
    const tool = this.store.getCustomTool(id);
    if (!tool || !this.vault || tool.tier !== 'L3_RELEASE' || !tool.permissions.secretNames.includes(name))
      throw new Error('Missing vault or secret grant');
    const key = toolSecretKey(tool.id, tool.sourceCode, tool.permissions, name);
    this.store.setSetting(key, this.vault.encrypt(value));
    if (this.vault.decrypt(this.store.getSetting(key, '')) !== value)
      throw new Error('Secret verification failed');
  }

  private noteResult(tool: StoredCustomTool, success: boolean) {
    const key = 'toolStats:' + tool.digest;
    const stats = this.store.getSetting(key, { successes: 0, failures: 0 });
    stats[success ? 'successes' : 'failures']++;
    this.store.setSetting(key, stats);
  }

  private trustView(t: StoredCustomTool): Pick<WorkshopToolView, 'form' | 'trust' | 'stats'> {
    const stats = this.store.getSetting('toolStats:' + t.digest, { successes: 0, failures: 0 });
    const verified = this.store.getSetting('verified:' + t.digest, false);
    return {
      stats,
      form: t.tier === 'L1_FRAGMENT' ? 'Fragment' : t.tier === 'L2_CAPSULE' ? 'Capsule' : 'Plugin',
      trust: stats.failures
        ? 'Experimental'
        : verified
          ? stats.successes >= 10
            ? 'Stable'
            : 'Verified'
          : stats.successes
            ? 'Tested'
            : 'Experimental',
    };
  }

  assertWritable(id: string) {
    const migrated = this.store.getSetting(legacyBundleKey(id), '');
    if (migrated) throw new Error('工具已迁移，请通过插件包管理：' + migrated);
  }

  async persist(next: StoredCustomTool, prev?: StoredCustomTool | null, taskId?: string) {
    this.assertWritable(next.id);
    const active = () => this.kernel.listActiveCapabilities().find((c) => c.id === next.id);
    if (this.store.getCustomTool(next.id)?.digest !== prev?.digest) throw new Error('Concurrent tool change');
    try {
      if (next.enabled) await this.mountToolIntoKernel(next, taskId);
      else if (active()) await this.kernel.unregisterCapability(next.id);
      this.store.saveCustomTool(next);
      const saved = this.store.getCustomTool(next.id);
      if (
        saved?.digest !== next.digest ||
        saved.enabled !== next.enabled ||
        (next.enabled ? active()?.digest !== next.digest : !!active())
      )
        throw new Error('Tool state mismatch');
    } catch (e) {
      if (prev?.enabled) await this.mountToolIntoKernel(prev);
      else if (active()) await this.kernel.unregisterCapability(next.id);
      if (prev) this.store.saveCustomTool(prev);
      else this.store.deleteCustomTool(next.id);
      throw e;
    }
  }

  async hydrateFromStore(): Promise<void> {
    await fs.mkdir(this.defaultTestWorkspaceDir, { recursive: true });
    const saved = this.store.listCustomTools();
    for (const tool of saved) {
      if (!tool.enabled) continue;
      // An independently imported bundle can predate the migration marker.
      // Never replace its mounted handler with an older same-name SQLite row.
      const owner = 'bundle.' + toolBundleId(tool.name) + '.' + tool.name;
      if (this.kernel.listActiveCapabilities().some(c => c.id === owner && c.name === tool.name)) {
        this.store.saveCustomTool({ ...tool, enabled: false });
        if (this.store.getCustomTool(tool.id)?.enabled !== false) throw new Error('旧工具停用失败：' + tool.name);
        continue;
      }
      try {
        await this.mountToolIntoKernel(tool);
      } catch (error) {
        throw new Error('Failed to restore tool ' + tool.name, { cause: error });
      }
    }
  }

  listAllTools(): WorkshopToolView[] {
    const builtIns: WorkshopToolView[] = this.kernel
      .listActiveCapabilities()
      .filter((c) => c.tier === 'BUILTIN' && c.name !== 'fs_write')
      .map((c) => ({
        id: c.id,
        name: c.name,
        version: c.version,
        tier: 'BUILTIN',
        description: c.description,
        runtimeScope: c.runtimeScope,
        effectClass: c.effectClass,
        evidenceCount: c.evidenceCount,
        enabled: true,
        updatedAt: c.updatedAt,
      }));

    const customs: WorkshopToolView[] = this.store.listCustomTools().map((t) => ({
      ...this.trustView(t),
      suspendedForFailures: !t.enabled && this.store.getSetting('failureRuns:' + t.digest, [] as string[]).length >= 3,
      id: t.id,
      name: t.name,
      version: t.version,
      tier: t.tier,
      description: t.description,
      runtimeScope: 'portable',
      effectClass: toolEffectClass(t.tier, t.permissions),
      evidenceCount: t.evidenceCount,
      enabled: t.enabled,
      sourceCode: t.sourceCode,
      sampleInput: t.sampleInput,
      permissions: t.permissions,
      versions: t.versions,
      updatedAt: t.updatedAt,
    }));

    return [...customs, ...builtIns];
  }

  async executeInSandbox(params: {
    capabilityId: string;
    tier: StoredCustomTool['tier'];
    sourceCode: string;
    input: Record<string, unknown>;
    permissions: PermissionManifest;
    workspaceDir: string;
  }): Promise<{ output: Record<string, unknown>; durationMs: number }> {
    const auditTier = params.tier === 'L3_RELEASE' ? 'L3_RELEASE' : 'L1_FRAGMENT';
    const audit = auditCapabilitySource(params.sourceCode, auditTier);
    if (!audit.passed) {
      throw new Error(`安全审计未通过：${audit.issues.map((i) => `[${i.rule}] ${i.message}`).join('；')}`);
    }

    if (params.tier === 'L3_RELEASE') {
      await fs.mkdir(params.workspaceDir, { recursive: true });
      const broker = new HostResourceBroker(
        params.capabilityId,
        params.workspaceDir,
        params.permissions,
        readToolSecrets(this.store, this.vault, params.capabilityId, params.sourceCode, params.permissions),
      );
      return runBrokeredCapability({
        sourceCode: params.sourceCode,
        input: params.input,
        broker,
        maxMemoryMb: params.permissions.maxMemoryMb,
        timeoutMs: params.permissions.timeoutMs,
      });
    }

    return runPureFragment({
      sourceCode: params.sourceCode,
      input: params.input,
      timeoutMs: params.permissions.timeoutMs,
      maxMemoryMb: params.permissions.maxMemoryMb,
    });
  }

  toolHandler(tool: StoredCustomTool): CapabilityHandler {
    return async (args, ctx) => {
      let res;
      try {
        res = await this.executeInSandbox({
          capabilityId: tool.id,
          tier: tool.tier,
          sourceCode: tool.sourceCode,
          input: args,
          permissions: tool.permissions,
          workspaceDir: ctx.workspaceDir || this.defaultTestWorkspaceDir,
        });
      } catch (e) {
        this.noteResult(tool, false);
        throw e;
      }
      this.noteResult(tool, true);
      const latest = this.store.getCustomTool(tool.id);
      if (latest?.digest === tool.digest) {
        latest.evidenceCount++;
        this.store.saveCustomTool(latest);
      }
      return {
        output: res.output,
        summary: `调用工具 ${tool.name}@${tool.version} (${res.durationMs}ms)`,
      };
    };
  }

  private async mountToolIntoKernel(tool: StoredCustomTool, taskId?: string): Promise<void> {
    const contract = makeContract(tool);
    await this.kernel.hotSwapCapability({
      taskId,
      contract,
      prepare: async () => ({
        handler: this.toolHandler(tool),
        healthCheck: async () => true,
      }),
    });
  }
}
