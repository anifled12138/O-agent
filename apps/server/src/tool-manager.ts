import { computeDigest, type PermissionManifest } from '@harness/protocol';
import type { Microkernel, Scope } from '@harness/kernel';
import type { BootstrapEngine } from '@harness/bootstrap';
import type { SecretVault } from '@harness/provider';
import type { HarnessStore, StoredCustomTool } from './store.js';
import {
  bumpPatchVersion, DEFAULT_L3_PERMS, makeContract, normalizePermissions as permissionDefaults, prepareNewTool as prepareDefaults, versionSnapshot,
  type NewToolInput, type WorkshopToolView, type ToolAssertion,
} from './tool-manager-definitions.js';
import { WorkshopRuntime } from './tool-manager-runtime.js';

export {
  DEFAULT_L1_PERMS, DEFAULT_L3_PERMS, toolBundleId, validateToolName,
  type WorkshopToolView, type ToolAssertion,
} from './tool-manager-definitions.js';
export { legacyBundleKey, replaceLegacyTool, toolSecretKey } from './tool-manager-runtime.js';

function normalizePermissions(tier: StoredCustomTool['tier'], raw?: Partial<PermissionManifest>) {
  const permissions = permissionDefaults(tier, raw);
  for (const key of ['timeoutMs', 'maxMemoryMb'] as const) {
    const value = raw?.[key];
    if (value === undefined) continue;
    if (!Number.isSafeInteger(value) || value <= 0) throw new Error(key + ' 必须为正整数');
    permissions[key] = value;
  }
  return permissions;
}

function prepareNewTool(kernel: Microkernel, store: HarnessStore, params: NewToolInput) {
  const tool = prepareDefaults(kernel, store, params);
  const { tier, name, sourceCode, version } = tool;
  const permissions = normalizePermissions(tier, params.permissions);
  return { ...tool, permissions, digest: computeDigest({ tier, name, version, sourceCode, permissions }) };
}

export class ToolWorkshopManager {
  private readonly runtime: WorkshopRuntime;

  constructor(
    private readonly kernel: Microkernel,
    private readonly bootstrap: BootstrapEngine,
    private readonly store: HarnessStore,
    private readonly defaultTestWorkspaceDir: string,
    vault?: SecretVault,
  ) {
    this.runtime = new WorkshopRuntime(kernel, store, defaultTestWorkspaceDir, vault);
  }

  setSecret(id: string, name: string, value: string) {
    this.runtime.setSecret(id, name, value);
  }

  setAssertions(id: string, cases: ToolAssertion[]) {
    const tool = this.store.getCustomTool(id);
    if (!tool) throw new Error('Missing tool');
    this.store.setSetting('assertions:' + tool.digest, cases);
  }

  async hydrateFromStore(): Promise<void> {
    await this.runtime.hydrateFromStore();
  }

  listAllTools(): WorkshopToolView[] {
    return this.runtime.listAllTools();
  }

  // Branch staging already ran the sample. Publishing must never repeat its side effects.
  publishStagedTool(params: NewToolInput, scope: Scope): void {
    const stored = prepareNewTool(this.kernel, this.store, params);
    this.store.saveCustomTool(stored);
    this.kernel.registerScopedCapability(scope, makeContract(stored), this.runtime.toolHandler(stored));
  }

  async createTool(params: NewToolInput) {
    const stored = prepareNewTool(this.kernel, this.store, params);
    const testRes = await this.runtime.executeInSandbox({
      capabilityId: `probe_${stored.name}`,
      tier: stored.tier,
      sourceCode: stored.sourceCode,
      input: stored.sampleInput,
      permissions: stored.permissions,
      workspaceDir: params.workspaceDir ?? this.defaultTestWorkspaceDir,
    });
    await this.runtime.persist(stored, undefined, params.taskId);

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
    this.runtime.assertWritable(existing.id);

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
    const testRes = await this.runtime.executeInSandbox({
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
        if (!row.evidence?.outputDigest) continue;
        let input;
        try { input = JSON.parse(row.argsJson); }
        catch (error) {
          console.warn('Unreadable historical replay input', row.id, error);
          continue;
        }
        if (computeDigest(input) === row.argsDigest) expected.set(row.argsDigest, { input, digest: row.evidence.outputDigest });
      }
      const assertions = this.store.getSetting<ToolAssertion[]>('replay:' + existing.digest, []);
      for (const a of assertions) expected.set(computeDigest(a.input), { input: a.input, digest: computeDigest(a.expected) });
      if (expected.size < 2) throw new Error('缺少独立回放样本，请保留当前版本并新建候选工具');
      for (const sample of expected.values()) {
        const candidate = await this.runtime.executeInSandbox({ capabilityId: existing.id, tier: existing.tier,
          sourceCode: nextSource, input: sample.input, permissions: nextPerms, workspaceDir: this.defaultTestWorkspaceDir });
        if (computeDigest(candidate.output) !== sample.digest) throw new Error('差分回放失败，已保留原版本');
      }
    }

    const now = new Date().toISOString();
    const prevSnapshot = versionSnapshot(existing, patch.note?.trim() || '修改前快照');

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
      versions: [prevSnapshot, ...existing.versions],
      updatedAt: now,
    };

    if (existing.tier === 'L2_CAPSULE') {
      this.store.setSetting('replay:' + nextDigest, this.store.getSetting('replay:' + existing.digest, []));
      this.store.setSetting('verified:' + nextDigest, true);
    }
    await this.runtime.persist(updated, existing);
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

    const res = await this.runtime.executeInSandbox({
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
    this.runtime.assertWritable(existing.id);

    if (existing.tier === 'L3_RELEASE') {
      throw new Error('该工具已经是最高等级（正式插件 L3）');
    }

    const now = new Date().toISOString();
    const prevSnapshot = versionSnapshot(existing, `升级前版本 (${existing.tier})`);

    if (existing.tier === 'L1_FRAGMENT') {
      const cases =
        params?.assertions ?? this.store.getSetting<ToolAssertion[]>('assertions:' + existing.digest, []);
      if (!Array.isArray(cases) || cases.some(c => !c || !c.input || typeof c.input !== 'object' ||
          !c.expected || typeof c.expected !== 'object')) throw new Error('每组用例都需要 input 和 expected 对象');
      if (new Set(cases.map((c) => computeDigest(c.input))).size < 2)
        throw new Error('Promotion requires at least two distinct input/output assertions');
      for (const sample of cases) {
        for (let trial = 0; trial < 2; trial++) {
          const result = await this.runtime.executeInSandbox({
            capabilityId: existing.id,
            tier: 'L1_FRAGMENT',
            sourceCode: existing.sourceCode,
            input: sample.input,
            permissions: existing.permissions,
            workspaceDir: params?.workspaceDir ?? this.defaultTestWorkspaceDir,
          });
          if (computeDigest(result.output) !== computeDigest(sample.expected))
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
        versions: [prevSnapshot, ...existing.versions],
        updatedAt: now,
      };
      this.store.setSetting('verified:' + nextDigest, true);
      this.store.setSetting('replay:' + nextDigest, cases);
      await this.runtime.persist(promoted, existing);
      return { tool: promoted, replayPassed: true };
    }

    // L2_CAPSULE -> L3_RELEASE
    const nextPerms = normalizePermissions('L3_RELEASE', params?.permissions ?? DEFAULT_L3_PERMS);
    await this.runtime.executeInSandbox({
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
      versions: [prevSnapshot, ...existing.versions],
      updatedAt: now,
    };
    await this.runtime.persist(promoted, existing);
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
    await this.runtime.persist(existing, this.store.getCustomTool(id));
    if (enabled) this.store.setSetting('failureRuns:' + existing.digest, []);
    return existing;
  }

  async rollbackTool(id: string, targetVersion: string): Promise<StoredCustomTool> {
    const existing = this.store.getCustomTool(id);
    if (!existing) throw new Error('工具不存在');
    this.runtime.assertWritable(existing.id);
    const target = existing.versions.find((v) => v.version === targetVersion);
    if (!target) throw new Error(`未找到历史版本 ${targetVersion}`);

    const now = new Date().toISOString();
    const currentSnapshot = versionSnapshot(existing, `回滚至 ${target.version} 前的备份`);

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
      versions: [currentSnapshot, ...existing.versions],
      updatedAt: now,
    };

    if (target.tier === 'L2_CAPSULE') {
      if (!this.store.getSetting('verified:' + target.digest, false)) throw new Error('目标历史版本缺少验证记录');
      const key = 'verified:' + rolled.digest;
      const replay = 'replay:' + rolled.digest;
      const previous = this.store.getSetting(key, false);
      const priorReplay = this.store.getSetting(replay, []);
      try {
        this.store.setSetting(replay, this.store.getSetting('replay:' + target.digest, []));
        this.store.setSetting(key, true);
        if (!this.store.getSetting(key, false)) throw new Error('回滚验证记录未保存');
        await this.runtime.persist(rolled, existing);
      } catch (error) {
        this.store.setSetting(key, previous);
        this.store.setSetting(replay, priorReplay);
        throw error;
      }
    } else await this.runtime.persist(rolled, existing);
    if (this.store.getCustomTool(id)?.digest !== rolled.digest) throw new Error('回滚后工具版本不一致');
    return rolled;
  }

  async deleteTool(id: string): Promise<void> {
    await this.bootstrap.disposeL1Fragment(id);
    await this.kernel.unregisterCapability(id);
    this.store.deleteCustomTool(id);
  }
}
