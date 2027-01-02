import type { PluginPermissionDiff, PluginSettingFieldSchema, PluginUiPermission } from '@harness/protocol';
import type { PluginBundleManifest, PluginBundleToolSpec } from '../../plugin-bundle.js';
import { DEFAULT_L1_PERMS, DEFAULT_L3_PERMS } from '../../tool-manager.js';
import { schemaFor } from '@harness/kernel';
import { toolEffectClass } from '../../tool-manager-definitions.js';
import { PluginLifecycleCoordinator } from '../../plugin-registry/index.js';
import type { TrackPluginExtensionContext } from './types.js';

export function registerTrack9PluginLifecycle(ctx: TrackPluginExtensionContext): void {
  const manager = ctx.pluginBundleManager;
  if (!manager) return;
  ctx.kernel.provideService(ctx.kernel.rootScope, 'plugins.lifecycle', new PluginLifecycleCoordinator(ctx, manager));
}

// Strict SemVer 2.0.0. Build identifiers do not participate in ordering.
function parse(version: string) {
  const m = typeof version === 'string' &&
    /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/.exec(version);
  if (!m || m[4]?.split('.').some(part => /^0\d+$/.test(part))) throw new Error('无效的 SemVer 版本');
  return { core: m.slice(1, 4).map(BigInt), pre: m[4]?.split('.') ?? [] };
}

function compare(a: ReturnType<typeof parse>, b: ReturnType<typeof parse>): number {
  for (let i = 0; i < 3; i++) {
    if (a.core[i] !== b.core[i]) return a.core[i] < b.core[i] ? -1 : 1;
  }
  if (!a.pre.length || !b.pre.length) return Number(!a.pre.length) - Number(!b.pre.length);
  for (let i = 0; i < Math.min(a.pre.length, b.pre.length); i++) {
    const x = a.pre[i], y = b.pre[i];
    if (x === y) continue;
    const xn = /^\d+$/.test(x), yn = /^\d+$/.test(y);
    if (xn && yn) return BigInt(x) < BigInt(y) ? -1 : 1;
    if (xn !== yn) return xn ? -1 : 1;
    return x < y ? -1 : 1;
  }
  return a.pre.length - b.pre.length;
}

export function satisfiesVersion(version: string, range: string): boolean {
  const actual = parse(version);
  let allowsPrerelease = !actual.pre.length;
  const matches = range.trim().split(/\s+/).map(part => {
    const [, op, raw] = /^(>=|<=|>|<|=|\^|~)?(.*)$/.exec(part)!;
    const target = parse(raw);
    const diff = compare(actual, target);
    const same = (i: number) => actual.core[i] === target.core[i];
    if (target.pre.length && [0, 1, 2].every(same)) allowsPrerelease = true;
    switch (op) {
      case '>=': return diff >= 0;
      case '<=': return diff <= 0;
      case '>': return diff > 0;
      case '<': return diff < 0;
      case '~': return diff >= 0 && same(0) && same(1);
      case '^': return diff >= 0 && same(0) && (target.core[0] !== 0n ||
        (same(1) && (target.core[1] !== 0n || same(2))));
      default: return diff === 0;
    }
  });
  return allowsPrerelease && matches.every(Boolean);
}

export function dependency(raw: string) {
  const match = typeof raw === 'string' && /^([a-zA-Z0-9:._-]+)(?:@(.+))?$/.exec(raw);
  if (!match) throw new Error('无效的插件依赖');
  return { id: match[1], range: match[2] };
}

const lists = ['fsReadPaths', 'fsWritePaths', 'netHttpsHosts', 'secretNames'] as const;

export function effectivePermissions(tool: PluginBundleToolSpec) {
  const elevated = tool.tier === 'L3_RELEASE';
  const base = elevated ? DEFAULT_L3_PERMS : DEFAULT_L1_PERMS;
  const permissions = { ...base, maxMemoryMb: tool.permissions?.maxMemoryMb ?? base.maxMemoryMb,
    timeoutMs: tool.permissions?.timeoutMs ?? base.timeoutMs };
  for (const key of lists) {
    const items = tool.permissions?.[key] ?? base[key];
    if (!Array.isArray(items) || items.some(s => typeof s !== 'string' || !s.trim()))
      throw new Error('无效的权限声明');
    permissions[key] = elevated ? items : [];
  }
  if (![permissions.maxMemoryMb, permissions.timeoutMs].every(v => Number.isSafeInteger(v) && v > 0))
    throw new Error('无效的资源限制');
  const bridges = tool.permissions?.hostBridges ?? [];
  if (!Array.isArray(bridges) || bridges.some(value => value !== 'web_fetch') || (!elevated && bridges.length))
    throw new Error('Invalid hostBridges permission');
  return bridges.length ? { ...permissions, hostBridges: bridges } : permissions;
}

export function permissionDiff(from: PluginBundleManifest | undefined, to: PluginBundleManifest): PluginPermissionDiff {
  const added = { fsReadPaths: new Set<string>(), fsWritePaths: new Set<string>(),
    netHttpsHosts: new Set<string>(), secretNames: new Set<string>() };
  const addedHostBridges: string[] = [];
  const tierUpgrades: PluginPermissionDiff['tierUpgrades'] = [];
  const addedUiPermissions: PluginPermissionDiff['addedUiPermissions'] = [];
  // Compare grants per tool/panel. Moving a grant to another tool is also an escalation.
  if (from) {
    for (const tool of to.tools ?? []) {
      const before = from.tools?.find(t => t.name === tool.name);
      const prior = before && effectivePermissions(before);
      const next = effectivePermissions(tool);
      for (const bridge of next.hostBridges ?? []) if (!(prior?.hostBridges ?? []).includes(bridge))
        addedHostBridges.push(tool.name + ':' + bridge);
      if (tool.tier === 'L3_RELEASE' && before?.tier !== 'L3_RELEASE')
        tierUpgrades.push({ toolName: tool.name, from: before ? 'L1_FRAGMENT' : 'none', to: tool.tier });
      for (const key of lists) {
        for (const item of next[key]) if (!prior?.[key].includes(item)) added[key].add(item);
      }
    }
    for (const panel of to.uiPanels ?? []) {
      const prev = from.uiPanels?.find(p => p.id === panel.id);
      const permissions = [...new Set(panel.permissions.filter(p => !prev?.permissions.includes(p)))];
      if (permissions.length) addedUiPermissions.push({ panelId: panel.id, permissions });
    }
  }
  const count = addedHostBridges.length + lists.reduce((n, k) => n + added[k].size, 0) + tierUpgrades.length +
    addedUiPermissions.reduce((n, p) => n + p.permissions.length, 0);
  return { hasEscalation: count > 0, tierUpgrades, addedUiPermissions,
    addedFsReadPaths: [...added.fsReadPaths], addedFsWritePaths: [...added.fsWritePaths],
    addedNetHttpsHosts: [...added.netHttpsHosts], addedSecretNames: [...added.secretNames],
    summary: addedHostBridges.length ? 'Host bridge permission approval required: ' + addedHostBridges.join(', ') : count ? '新增权限或工具提权共 ' + count + ' 项，需审批' : '无新增权限' };
}

export function validateField(field: PluginSettingFieldSchema, value: unknown): void {
  const { type, required, min, max, options } = field;
  if (value === undefined && !required) return;
  const expected = type === 'number' || type === 'boolean' ? type : 'string';
  const measure = typeof value === 'string' ? value.length : Number(value);
  if (typeof value !== expected || (type === 'number' && !Number.isFinite(value)) ||
      (required && typeof value === 'string' && !value.trim()) ||
      (type === 'enum' && !options?.some(o => o.value === value)) ||
      (min !== undefined && measure < min) || (max !== undefined && measure > max))
    throw new Error('插件配置字段缺失或不符合约束：' + field.key);
}

export function validateManifest(m: PluginBundleManifest) {
  if (!m || typeof m.id !== 'string' || !/^[a-zA-Z0-9:._-]{2,64}$/.test(m.id) ||
      m.id.endsWith('.') || Object.hasOwn(Object.prototype, m.id) || !m.name?.trim())
    throw new Error('非法插件 ID 或名称');
  parse(m.version);
  for (const list of [m.tools, m.skills, m.uiPanels, m.settingsSchema, m.requires])
    if (list !== undefined && !Array.isArray(list)) throw new Error('无效的插件清单列表');
  const keys = new Set<string>();
  for (const f of m.settingsSchema ?? []) {
    if (typeof f.key !== 'string' || !f.key.trim() || Object.hasOwn(Object.prototype, f.key) || keys.has(f.key) ||
        !['string', 'number', 'boolean', 'enum', 'secret'].includes(f.type) ||
        (f.required !== undefined && typeof f.required !== 'boolean') ||
        (f.type === 'secret' && f.default !== undefined) ||
        (f.type === 'enum' && (!Array.isArray(f.options) || !f.options.length ||
          f.options.some(o => typeof o.value !== 'string' || typeof o.label !== 'string'))) ||
        (f.min !== undefined && !Number.isFinite(f.min)) || (f.max !== undefined && !Number.isFinite(f.max)) ||
        (f.min !== undefined && f.max !== undefined && f.min > f.max)) throw new Error('无效的 settingsSchema');
    keys.add(f.key);
    if (f.default !== undefined) validateField(f, f.default);
  }
  const uiPermissions = new Set<PluginUiPermission>(['read_session_meta', 'invoke_own_tools', 'read_own_kv',
    'write_own_kv', 'notify_toast', 'open_workspace_file', 'request_chat_prompt']);
  keys.clear();
  for (const p of m.uiPanels ?? []) {
    if (!p.id?.trim() || keys.has(p.id) || !Array.isArray(p.permissions) ||
        p.permissions.some(x => !uiPermissions.has(x))) throw new Error('无效的插件面板或权限');
    keys.add(p.id);
  }
  keys.clear();
  for (const t of m.tools ?? []) {
    if (!t.name?.trim() || keys.has(t.name) || (t.tier !== undefined && !['L1_FRAGMENT', 'L3_RELEASE'].includes(t.tier)))
      throw new Error('无效的工具名称或等级');
    keys.add(t.name);
    effectivePermissions(t);
    if (t.inputSchema !== undefined) schemaFor(t.inputSchema);
    if (t.effectClass !== undefined) {
      const effects = ['read_only', 'idempotent', 'compensatable', 'irreversible'];
      const minimum = toolEffectClass(t.tier ?? 'L1_FRAGMENT', effectivePermissions(t));
      if (!effects.includes(t.effectClass) || effects.indexOf(t.effectClass) < effects.indexOf(minimum))
        throw new Error('Tool effectClass cannot weaken its permission-derived effect');
    }
  }
}
