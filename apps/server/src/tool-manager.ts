import { promises as fs } from 'node:fs';
import {
  computeDigest,
  newId,
  type CapabilityContract,
  type JsonSchema,
  type PermissionManifest,
} from '@harness/protocol';
import type { CapabilityHandler, Microkernel, Scope } from '@harness/kernel';
import type { BootstrapEngine } from '@harness/bootstrap';
import {
  auditCapabilitySource,
  HostResourceBroker,
  runBrokeredCapability,
  runPureFragment,
} from '@harness/sandbox';
import type { HarnessStore, StoredCustomTool, ToolVersionSnapshot } from './store.js';

interface NewToolInput {
  name: string;
  description: string;
  sourceCode: string;
  sampleInput?: Record<string, unknown>;
  tier?: StoredCustomTool['tier'];
  permissions?: Partial<PermissionManifest>;
  workspaceDir?: string;
  taskId?: string;
}

import type { SecretVault } from '@harness/provider';
export interface ToolAssertion {
  input: Record<string, unknown>;
  expected: Record<string, unknown>;
}
const CORE_META_NAMES = new Set(
  'list_files read_file write_file edit_file grep_search glob_files run_command start_background_command read_background_output stop_background_command update_plan ask_user spawn_subagent inspect_tool render_ui create_tool update_tool promote_tool save_skill register_automation manage_plugin cap_search cap_forge_l1 fs_write'.split(
    ' ',
  ),
);

export function validateToolName(name: string) {
  if (!/^[a-zA-Z_][a-zA-Z0-9_-]{1,48}$/.test(name))
    throw new Error('工具名仅支持字母、数字、下划线或连字符，且以字母或下划线开头（2~49字符）');
  if (CORE_META_NAMES.has(name)) throw new Error(`工具名 "${name}" 为系统核心元工具保留名称，请换一个名称`);
}

export const legacyBundleKey = (id: string) => 'legacy_tool_bundle:' + id;
export const toolBundleId = (name: string) => 'ext.tool.' + name.replace(/[^a-zA-Z0-9_-]/g, '_');

export function toolSecretKey(id: string, code: string, permissions: PermissionManifest, name: string) {
  return 'toolSecret:' + computeDigest({ id, code, permissions, name });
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

export const DEFAULT_L1_PERMS: PermissionManifest = {
  fsReadPaths: [],
  fsWritePaths: [],
  netHttpsHosts: [],
  secretNames: [],
  trustedCommands: [],
  maxMemoryMb: 64,
  timeoutMs: 3000,
};

export const DEFAULT_L3_PERMS: PermissionManifest = {
  fsReadPaths: ['.'],
  fsWritePaths: [],
  netHttpsHosts: [],
  secretNames: [],
  trustedCommands: [],
  maxMemoryMb: 128,
  timeoutMs: 5000,
};

export interface WorkshopToolView {
  form?: 'Fragment' | 'Capsule' | 'Plugin';
  trust?: 'Experimental' | 'Tested' | 'Verified' | 'Stable';
  stats?: { successes: number; failures: number };
  suspendedForFailures?: boolean;
  id: string;
  name: string;
  version: string;
  tier: CapabilityContract['tier'];
  description: string;
  runtimeScope: string;
  effectClass: string;
  evidenceCount: number;
  enabled: boolean;
  sourceCode?: string;
  sampleInput?: Record<string, unknown>;
  permissions?: PermissionManifest;
  versions?: ToolVersionSnapshot[];
  updatedAt?: string;
}

function normalizePermissions(
  tier: StoredCustomTool['tier'],
  raw?: Partial<PermissionManifest>,
): PermissionManifest {
  const base = tier === 'L3_RELEASE' ? DEFAULT_L3_PERMS : DEFAULT_L1_PERMS;
  const cleanArr = (arr: unknown, fallback: string[]) =>
    Array.isArray(arr) ? arr.map((s) => String(s).trim()).filter(Boolean) : [...fallback];
  return {
    fsReadPaths: tier === 'L3_RELEASE' ? cleanArr(raw?.fsReadPaths, base.fsReadPaths) : [],
    fsWritePaths: tier === 'L3_RELEASE' ? cleanArr(raw?.fsWritePaths, base.fsWritePaths) : [],
    netHttpsHosts: tier === 'L3_RELEASE' ? cleanArr(raw?.netHttpsHosts, base.netHttpsHosts) : [],
    secretNames: tier === 'L3_RELEASE' ? cleanArr(raw?.secretNames, base.secretNames) : [],
    trustedCommands: [],
    maxMemoryMb: Math.min(Math.max(Number(raw?.maxMemoryMb) || base.maxMemoryMb, 32), 256),
    timeoutMs: Math.min(Math.max(Number(raw?.timeoutMs) || base.timeoutMs, 500), 30000),
  };
}

function bumpPatchVersion(version: string, tier: StoredCustomTool['tier']): string {
  const m = version.match(/^(\d+)\.(\d+)\.(\d+)/);
  const suffix = tier === 'L1_FRAGMENT' ? '-l1' : tier === 'L2_CAPSULE' ? '-l2' : '';
  if (!m) {
    return tier === 'L1_FRAGMENT' ? '0.1.1-l1' : tier === 'L2_CAPSULE' ? '1.0.1-l2' : '2.0.1';
  }
  return `${m[1]}.${m[2]}.${Number(m[3]) + 1}${suffix}`;
}

function makeContract(tool: StoredCustomTool): CapabilityContract {
  const hasWrite = tool.tier === 'L3_RELEASE' && tool.permissions.fsWritePaths.length > 0;
  const hasNet = tool.tier === 'L3_RELEASE' && tool.permissions.netHttpsHosts.length > 0;
  return {
    id: tool.id,
    name: tool.name,
    version: tool.version,
    tier: tool.tier,
    digest: tool.digest,
    runtimeScope: 'portable',
    effectClass: hasNet ? 'irreversible' : hasWrite ? 'compensatable' : 'read_only',
    description: tool.description,
    tags: ['bootstrapped', tool.tier.toLowerCase()],
    inputSchema: tool.inputSchema,
    outputSchema: tool.outputSchema,
    permissions: tool.permissions,
    status: tool.enabled ? 'active' : 'revoked',
    sourceCode: tool.sourceCode,
    evidenceCount: tool.evidenceCount,
    createdAt: tool.createdAt,
    updatedAt: tool.updatedAt,
  };
}

/**
 * Practical Self-Bootstrapping Tool Workshop Manager (Module 4).
 * Bridges Microkernel 2PC hot-swaps, BootstrapEngine verification, Sandbox execution,
 * and SQLite persistence across app restarts.
 */
export class ToolWorkshopManager {
  constructor(
    private readonly kernel: Microkernel,
    private readonly bootstrap: BootstrapEngine,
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

  private secretsFor(id: string, code: string, permissions: PermissionManifest) {
    const secrets = new Map<string, string>();
    for (const name of permissions.secretNames) {
      const encrypted = this.store.getSetting<string>(toolSecretKey(id, code, permissions, name), '');
      if (encrypted && this.vault) secrets.set(name, this.vault.decrypt(encrypted));
    }
    return secrets;
  }

  setAssertions(id: string, cases: ToolAssertion[]) {
    const tool = this.store.getCustomTool(id);
    if (!tool) throw new Error('Missing tool');
    this.store.setSetting('assertions:' + tool.digest, cases);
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

  private assertLegacyWritable(id: string) {
    const migrated = this.store.getSetting(legacyBundleKey(id), '');
    if (migrated) throw new Error('工具已迁移，请通过插件包管理：' + migrated);
  }

  private async persist(next: StoredCustomTool, prev?: StoredCustomTool | null, taskId?: string) {
    this.assertLegacyWritable(next.id);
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
      effectClass:
        t.tier === 'L3_RELEASE' && t.permissions.netHttpsHosts.length > 0
          ? 'irreversible'
          : t.tier === 'L3_RELEASE' && t.permissions.fsWritePaths.length > 0
            ? 'compensatable'
            : 'read_only',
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

  private prepareNewTool(params: NewToolInput): StoredCustomTool {
    const name = params.name.trim();
    validateToolName(name);
    const activeBuiltIn = this.kernel
      .listActiveCapabilities()
      .find((c) => c.tier === 'BUILTIN' && c.name === name);
    if (activeBuiltIn) {
      throw new Error(`基座插件已启用同名工具 "${name}"；如需替换，请先在「基座插件」中停用原插件`);
    }
    if (this.store.getCustomTool(name)) {
      throw new Error(`已存在同名工具 "${name}"，请直接编辑原工具或更换名称`);
    }

    const tier: StoredCustomTool['tier'] = params.tier === 'L3_RELEASE' ? 'L3_RELEASE' : 'L1_FRAGMENT';
    const permissions = normalizePermissions(tier, params.permissions);
    const sampleInput =
      params.sampleInput && typeof params.sampleInput === 'object' ? params.sampleInput : {};
    const description = params.description.trim() || name;
    const inputSchema: JsonSchema = { type: 'object' };
    const outputSchema: JsonSchema = { type: 'object' };

    const now = new Date().toISOString();
    const id = newId('cap');
    const version = tier === 'L3_RELEASE' ? '2.0.0' : '0.1.0-l1';
    const digest = computeDigest({
      tier,
      name,
      version,
      sourceCode: params.sourceCode,
      permissions,
    });

    const stored: StoredCustomTool = {
      id,
      name,
      description,
      tier,
      version,
      digest,
      sourceCode: params.sourceCode,
      inputSchema,
      outputSchema,
      sampleInput,
      permissions,
      enabled: true,
      evidenceCount: 1,
      versions: [],
      createdAt: now,
      updatedAt: now,
    };

    return stored;
  }

  // Branch staging already ran the sample. Publishing must never repeat its side effects.
  publishStagedTool(params: NewToolInput, scope: Scope): void {
    const stored = this.prepareNewTool(params);
    this.store.saveCustomTool(stored);
    this.kernel.registerScopedCapability(scope, makeContract(stored), this.toolHandler(stored));
  }

  async createTool(params: NewToolInput) {
    const stored = this.prepareNewTool(params);
    const testRes = await this.executeInSandbox({
      capabilityId: `probe_${stored.name}`,
      tier: stored.tier,
      sourceCode: stored.sourceCode,
      input: stored.sampleInput,
      permissions: stored.permissions,
      workspaceDir: params.workspaceDir ?? this.defaultTestWorkspaceDir,
    });
    await this.persist(stored, undefined, params.taskId);

    return {
      tool: stored,
      contract: makeContract(stored),
      sampleOutput: testRes.output,
      durationMs: testRes.durationMs,
    };
  }

  async updateTool(
    id: string,
    patch: {
      description?: string;
      sourceCode?: string;
      sampleInput?: Record<string, unknown>;
      permissions?: Partial<PermissionManifest>;
      note?: string;
      workspaceDir?: string;
    },
  ): Promise<{ tool: StoredCustomTool; sampleOutput: Record<string, unknown>; durationMs: number }> {
    const existing = this.store.getCustomTool(id);
    if (!existing) throw new Error('工具不存在');
    this.assertLegacyWritable(existing.id);

    const nextSource = patch.sourceCode !== undefined ? patch.sourceCode : existing.sourceCode;
    const nextSample =
      patch.sampleInput && typeof patch.sampleInput === 'object' ? patch.sampleInput : existing.sampleInput;
    const nextPerms =
      patch.permissions !== undefined
        ? normalizePermissions(existing.tier, { ...existing.permissions, ...patch.permissions })
        : existing.permissions;
    const nextDesc =
      patch.description !== undefined ? patch.description.trim() || existing.name : existing.description;

    // Always verify in real sandbox before committing or hot-swapping
    const testRes = await this.executeInSandbox({
      capabilityId: existing.id,
      tier: existing.tier,
      sourceCode: nextSource,
      input: nextSample,
      permissions: nextPerms,
      workspaceDir: patch.workspaceDir ?? this.defaultTestWorkspaceDir,
    });

    if (existing.tier === 'L2_CAPSULE' && nextSource !== existing.sourceCode) {
      const expected = new Map<string, { input: Record<string, unknown>; digest: string }>();
      for (const row of this.store.runtime.verifiedToolInputs(existing.digest)) {
        if (!row.evidence?.outputDigest || row.argsJson.length >= 4000) continue;
        const input = JSON.parse(row.argsJson);
        if (computeDigest(input) === row.argsDigest) expected.set(row.argsDigest, { input, digest: row.evidence.outputDigest });
      }
      const assertions = this.store.getSetting<ToolAssertion[]>('replay:' + existing.digest, []);
      for (const a of assertions) expected.set(computeDigest(a.input), { input: a.input, digest: computeDigest(a.expected) });
      if (expected.size < 2) throw new Error('缺少独立回放样本，请保留当前版本并新建候选工具');
      for (const sample of expected.values()) {
        const candidate = await this.executeInSandbox({ capabilityId: existing.id, tier: existing.tier,
          sourceCode: nextSource, input: sample.input, permissions: nextPerms, workspaceDir: this.defaultTestWorkspaceDir });
        if (computeDigest(candidate.output) !== sample.digest) throw new Error('差分回放失败，已保留原版本');
      }
    }

    const now = new Date().toISOString();
    const prevSnapshot: ToolVersionSnapshot = {
      version: existing.version,
      digest: existing.digest,
      tier: existing.tier,
      sourceCode: existing.sourceCode,
      permissions: existing.permissions,
      sampleInput: existing.sampleInput,
      note: patch.note?.trim() || '修改前快照',
      savedAt: existing.updatedAt,
    };

    const nextVersion = bumpPatchVersion(existing.version, existing.tier);
    const nextDigest = computeDigest({
      tier: existing.tier,
      name: existing.name,
      version: nextVersion,
      sourceCode: nextSource,
      permissions: nextPerms,
    });

    const updated: StoredCustomTool = {
      ...existing,
      description: nextDesc,
      version: nextVersion,
      digest: nextDigest,
      sourceCode: nextSource,
      sampleInput: nextSample,
      permissions: nextPerms,
      evidenceCount: existing.evidenceCount + 1,
      versions: [prevSnapshot, ...existing.versions].slice(0, 20),
      updatedAt: now,
    };

    if (existing.tier === 'L2_CAPSULE') {
      this.store.setSetting('replay:' + nextDigest, this.store.getSetting('replay:' + existing.digest, []));
      this.store.setSetting('verified:' + nextDigest, true);
    }
    await this.persist(updated, existing);
    return { tool: updated, sampleOutput: testRes.output, durationMs: testRes.durationMs };
  }

  async testTool(
    id: string,
    params: {
      input?: Record<string, unknown>;
      sourceCode?: string;
      permissions?: Partial<PermissionManifest>;
      workspaceDir?: string;
    },
  ): Promise<{ ok: true; output: Record<string, unknown>; durationMs: number; evidenceCount: number }> {
    const existing = this.store.getCustomTool(id);
    if (!existing) throw new Error('工具不存在');

    const sourceCode = params.sourceCode !== undefined ? params.sourceCode : existing.sourceCode;
    const isDraft = params.sourceCode !== undefined && params.sourceCode !== existing.sourceCode;
    const permissions =
      params.permissions !== undefined
        ? normalizePermissions(existing.tier, { ...existing.permissions, ...params.permissions })
        : existing.permissions;
    const testInput = params.input && typeof params.input === 'object' ? params.input : existing.sampleInput;

    const res = await this.executeInSandbox({
      capabilityId: existing.id,
      tier: existing.tier,
      sourceCode,
      input: testInput,
      permissions,
      workspaceDir: params.workspaceDir ?? this.defaultTestWorkspaceDir,
    });

    let evidenceCount = existing.evidenceCount;
    if (!isDraft) {
      const latest = this.store.getCustomTool(existing.id);
      if (latest?.digest !== existing.digest) throw new Error('Concurrent tool change');
      evidenceCount = ++latest.evidenceCount;
      latest.updatedAt = new Date().toISOString();
      this.store.saveCustomTool(latest);
    }

    return { ok: true, output: res.output, durationMs: res.durationMs, evidenceCount };
  }

  async promoteTool(
    id: string,
    params?: {
      assertions?: ToolAssertion[];
      permissions?: Partial<PermissionManifest>;
      workspaceDir?: string;
    },
  ): Promise<{ tool: StoredCustomTool; replayPassed?: boolean }> {
    const existing = this.store.getCustomTool(id);
    if (!existing) throw new Error('工具不存在');
    this.assertLegacyWritable(existing.id);

    if (existing.tier === 'L3_RELEASE') {
      throw new Error('该工具已经是最高等级（正式插件 L3）');
    }

    const now = new Date().toISOString();
    const prevSnapshot: ToolVersionSnapshot = {
      version: existing.version,
      digest: existing.digest,
      tier: existing.tier,
      sourceCode: existing.sourceCode,
      permissions: existing.permissions,
      sampleInput: existing.sampleInput,
      note: `升级前版本 (${existing.tier})`,
      savedAt: existing.updatedAt,
    };

    if (existing.tier === 'L1_FRAGMENT') {
      const cases =
        params?.assertions ?? this.store.getSetting<ToolAssertion[]>('assertions:' + existing.digest, []);
      if (!Array.isArray(cases) || cases.some(c => !c || !c.input || typeof c.input !== 'object' ||
          !c.expected || typeof c.expected !== 'object')) throw new Error('每组用例都需要 input 和 expected 对象');
      if (cases.length > 64 || new Set(cases.map((c) => computeDigest(c.input))).size < 2)
        throw new Error('Promotion requires at least two distinct input/output assertions');
      for (const sample of cases) {
        for (let trial = 0; trial < 2; trial++) {
          const result = await this.executeInSandbox({
            capabilityId: existing.id,
            tier: 'L1_FRAGMENT',
            sourceCode: existing.sourceCode,
            input: sample.input,
            permissions: existing.permissions,
            workspaceDir: params?.workspaceDir ?? this.defaultTestWorkspaceDir,
          });
          if (!sample.expected || computeDigest(result.output) !== computeDigest(sample.expected))
            throw new Error('Tool assertion failed');
        }
      }
      const nextVersion = '1.0.0-l2';
      const nextDigest = computeDigest({
        tier: 'L2_CAPSULE',
        name: existing.name,
        version: nextVersion,
        sourceCode: existing.sourceCode,
        permissions: existing.permissions,
      });

      const promoted: StoredCustomTool = {
        ...existing,
        tier: 'L2_CAPSULE',
        version: nextVersion,
        digest: nextDigest,
        versions: [prevSnapshot, ...existing.versions].slice(0, 20),
        updatedAt: now,
      };
      this.store.setSetting('verified:' + nextDigest, true);
      this.store.setSetting('replay:' + nextDigest, cases);
      await this.persist(promoted, existing);
      return { tool: promoted, replayPassed: true };
    }

    // L2_CAPSULE -> L3_RELEASE
    const nextPerms = normalizePermissions('L3_RELEASE', params?.permissions ?? DEFAULT_L3_PERMS);
    await this.executeInSandbox({
      capabilityId: existing.id,
      tier: 'L3_RELEASE',
      sourceCode: existing.sourceCode,
      input: existing.sampleInput,
      permissions: nextPerms,
      workspaceDir: params?.workspaceDir ?? this.defaultTestWorkspaceDir,
    });

    const nextVersion = '2.0.0';
    const nextDigest = computeDigest({
      tier: 'L3_RELEASE',
      name: existing.name,
      version: nextVersion,
      sourceCode: existing.sourceCode,
      permissions: nextPerms,
    });

    const promoted: StoredCustomTool = {
      ...existing,
      tier: 'L3_RELEASE',
      version: nextVersion,
      digest: nextDigest,
      permissions: nextPerms,
      versions: [prevSnapshot, ...existing.versions].slice(0, 20),
      updatedAt: now,
    };
    await this.persist(promoted, existing);
    return { tool: promoted };
  }

  /** Evaluate once per run after all turn leases have drained. Never replay L3 side effects. */
  async reviewToolHealth(runId: string) {
    const calls = this.store.runtime.listToolInvocationsByRun(runId);
    const checked = new Set<string>();
    const suspended: string[] = [];
    for (const call of calls) {
      const cap = call.evidence?.capability;
      if (!cap || call.branchId || checked.has(cap.digest)) continue;
      checked.add(cap.digest);
      const tool = this.store.getCustomTool(cap.id);
      if (!tool?.enabled || tool.digest !== cap.digest || tool.tier === 'L3_RELEASE') continue;
      const attempts = calls.filter(i => i.evidence?.capability?.digest === cap.digest);
      const key = 'failureRuns:' + cap.digest;
      if (attempts.some(i => i.status === 'done')) {
        this.store.setSetting(key, []);
        continue;
      }
      if (!attempts.every(i => i.status === 'error' && ['timeout','execution_error'].includes(i.failureClass ?? ''))) continue;
      const recent = [...new Set([...this.store.getSetting<string[]>(key, []), runId])].slice(-3);
      this.store.setSetting(key, recent);
      if (recent.length === 3) {
        await this.setEnabled(tool.id, false);
        suspended.push(tool.name);
      }
    }
    return suspended;
  }

  async setEnabled(id: string, enabled: boolean): Promise<StoredCustomTool> {
    const existing = this.store.getCustomTool(id);
    if (!existing) throw new Error('工具不存在');
    existing.enabled = enabled;
    existing.updatedAt = new Date().toISOString();
    await this.persist(existing, this.store.getCustomTool(id));
    if (enabled) this.store.setSetting('failureRuns:' + existing.digest, []);
    return existing;
  }

  async rollbackTool(id: string, targetVersion: string): Promise<StoredCustomTool> {
    const existing = this.store.getCustomTool(id);
    if (!existing) throw new Error('工具不存在');
    this.assertLegacyWritable(existing.id);
    const target = existing.versions.find((v) => v.version === targetVersion);
    if (!target) throw new Error(`未找到历史版本 ${targetVersion}`);

    const now = new Date().toISOString();
    const currentSnapshot: ToolVersionSnapshot = {
      version: existing.version,
      digest: existing.digest,
      tier: existing.tier,
      sourceCode: existing.sourceCode,
      permissions: existing.permissions,
      sampleInput: existing.sampleInput,
      note: `回滚至 ${target.version} 前的备份`,
      savedAt: existing.updatedAt,
    };

    const rolledVersion = bumpPatchVersion(existing.version, target.tier);
    const rolled: StoredCustomTool = {
      ...existing,
      tier: target.tier,
      version: rolledVersion,
      digest: computeDigest({
        tier: target.tier,
        name: existing.name,
        version: rolledVersion,
        sourceCode: target.sourceCode,
        permissions: target.permissions,
      }),
      sourceCode: target.sourceCode,
      permissions: target.permissions,
      sampleInput: target.sampleInput,
      versions: [currentSnapshot, ...existing.versions].slice(0, 20),
      updatedAt: now,
    };

    if (target.tier === 'L2_CAPSULE') {
      this.store.setSetting('replay:' + rolled.digest, this.store.getSetting('replay:' + target.digest, []));
    }
    await this.persist(rolled, existing);
    return rolled;
  }

  async deleteTool(id: string): Promise<void> {
    await this.bootstrap.disposeL1Fragment(id);
    await this.kernel.unregisterCapability(id);
    this.store.deleteCustomTool(id);
  }

  private async executeInSandbox(params: {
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
        this.secretsFor(params.capabilityId, params.sourceCode, params.permissions),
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

  private toolHandler(tool: StoredCustomTool): CapabilityHandler {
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
