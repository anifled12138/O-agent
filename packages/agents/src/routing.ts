import type { Role } from './roles.js';

export interface RoutingProfile {
  writable?: boolean;
  capabilities?: readonly string[];
  explicitProviderId?: string | null;
  explicitModel?: string | null;
}

export interface RoutingModel {
  providerId: string;
  model: string;
  displayName?: string;
  tier?: string;
  enabled?: boolean;
  healthy?: boolean;
  usable?: boolean;
  isDefault?: boolean;
}

export interface SubagentRouting {
  providerId: string;
  model: string;
  selectedModel: string;
  parentProviderId: string;
  parentModel: string;
  routingReason: 'role_explicit' | 'writable_keeps_primary' | 'fast_tier_auto' | 'primary_fallback';
  selectedTier: 'primary' | 'fast' | 'explicit';
  isolatedContext: true;
}

function fast(profile: RoutingModel) {
  return profile.tier ? profile.tier.toLowerCase() === 'fast'
    : /(?:^|[^a-z0-9])(?:flash|mini|haiku|lite|small|nano|35b|fast)(?![a-z0-9])/i
      .test(profile.model + ' ' + (profile.displayName ?? ''));
}

export function resolveSubagentModelRouting(parent: RoutingModel, role: Partial<Role>,
  candidates: readonly RoutingModel[]): SubagentRouting {
  const decision = ({ providerId, model }: RoutingModel, routingReason: SubagentRouting['routingReason'],
    selectedTier: SubagentRouting['selectedTier']): SubagentRouting => ({
    providerId, model, selectedModel: model, parentProviderId: parent.providerId, parentModel: parent.model,
    routingReason, selectedTier, isolatedContext: true,
  });
  const providerId = role.explicitProviderId || role.providerId;
  const model = role.explicitModel || role.modelId;
  const available = candidates.filter(c => c.enabled !== false && c.healthy !== false && c.usable !== false
    && c.providerId && c.model);
  if (providerId || model) {
    const providerModels = available.filter(c => c.providerId === (providerId || parent.providerId));
    const pin = model ? providerModels.find(c => c.model === model)
      : providerModels.find(c => c.isDefault) ?? (providerModels.length === 1 ? providerModels[0] : undefined);
    if (!pin) throw new Error('Pinned subagent model is unavailable');
    return decision(pin, 'role_explicit', 'explicit');
  }

  const identity = [role.id, role.name].join(' ');
  const mutations = [...(role.capabilities ?? []), ...(role.allowedTools ?? [])];
  if (role.writable || role.mode === 'writable_worktree' || role.requireTests || role.requireDiff
    || /coder|fixer|implement|verif|tester|验证|开发|修复|测试/i.test(identity)
    || mutations.some(name => /write|edit|patch|command|run_preset|shell|mutat|delete|remove|create|rename|move|exec/i.test(name)))
    return decision(parent, 'writable_keeps_primary', 'primary');

  const current = candidates.find(c => c.providerId === parent.providerId && c.model === parent.model);
  if (!fast(parent) && !(current && fast(current)) && (role.mode === 'read_only' || role.writable === false
    || /read[_ -]?only|scout|research|summari|explor|triage|调研|审查|审阅|分析|总结|只读|检索/i.test(identity))) {
    const options = available.filter(c => (c.providerId !== parent.providerId || c.model !== parent.model) && fast(c));
    const chosen = options.find(c => c.providerId === parent.providerId) ?? options[0];
    if (chosen) return decision(chosen, 'fast_tier_auto', 'fast');
  }
  return decision(parent, 'primary_fallback', 'primary');
}

// Host-only batch hook. JSON tool arguments cannot supply or override a symbol.
export const routeSubagent = Symbol('routeSubagent');
export type RoutedArgs = Record<string, unknown> & { [routeSubagent]?: (role: Role) => SubagentRouting };
