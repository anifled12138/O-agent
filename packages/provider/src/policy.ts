import type { ModelOption, ProviderConfig, ProviderKind } from './client.js';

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

export function catalog(kind: ProviderKind, id: string): ModelLimits {
  // Match vendor IDs and families from the start of the ID. Never match proxies by substring.
  const name = id.replace(/-\d{4}-\d{2}-\d{2}$/, '');
  if (kind === 'openai' && ['gpt-5.1','gpt-5.2','gpt-5.4'].includes(name))
    return { native: name === 'gpt-5.4' ? 1050000 : 400000, output:128000, vision:true, reasoning:true,
      efforts: ['none','low','medium','high', ...(name === 'gpt-5.1' ? [] : ['xhigh'])] };
  if (kind === 'openai' && name === 'gpt-4o')
    return { native:128000, output:16384, vision:true, reasoning:false };
  if (kind === 'openai' && ['gpt-5','gpt-5-mini','gpt-5-nano'].includes(name))
    return { native: 400000, output: 128000, vision: true, reasoning: true, efforts: ['minimal','low','medium','high'] };
  if (kind === 'openai' && name === 'gpt-4.1')
    return { native: 1047576, output: 32768, vision: true, reasoning: false };
  if (kind === 'deepseek' && (id === 'deepseek-chat' || id === 'deepseek-reasoner'))
    return { native: 128000, output: id === 'deepseek-chat' ? 8192 : 65536,
      reasoning: id === 'deepseek-reasoner', tools: true, vision: false };
  if (kind === 'deepseek' && ['deepseek-flash','deepseek-v4-flash','deepseek-v4-flash-vision-exp','deepseek-v4-pro'].includes(id))
    return { native: 1000000, output: 384000, reasoning: true, vision:id !== 'deepseek-v4-pro', tools:true, efforts: ['off','low','high','max'] };
  if (kind === 'openai' && /^(o1|o3|o3-mini|o4-mini)$/.test(name))
    return { reasoning: true, efforts: ['low','medium','high'] };
  if (kind === 'gemini') {
    const limits = { native: 1048576, output: 65536, vision: true, reasoning: true };
    if (/^gemini-2\.5-[a-z0-9-]+$/.test(name))
      return { ...limits, thinkingMode: 'budget', efforts: [...(name.includes('pro') ? [] : ['off']), 'low','medium','high'] };
    if (/^gemini-3(\.\d+)?(-[a-z0-9-]+)?$/.test(name))
      return { ...limits, thinkingMode: 'level', efforts: [
        ...(name.includes('flash') ? ['minimal'] : []), 'low', ...(name.startsWith('gemini-3-pro') ? [] : ['medium']), 'high',
      ] };
  }
  if (kind === 'anthropic') {
    const claude = name.replace(/-(\d{8}|latest)$/, '');
    if (/^claude-(3-7-sonnet|(sonnet|opus|haiku)-4(-[015])?)$/.test(claude))
      return { reasoning: true, thinkingMode: 'budget', efforts: ['off','low','medium','high'] };
    if (/^claude-(sonnet|opus)-4-6$/.test(claude))
      return { native: 200000, output: 64000, vision: true, reasoning: true, thinkingMode: 'adaptive',
        efforts: ['low','medium','high', ...(claude.includes('opus') ? ['max'] : [])] };
  }
  return {};
}

export function keyOptional(kind:ProviderKind, base:string) {
  return kind === 'mock' || kind === 'ollama' ||
    (kind === 'openai-compatible' && /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?\//i.test(base.trim() + '/'));
}

export function defaultWindow(kind: ProviderKind, base: string) {
  return kind === 'ollama' || /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])[:/]/i.test(base + '/') ? 8192 : 65536;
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
  return Math.min(90, Math.max(50, positive(session) ?? positive(model) ?? 75));
}

// Only server observations and the built-in catalog determine ceilings. Never trust submitted limits.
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
  const contextWindow = Math.min(positive(m.contextWindow) ?? defaultWindow(kind, base),
    limits.native ?? Infinity, limits.deployed ?? Infinity);
  const maxTokens = Math.min(positive(m.maxTokens) ?? Math.min(8192, Math.floor(contextWindow / 4)),
    limits.output ?? Infinity, Math.max(1, contextWindow - 1));
  const supportsReasoning = limits.reasoning !== false && Boolean(m.supportsReasoning);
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

export function applyGeneration(body: Record<string, unknown>, config: ProviderConfig, requested?: number, selected?: string) {
  const max = Math.min(positive(requested) ?? Infinity, positive(config.maxTokens) ?? Infinity);
  const modern = config.kind === 'openai' && /^(gpt-[5-9]|o[134])/.test(config.model);
  const nativeGemini = config.kind === 'gemini' && !/\/openai\/?$/.test(config.baseUrl);
  if (Number.isFinite(max)) {
    if (nativeGemini) body.generationConfig = { ...body.generationConfig as object, maxOutputTokens: max };
    else if (config.kind === 'ollama') body.options = { ...body.options as object, num_predict: max };
    else body[modern ? 'max_completion_tokens' : 'max_tokens'] = max;
  }
  if (modern) delete body.temperature;
  const effort = config.effort === 'auto' ? resolveAutoEffort(config.limits, selected) : config.effort;
  if (!effort || !allowsEffort(config.limits, effort)) return;
  const mode = config.limits?.thinkingMode ?? catalog(config.kind, config.model).thinkingMode;
  const budget = effort === 'low' ? 1024 : effort === 'medium' ? 4096 : 8192;
  if (config.kind === 'gemini') {
    if (!nativeGemini) {
      body.reasoning_effort = effort === 'off' ? 'none' : effort;
      return;
    }
    const thinkingConfig = mode === 'budget'
      ? { thinkingBudget: effort === 'off' ? 0 : Math.min(budget, Math.max(1, max - 1)) }
      : { thinkingLevel: effort.toUpperCase() };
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
    body.reasoning_effort = effort;
    delete body.temperature;
  }
  else if (config.kind === 'anthropic') {
    if (effort === 'off') {
      body.thinking = { type: 'disabled' };
      return;
    }
    if (mode === 'budget') {
      const available = Math.min(max, positive(body.max_tokens) ?? Infinity) - 1;
      if (available >= 1024) {
        body.thinking = { type: 'enabled', budget_tokens: Math.min(budget, available) };
        delete body.temperature;
      }
      return;
    }
    body.thinking = { type: 'adaptive' };
    body.output_config = { effort };
    delete body.temperature;
  }
}
