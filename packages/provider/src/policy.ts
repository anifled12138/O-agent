import type { CompletionPurpose, ModelOption, ProviderConfig, ProviderKind } from './client.js';
import { lookupExternalCatalog, normalizeCatalogCandidates } from './model-catalog.js';

export interface ModelLimits {
  native?: number;
  deployed?: number;
  output?: number;
  vision?: boolean;
  reasoning?: boolean;
  thinkingMode?: 'adaptive' | 'budget' | 'level' | 'boolean';
  efforts?: string[];
  tools?: boolean;
}

export interface ModelPolicy {
  limits?: ModelLimits;
  maxTokens?: number;
  effort?: string;
  compressAt?: number;
  taskTokens?: number;
}

export function positive(n: unknown): number | undefined {
  return typeof n === 'number' && Number.isSafeInteger(n) && n > 0 ? n : undefined;
}

function matchVendorOverride(kind: ProviderKind, rawName: string): ModelLimits | undefined {
  const name = rawName.replace(/-\d{4}-\d{2}-\d{2}$/, '');
  const allowOpenAI = kind === 'openai' || kind === 'openai-compatible';
  const allowDeepSeek = kind === 'deepseek' || kind === 'openai-compatible';
  const allowGemini = kind === 'gemini' || kind === 'openai-compatible';
  const allowAnthropic = kind === 'anthropic' || kind === 'openai-compatible';

  if (allowOpenAI && ['gpt-5.1', 'gpt-5.2', 'gpt-5.4'].includes(name))
    return {
      native: name === 'gpt-5.4' ? 1050000 : 400000, output: 128000, vision: true, reasoning: true,
      efforts: ['none', 'low', 'medium', 'high', ...(name === 'gpt-5.1' ? [] : ['xhigh'])],
    };
  if (allowOpenAI && name === 'gpt-4o')
    return { native: 128000, output: 16384, vision: true, reasoning: false };
  if (allowOpenAI && ['gpt-5', 'gpt-5-mini', 'gpt-5-nano'].includes(name))
    return { native: 400000, output: 128000, vision: true, reasoning: true, efforts: ['minimal', 'low', 'medium', 'high'] };
  if (allowOpenAI && name === 'gpt-4.1')
    return { native: 1047576, output: 32768, vision: true, reasoning: false };
  if (allowDeepSeek && (rawName === 'deepseek-chat' || rawName === 'deepseek-reasoner'))
    return {
      native: 128000, output: rawName === 'deepseek-chat' ? 8192 : 65536,
      reasoning: rawName === 'deepseek-reasoner', tools: true, vision: false,
    };
  if (allowDeepSeek && ['deepseek-flash', 'deepseek-v4-flash', 'deepseek-v4-flash-vision-exp', 'deepseek-v4-pro'].includes(rawName))
    return {
      native: 1000000, output: 384000, reasoning: true, vision: rawName !== 'deepseek-v4-pro', tools: true,
      efforts: ['off', 'low', 'high', 'max'],
    };
  if (allowOpenAI && /^(o1|o3|o3-mini|o4-mini)$/.test(name))
    return { native: 200000, output: 100000, vision: name !== 'o3-mini', reasoning: true, efforts: ['low', 'medium', 'high'] };
  if (allowGemini) {
    const limits: ModelLimits = { native: 1048576, output: 65536, vision: true, reasoning: true };
    if (/^gemini-2\.5-[a-z0-9-]+$/.test(name))
      return {
        ...limits,
        ...(kind === 'gemini' ? { thinkingMode: 'budget' as const } : {}),
        efforts: [...(name.includes('pro') ? [] : ['off']), 'low', 'medium', 'high'],
      };
    if (/^gemini-3(\.\d+)?(-[a-z0-9-]+)?$/.test(name))
      return {
        ...limits,
        ...(kind === 'gemini' ? { thinkingMode: 'level' as const } : {}),
        efforts: [
          ...(name.includes('flash') ? ['minimal'] : []), 'low', ...(name.startsWith('gemini-3-pro') ? [] : ['medium']), 'high',
        ],
      };
  }
  if (allowAnthropic) {
    const claude = name.replace(/-(\d{8}|latest)$/, '');
    if (/^claude-(3-7-sonnet|(sonnet|opus|haiku)-4(-[015])?)$/.test(claude))
      return {
        native: 200000, output: 64000, vision: true, reasoning: true,
        ...(kind === 'anthropic' ? { thinkingMode: 'budget' as const } : {}),
        efforts: ['off', 'low', 'medium', 'high'],
      };
    if (/^claude-(sonnet|opus)-4-6$/.test(claude))
      return {
        native: 200000, output: 64000, vision: true, reasoning: true,
        ...(kind === 'anthropic' ? { thinkingMode: 'adaptive' as const } : {}),
        efforts: ['low', 'medium', 'high', ...(claude.includes('opus') ? ['max'] : [])],
      };
  }
  return undefined;
}

function vendorOverride(kind: ProviderKind, id: string): ModelLimits {
  // Match exact IDs and slash-namespace-stripped IDs. Never match proxies by arbitrary hyphen substrings.
  for (const candidate of normalizeCatalogCandidates(id)) {
    const matched = matchVendorOverride(kind, candidate);
    if (matched) return matched;
  }
  return {};
}

export function catalog(kind: ProviderKind, id: string): ModelLimits {
  const external = lookupExternalCatalog(id);
  const override = vendorOverride(kind, id);
  return { ...external, ...override };
}

export function keyOptional(kind:ProviderKind, base:string) {
  return kind === 'mock' || kind === 'ollama' ||
    (kind === 'openai-compatible' && /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?\//i.test(base.trim() + '/'));
}

export function defaultWindow(kind: ProviderKind, _base: string) {
  // Estimates only for unknown deployments. Ollama allocates KV memory for num_ctx.
  return kind === 'ollama' ? 8192 : 128_000;
}

// Reuse catalog matches (models.dev + vendor overrides), never arbitrary substring guesses.
export function inferModelDefaults(
  modelId: string,
  kind: ProviderKind = 'openai-compatible',
): Omit<ModelOption, 'id' | 'enabled'> {
  const limits = catalog(kind, modelId);
  return {
    contextWindow: limits.native ?? defaultWindow(kind, ''),
    supportsVision: limits.vision ?? false,
    supportsReasoning: limits.reasoning ?? false,
  };
}

const rankedEfforts = ['on', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];

export function allowsEffort(limits: ModelLimits | undefined, effort: string) {
  const levels = limits?.efforts;
  if (!levels || limits?.reasoning === false) return false;
  return effort === 'auto' ? rankedEfforts.some(e => levels.includes(e)) : levels.includes(effort);
}

// Pick the nearest supported level at or below the target, or the lowest available.
export function resolveAutoEffort(limits: ModelLimits | undefined, target = 'low') {
  if (!allowsEffort(limits, 'auto')) return undefined;
  const levels = rankedEfforts.filter(e => limits!.efforts!.includes(e));
  const ceiling = rankedEfforts.indexOf(target);
  return levels.filter(e => rankedEfforts.indexOf(e) <= ceiling).at(-1) ?? levels[0];
}

export function resolveCompressAt(session?: number | null, model?: number): number {
  return Math.min(99, Math.max(10, positive(session) ?? positive(model) ?? 85));
}

// Priority: user explicit contextWindow > observed server deployment > catalog native > fallback default.
// Physical deployment ceilings (`deployed`, e.g. Ollama /api/ps or vLLM max_model_len) remain hard caps.
export function constrain(m: ModelOption, kind: ProviderKind, base: string, remote: ModelLimits = {}): ModelOption {
  const known = catalog(kind, m.id);
  const limits = { ...known, ...remote };
  if (kind === 'ollama' && limits.reasoning && !limits.efforts) limits.efforts = ['off', 'on'];
  if (known.native && remote.native) limits.native = Math.min(known.native, remote.native);
  if (known.tools === false) limits.tools = false;
  if (known.reasoning === false) limits.reasoning = false;
  if (known.vision === false) limits.vision = false;
  if (known.efforts && remote.efforts) limits.efforts = known.efforts.filter(e => remote.efforts!.includes(e));
  if (limits.reasoning === false) limits.efforts = [];
  if (known.output && remote.output) limits.output = Math.min(known.output, remote.output);

  const observed = positive(limits.deployed) ?? positive(limits.native);
  const contextWindow = Math.min(
    positive(m.contextWindow) ?? observed ?? defaultWindow(kind, base),
    positive(limits.deployed) ?? Infinity,
  );
  const requested = positive(m.maxTokens);
  // Respect observed remote output ceilings and leave room for input, while allowing user override over catalog defaults.
  const maxTokens = requested && Math.min(requested, positive(remote.output) ?? Infinity, Math.max(1, contextWindow - 1));
  const supportsReasoning = limits.reasoning !== false && Boolean(m.supportsReasoning);
  // Expose standard effort tiers when the user explicitly enables reasoning on a model
  // whose provider/catalog did not advertise a fixed effort list (e.g. openai-compatible proxies).
  if (supportsReasoning && !limits.efforts?.length && kind !== 'ollama') {
    limits.efforts = ['off', 'low', 'medium', 'high'];
  }
  // Only forward supported fields from submitted or previously stored model options.
  return {
    id: m.id, displayName: m.displayName, enabled: m.enabled, origin: m.origin, missingUpstream: m.missingUpstream,
    limits, contextWindow, maxTokens,
    supportsVision: limits.vision !== false && Boolean(m.supportsVision),
    supportsReasoning,
    effort: supportsReasoning && m.effort && allowsEffort(limits, m.effort) ? m.effort : undefined,
    compressAt: resolveCompressAt(null, m.compressAt),
    taskTokens: positive(m.taskTokens),
  };
}

// Divide the usable output into quarters for low, medium and high. Even high
// leaves a full quarter visible. Never invent a capacity for an unknown model.
function legacyThinkingBudget(config: ProviderConfig, effort: string, capacity: number) {
  if (effort === 'off') return 0;
  if (!Number.isFinite(capacity)) return undefined;
  // Reserve at least a quarter and never leave only one visible token.
  const available = Math.min(Math.floor(capacity * 3 / 4), capacity - 2);
  const tier = effort === 'low' ? 1 : effort === 'medium' ? 2 : 3;
  if (config.kind === 'anthropic') {
    // Messages requires at least 1,024 thinking tokens. Omit thinking if they cannot fit.
    return available >= 1024 ? Math.max(1024, Math.floor(available * tier / 3)) : undefined;
  }
  // Gemini 2.5 thinkingBudget ranges differ by family. Pro cannot disable thinking.
  const pro = config.model.includes('2.5-pro');
  const minimum = pro ? 128 : config.model.includes('2.5-flash-lite') ? 512 : 1;
  if (available < minimum) return pro ? undefined : 0;
  const usable = Math.min(pro ? 32768 : 24576, available);
  return Math.max(minimum, Math.floor(usable * tier / 3));
}

export function applyGeneration(body: Record<string, unknown>, config: ProviderConfig, requested?: number, selected?: string, purpose?: CompletionPurpose) {
  const max = config.kind === 'anthropic'
    ? positive(requested) ?? positive(config.maxTokens) ?? Infinity
    : Math.min(positive(requested) ?? Infinity, positive(config.maxTokens) ?? Infinity);
  const modern = (config.kind === 'openai' || config.kind === 'openai-compatible') &&
    /^(?:openai\/)?(?:gpt-[5-9]|o[134](?:$|[-.]))/i.test(config.model);
  const nativeGemini = config.kind === 'gemini' && !/\/openai\/?$/.test(config.baseUrl);
  if (Number.isFinite(max)) {
    if (nativeGemini) body.generationConfig = { ...body.generationConfig as object, maxOutputTokens: max };
    else if (config.kind === 'ollama') body.options = { ...body.options as object, num_predict: max };
    else body[modern ? 'max_completion_tokens' : 'max_tokens'] = max;
  }
  if (modern) delete body.temperature;
  const known = catalog(config.kind, config.model);
  const limits = { ...known, ...config.limits };
  const fast = purpose === 'compaction' || purpose === 'distillation';
  const effort = fast
    ? ['off', 'none', 'minimal', 'low'].find(level => allowsEffort(limits, level))
    : config.effort === 'auto' ? resolveAutoEffort(limits, selected) : config.effort;
  if (!effort || !allowsEffort(limits, effort)) return;
  const mode = limits.thinkingMode;
  const capacity = Math.min(max, positive(body.max_tokens) ?? Infinity, positive(limits.output) ?? Infinity);
  if (config.kind === 'gemini') {
    if (!nativeGemini) {
      body.reasoning_effort = effort === 'off' ? 'none' : effort;
      return;
    }
    const thinkingConfig = mode === 'budget'
      ? { thinkingBudget: legacyThinkingBudget(config, effort, capacity) }
      : { thinkingLevel: effort.toUpperCase() };
    if ('thinkingBudget' in thinkingConfig && thinkingConfig.thinkingBudget === undefined) return;
    body.generationConfig = { ...body.generationConfig as object, thinkingConfig };
    return;
  }
  if (config.kind === 'ollama') {
    body.think = mode === 'level' ? effort : !['off','none'].includes(effort);
    return;
  }
  if (config.kind === 'deepseek') {
    body.thinking = { type: effort === 'off' ? 'disabled' : 'enabled' };
    if (effort !== 'off') body.reasoning_effort = effort;
  } else if (config.kind === 'openai' || config.kind === 'openai-compatible') {
    if (effort === 'off') return;
    body.reasoning_effort = effort;
    delete body.temperature;
  }
  else if (config.kind === 'anthropic') {
    if (effort === 'off') {
      body.thinking = { type: 'disabled' };
      return;
    }
    if (mode === 'budget') {
      const budget = legacyThinkingBudget(config, effort, capacity);
      if (budget) {
        body.thinking = { type: 'enabled', budget_tokens: budget };
        delete body.temperature;
      }
      return;
    }
    body.thinking = { type: 'adaptive' };
    body.output_config = { effort };
    delete body.temperature;
  }
}
