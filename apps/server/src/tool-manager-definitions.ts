import {
  computeDigest,
  newId,
  type CapabilityContract,
  type JsonSchema,
  type PermissionManifest,
} from '@harness/protocol';
import type { Microkernel } from '@harness/kernel';
import type { HarnessStore, StoredCustomTool, ToolVersionSnapshot } from './store.js';

export interface NewToolInput {
  name: string;
  description: string;
  sourceCode: string;
  sampleInput?: Record<string, unknown>;
  tier?: StoredCustomTool['tier'];
  permissions?: Partial<PermissionManifest>;
  workspaceDir?: string;
  taskId?: string;
}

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

export const toolBundleId = (name: string) => 'ext.tool.' + name.replace(/[^a-zA-Z0-9_-]/g, '_');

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

export function normalizePermissions(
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

export function bumpPatchVersion(version: string, tier: StoredCustomTool['tier']): string {
  const m = version.match(/^(\d+)\.(\d+)\.(\d+)/);
  const suffix = tier === 'L1_FRAGMENT' ? '-l1' : tier === 'L2_CAPSULE' ? '-l2' : '';
  if (!m) {
    return tier === 'L1_FRAGMENT' ? '0.1.1-l1' : tier === 'L2_CAPSULE' ? '1.0.1-l2' : '2.0.1';
  }
  return `${m[1]}.${m[2]}.${Number(m[3]) + 1}${suffix}`;
}

export function toolEffectClass(tier: StoredCustomTool['tier'], permissions: PermissionManifest): CapabilityContract['effectClass'] {
  if (tier !== 'L3_RELEASE') return 'read_only';
  if (permissions.netHttpsHosts.length) return 'irreversible';
  return permissions.fsWritePaths.length ? 'compensatable' : 'read_only';
}

export function makeContract(tool: StoredCustomTool): CapabilityContract {
  return {
    id: tool.id,
    name: tool.name,
    version: tool.version,
    tier: tool.tier,
    digest: tool.digest,
    runtimeScope: 'portable',
    effectClass: toolEffectClass(tool.tier, tool.permissions),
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

export function versionSnapshot(tool: StoredCustomTool, note: string): ToolVersionSnapshot {
  const { version, digest, tier, sourceCode, permissions, sampleInput, updatedAt } = tool;
  return { version, digest, tier, sourceCode, permissions, sampleInput, note, savedAt: updatedAt };
}

export function prepareNewTool(kernel: Microkernel, store: HarnessStore, params: NewToolInput): StoredCustomTool {
  const name = params.name.trim();
  validateToolName(name);
  const activeBuiltIn = kernel
    .listActiveCapabilities()
    .find((c) => c.tier === 'BUILTIN' && c.name === name);
  if (activeBuiltIn) {
    throw new Error(`基座插件已启用同名工具 "${name}"；如需替换，请先在「基座插件」中停用原插件`);
  }
  if (store.getCustomTool(name)) {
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

  return {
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
}
