import type { SubagentRoleProfile } from '@harness/protocol';
import { routeSubagent, type RoutedArgs, type RoutingProfile, type SubagentRouting } from './routing.js';

import { catalog, type ModelOption, type ProviderKind } from '@harness/provider';

export interface Role extends Omit<SubagentRoleProfile, 'maxSteps' | 'timeoutMs'>, RoutingProfile {
  routing?: SubagentRouting;
  maxSteps?: number;
  maxTokens?: number;
  timeoutMs?: number;
  requireDiff?: boolean;
  requireTests?: boolean;
}

function preset(id: string, name: string, description: string, mode: Role['mode'], requirements: Pick<Role, 'requireDiff' | 'requireTests'> = {}): Role {
  return {
    id, name, description, systemPrompt: description, builtIn: true,
    mode, allowedTools: ['*'],
    ...requirements, updatedAt: new Date().toISOString(),
  };
}

export const presets = [
  preset('researcher', '调研员', '只读调研，列出文件路径、行号和证据。', 'read_only'),
  preset('implementer', '开发者', '在隔离目录实现需求并运行相关验证，说明改动和风险。', 'writable_worktree', { requireDiff: true }),
  preset('reviewer', '审查员', '只读审查，按严重程度给出缺陷、依据和复现步骤。', 'read_only'),
  preset('tester', '测试员', '在隔离目录编写测试并执行验证，报告命令和结果。', 'writable_worktree', { requireTests: true }),
];

export function allowance(field: string, ...values: unknown[]) {
  let limit: number | undefined;
  for (const value of values) {
    if (value == null) continue;
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0)
      throw new Error(field + ' 必须是非负安全整数');
    limit = Math.min(limit ?? value, value);
  }
  return limit;
}

const effortTiers = new Set(['off', 'none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'on', 'auto']);

export function validateRole(input: Partial<Role>, id: string, previous?: Role): Role {
  const r = { ...previous, ...input };
  const field = (s: unknown) => {
    if (typeof s !== 'string') throw new Error('角色字段无效');
    return s.trim();
  };
  const optional = (s: unknown) => s == null ? null : field(s) || null;
  if (!/^[a-zA-Z0-9_-]+$/.test(id) || !field(r.name)) throw new Error('角色 ID 或名称无效');
  for (const flag of [r.requireTests, r.requireDiff, r.writable])
    if (flag !== undefined && typeof flag !== 'boolean') throw new Error('角色验证标志无效');
  if (r.capabilities !== undefined && !Array.isArray(r.capabilities)) throw new Error('Invalid role capabilities');
  const capabilities = r.capabilities === undefined ? undefined : [...new Set(Array.from(r.capabilities, c => {
    const cap = field(c);
    if (!cap) throw new Error('Invalid role capabilities');
    return cap;
  }))];
  const defaultEffort = typeof r.defaultEffort === 'string' ? r.defaultEffort.trim() : r.defaultEffort ?? null;
  if (defaultEffort !== null && !effortTiers.has(defaultEffort)) throw new Error('无效的默认思考强度');
  const mode = r.mode ?? 'read_only';
  if (mode !== 'read_only' && mode !== 'writable_worktree') throw new Error('无效子代理模式');
  const base = mode === 'read_only' ? presets[0] : presets[1];
  const tools = r.allowedTools ?? [];
  // Keep the existing persisted tool identifier grammar for exact allowlist matching.
  if (!Array.isArray(tools) || tools.some(t => typeof t !== 'string' || (t !== '*' && !/^[a-zA-Z0-9_.:-]{1,128}$/.test(t))))
    throw new Error('工具名须为 * 或 1 到 128 个字母、数字、下划线、点、冒号或连字符');
  return {
    id, name: field(r.name), mode, builtIn: previous?.builtIn ?? false,
    description: field(r.description ?? ''),
    systemPrompt: field(r.systemPrompt ?? base.systemPrompt),
    allowedTools: !tools.length || tools.includes('*') ? ['*'] : [...new Set(tools)],
    writable: r.writable, capabilities,
    providerId: optional(input.explicitProviderId === undefined ? r.providerId : input.explicitProviderId),
    modelId: optional(input.explicitModel === undefined ? r.modelId : input.explicitModel),
    defaultEffort,
    requireDiff: r.requireDiff, requireTests: r.requireTests,
    maxSteps: allowance('maxSteps', r.maxSteps),
    maxTokens: allowance('maxTokens', r.maxTokens),
    timeoutMs: allowance('timeoutMs', r.timeoutMs),
    updatedAt: new Date().toISOString(),
  };
}

export function resolveRole(roles: Role[], args: Record<string, unknown>) {
  if ((args.roleId != null && typeof args.roleId !== 'string') ||
      (args.role != null && typeof args.role !== 'string') ||
      (args.mode !== undefined && args.mode !== 'read_only' && args.mode !== 'writable_worktree'))
    throw new Error('角色不存在或模式不匹配');
  const requested = (args.roleId ?? args.role ?? '').trim();
  const role = roles.find(r => r.id === requested) ?? (!args.roleId ? roles.find(r => r.name === requested) : undefined)
    ?? (!args.roleId && roles.find(r => r.id === (args.mode === 'writable_worktree' ? 'implementer' : 'researcher')));
  if (!role || (args.mode && args.mode !== role.mode)) throw new Error('角色不存在或模式不匹配');
  const defaults = role.builtIn ? presets.find(p => p.id === role.id) : undefined;
  return { ...role,
    requireTests: role.requireTests ?? defaults?.requireTests,
    requireDiff: role.requireDiff ?? defaults?.requireDiff,
    name: requested && requested !== role.id && requested !== role.name ? requested : role.name,
    maxSteps: allowance('maxSteps', role.maxSteps, args.maxSteps),
    timeoutMs: allowance('timeoutMs', role.timeoutMs, args.timeoutMs),
    maxTokens: allowance('maxTokens', role.maxTokens, args.maxTokens),
  };
}

export function prepareBatch(roles: Role[], args: RoutedArgs) {
  const batch = args.tasks ?? [args];
  if (!Array.isArray(batch) || !batch.length) throw new Error('需要非空任务列表');
  return batch.map(entry => {
    const prompt = entry?.task ?? entry?.prompt;
    if (typeof prompt !== 'string' || !prompt.trim()) throw new Error('任务描述无效');
    const role: Role = resolveRole(roles, { ...args, ...entry });
    const routing = args[routeSubagent]?.(role);
    if (routing) {
      role.routing = routing;
      // The dispatcher constructs pinned clients through the trusted host in both modes.
      if (routing.selectedTier !== 'primary' || role.defaultEffort) {
        role.providerId = routing.providerId;
        role.modelId = routing.model;
      }
    }
    for (const key of ['maxSteps', 'timeoutMs', 'maxTokens'] as const)
      role[key] = allowance(key, args[key], role[key]);
    return { role, prompt };
  });
}

type Candidate = Pick<ModelOption, 'id'> & Partial<ModelOption>;

// Legacy callers supply only IDs. Use the canonical provider catalog for those
// and leave the parent binding alone when no capabilities are known.
export function routeModel(role: Role, enabled: (string | Candidate)[], provider?: ProviderKind) {
  if (role.routing || role.providerId || role.modelId || !role.builtIn) return role.modelId;
  const kinds: ProviderKind[] = provider ? [provider] : ['openai', 'anthropic', 'deepseek', 'gemini'];
  const candidates = enabled.flatMap(entry => {
    const model: Candidate = typeof entry === 'string' ? { id: entry } : entry;
    const limits = model.limits ?? kinds.map(kind => catalog(kind, model.id)).find(l => Object.keys(l).length);
    if (model.enabled === false || model.missingUpstream || limits?.tools === false ||
        (!limits && typeof entry === 'string')) return [];
    return [{ id: model.id, reasoning: Number(model.supportsReasoning ?? limits?.reasoning ?? false),
      efforts: limits?.efforts?.length ?? 0, window: model.contextWindow ?? limits?.deployed ?? limits?.native ?? 0,
      output: limits?.output ?? 0 }];
  });
  const direction = role.id === 'researcher' ? 1 : -1;
  return candidates.sort((a, b) => direction * (a.reasoning - b.reasoning || a.efforts - b.efforts ||
    a.window - b.window || a.output - b.output))[0]?.id;
}
