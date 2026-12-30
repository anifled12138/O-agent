import { availableParallelism } from 'node:os';
import { ProviderHttpError } from './retry-policy.js';
import { BlockList } from 'node:net';
import { catalog, positive, type ModelLimits } from '../policy.js';
import type { ProviderKind } from './types.js';

const localNetworks = new BlockList();
localNetworks.addSubnet('127.0.0.0', 8);
localNetworks.addSubnet('10.0.0.0', 8);
localNetworks.addSubnet('172.16.0.0', 12);
localNetworks.addSubnet('192.168.0.0', 16);
localNetworks.addAddress('::1', 'ipv6');
localNetworks.addSubnet('fc00::', 7, 'ipv6');
localNetworks.addSubnet('fe80::', 10, 'ipv6');

interface LMStudioModel {
  key?: string;
  id?: string;
  type?: string;
  max_context_length?: number;
  loaded_context_length?: number;
  loaded_instances?: Array<{ id: string; config?: { context_length?: number } }>;
  capabilities?: string[] | { vision?: boolean; tool_use?: boolean; trained_for_tool_use?: boolean; reasoning?: unknown };
}

async function lmStudioMetadata(base: URL, apiKey?: string, signal?: AbortSignal): Promise<LMStudioModel[]> {
  const host = base.hostname.replace(/^\[|\]$/g, '');
  if (base.port !== '1234' && host !== 'localhost' && !localNetworks.check(host, host.includes(':') ? 'ipv6' : 'ipv4')) {
    return [];
  }
  const init: RequestInit = {
    headers: apiKey ? { Authorization: 'Bearer ' + apiKey } : {},
    redirect: 'error', signal,
  };
  try {
    let response = await fetch(new URL('/api/v1/models', base), init);
    if (response.status === 404 || response.status === 405) {
      await response.body?.cancel();
      response = await fetch(new URL('/api/v0/models', base), init);
    }
    if (!response.ok) {
      await response.body?.cancel();
      return [];
    }
    const { models, data } = await response.json() as { models?: LMStudioModel[]; data?: LMStudioModel[] };
    const rows = models ?? data;
    return Array.isArray(rows) ? rows : [];
  } catch {
    signal?.throwIfAborted();
    // Auxiliary metadata is optional. Preserve the compatible endpoint's own observations.
    return [];
  }
}

type Row = Record<string, unknown>;

function modelId(row: Row) {
  const value = row.id ?? row.name ?? row.model;
  return typeof value === 'string' ? value.replace(/^models\//, '').trim() : '';
}

function modelRows(json: unknown): Row[] {
  const payload = json as { data?: unknown; models?: unknown; error?: unknown } | null;
  const rows = payload?.data ?? payload?.models;
  if (payload?.error || !Array.isArray(rows) || rows.some(row => !row || typeof row !== 'object' || !modelId(row))) {
    throw new Error('Invalid provider model list');
  }
  return rows;
}

// The running-model endpoint and per-model metadata are optional on older Ollama servers.
async function ollamaMetadata(url: string, headers: Headers, signal?: AbortSignal, model?: string): Promise<Row | undefined> {
  try {
    const response = await fetch(url, {
      headers, redirect: 'error', signal,
      ...(model && { method: 'POST', body: JSON.stringify({ model }) }),
    });
    if (!response.ok) {
      await response.body?.cancel();
      return undefined;
    }
    return await response.json() as Row;
  } catch {
    signal?.throwIfAborted();
    return undefined;
  }
}

/**
 * Queries the provider's live model-listing endpoint across OpenAI / DeepSeek /
 * OpenAI-compatible relays (with automatic /v1/models fallback), Ollama (/api/tags),
 * Anthropic (/v1/models), and Gemini (/v1beta/models).
 */
export async function fetchProviderModels(params: {
  signal?: AbortSignal;
  discovered?: Map<string, ModelLimits>;
  /** IDs reporting max_model_len, distinct from generic input token ceilings. */
  maxModelLenIds?: Set<string>;
  kind: ProviderKind;
  baseUrl: string;
  apiKey?: string;
}): Promise<string[]> {
  function observe(rows: unknown[] = []) {
    for (const row of rows) {
      if (!row || typeof row !== 'object') continue;
      const m = row as Record<string, unknown>;
      const id = modelId(m);
      if (!id) continue;
      const limits = params.discovered?.get(id) ?? {};
      if (params.kind === 'ollama' && m.model_info && typeof m.model_info === 'object') {
        const metadata = m.model_info as Record<string, unknown>;
        const native = positive(metadata[String(metadata['general.architecture']) + '.context_length'])
          ?? positive(metadata.context_length);
        if (native) limits.native = native;
      }
      const context = positive(m.max_model_len ?? m.context_length ?? m.max_input_tokens ?? m.inputTokenLimit);
      if (positive(m.max_model_len)) params.maxModelLenIds?.add(id);
      const output = positive(m.max_output_tokens ?? m.max_tokens ?? m.outputTokenLimit);
      if (context) limits.deployed = context;
      for (const [field, key] of [['supports_vision','vision'],['supports_reasoning','reasoning'],['supports_tools','tools']] as const) {
        if (typeof m[field] === 'boolean') limits[key] = m[field];
      }
      if (params.kind === 'openai-compatible' || params.kind === 'openai') {
        const efforts = m.supported_reasoning_efforts ?? m.reasoning_efforts;
        if (Array.isArray(efforts)) {
          limits.efforts = ['none','minimal','low','medium','high','xhigh'].filter(e => efforts.includes(e));
          if (limits.efforts.length) limits.reasoning ??= true;
        }
        const architecture = m.architecture as { input_modalities?: unknown } | undefined;
        const modalities = m.input_modalities ?? architecture?.input_modalities;
        if (Array.isArray(modalities)) limits.vision ??= modalities.includes('image');
        if (Array.isArray(m.supported_parameters)) limits.tools ??= m.supported_parameters.includes('tools');
      }
      if (output) limits.output = output;
      const caps = m.capabilities as {
        image_input?: { supported?: boolean };
        thinking?: { supported?: boolean; types?: { adaptive?: { supported?: boolean } } };
        effort?: Record<string, { supported?: boolean }>;
      } | undefined;
      if (typeof caps?.image_input?.supported === 'boolean') limits.vision = caps.image_input.supported;
      if (typeof caps?.thinking?.supported === 'boolean') limits.reasoning = caps.thinking.supported;
      if (params.kind === 'gemini') {
        const known = catalog(params.kind, id);
        if (typeof m.thinking === 'boolean') limits.reasoning = m.thinking;
        limits.reasoning ??= known.reasoning;
        if (limits.reasoning) {
          limits.thinkingMode = known.thinkingMode ?? (m.thinkingLevel ? 'level' : 'budget');
          limits.efforts = known.efforts ?? ['low','medium','high'];
        }
      }
      if (params.kind === 'anthropic' && caps?.thinking?.supported && !caps.thinking.types?.adaptive?.supported) {
        limits.thinkingMode = 'budget';
        limits.efforts = ['off','low','medium','high'];
      }
      if (params.kind === 'anthropic' && caps?.thinking?.types?.adaptive?.supported) {
        limits.thinkingMode = 'adaptive';
        limits.reasoning = true;
        limits.efforts = ['low','medium','high','xhigh','max'].filter(e => caps.effort?.[e]?.supported === true);
      }
      if (params.kind === 'ollama' && Array.isArray(m.capabilities)) {
        limits.vision = m.capabilities.includes('vision');
        limits.tools = m.capabilities.includes('tools');
        limits.reasoning = m.capabilities.includes('thinking');
        limits.efforts = limits.reasoning ? ['off', 'on'] : [];
        limits.thinkingMode = 'boolean';
      }
      const values = (m.thinking as { values?: unknown[] } | undefined)?.values;
      if (params.kind === 'ollama' && Array.isArray(values)) {
        const levels = ['low','medium','high'].filter(level => values.includes(level));
        limits.thinkingMode = levels.length ? 'level' : 'boolean';
        limits.reasoning = !!levels.length || values.includes(true);
        limits.efforts = levels.length ? levels : limits.reasoning ? [...(values.includes(false) ? ['off'] : []), 'on'] : [];
      }
      if (Object.keys(limits).length) params.discovered?.set(id, limits);
    }
  }
  if (params.kind === 'mock') {
    return ['mock-model-v1', 'mock-model-reasoner'];
  }
  const base = params.baseUrl.replace(/\/+$/, '').replace(/\/(chat\/completions|responses)$/, '');
  const ollamaRoot = base.replace(/\/(v1|api|api\/chat|api\/tags)$/, '');
  const headers = new Headers();
  const urls: string[] = [];
  if (params.kind === 'anthropic') {
    urls.push(base.endsWith('/models') ? base : base.endsWith('/v1') ? base + '/models' : base + '/v1/models');
    headers.set('anthropic-version', '2023-06-01');
    if (params.apiKey) headers.set('x-api-key', params.apiKey);
  } else if (params.kind === 'gemini' && !base.includes('/openai')) {
    const url = base.endsWith('/models') ? base : base.replace(/\/v1beta$/, '') + '/v1beta/models';
    urls.push(url + (params.apiKey ? '?key=' + encodeURIComponent(params.apiKey) : ''));
  } else {
    if (params.apiKey) headers.set('Authorization', 'Bearer ' + params.apiKey);
    if (params.kind === 'ollama') urls.push(ollamaRoot + '/api/tags');
    if (base.endsWith('/models')) urls.push(base);
    else {
      urls.push(base + '/models');
      if (!base.endsWith('/v1')) urls.push(base + '/v1/models');
    }
    if (params.kind !== 'ollama' && base.includes(':11434')) urls.push(ollamaRoot + '/api/tags');
  }

  let rows: Row[] | undefined;
  for (const url of urls) {
    const res = await fetch(url, { headers, signal: params.signal });
    if (res.status === 404 || res.status === 405) {
      await res.body?.cancel();
      continue;
    }
    if (!res.ok) throw await ProviderHttpError.fromResponse(res);
    // Validate the whole listing before publishing any observations to the caller.
    rows = modelRows(await res.json());
    break;
  }
  if (!rows) throw new Error('该接口未开放 /models 模型列表，请直接使用手动添加模型 ID');
  const rawIds = [...new Set(rows.map(modelId))].sort();
  observe(rows);
  if (params.kind === 'openai-compatible' && params.discovered) {
    const listed = new Set(rawIds);
    for (const m of await lmStudioMetadata(new URL(base), params.apiKey, params.signal)) {
      const key = m?.key ?? m?.id;
      if (!key) continue;
      const instances = Array.isArray(m.loaded_instances) ? m.loaded_instances.filter(Boolean) : [];
      const caps = Array.isArray(m.capabilities) ? undefined : m.capabilities;
      const tools = Array.isArray(m.capabilities) ? m.capabilities.includes('tool_use')
        : caps?.trained_for_tool_use ?? caps?.tool_use;
      for (const id of new Set([key, ...instances.map(i => i.id)])) {
        if (!listed.has(id)) continue;
        const slots = instances.filter(i => id === key || i.id === id)
          .map(i => positive(i.config?.context_length)).filter((n): n is number => !!n);
        observe([{
          id, context_length: slots.length ? Math.min(...slots) : m.loaded_context_length,
          supports_vision: m.type === 'vlm' ? true : caps?.vision, supports_tools: tools,
          supports_reasoning: typeof caps?.reasoning === 'boolean' ? caps.reasoning : caps?.reasoning ? true : undefined,
        }]);
        const native = positive(m.max_context_length);
        if (native) params.discovered.set(id, { ...params.discovered.get(id), native });
      }
    }
  }
  if (params.kind === 'ollama' && params.discovered) {
    headers.set('Content-Type', 'application/json');
    const ps = await ollamaMetadata(ollamaRoot + '/api/ps', headers, params.signal);
    const listed = new Set(rawIds);
    const running = Array.isArray(ps?.models)
      ? ps.models.filter((row: Row) => row && listed.has(modelId(row))) : [];
    observe(running);
    // Prefer running models. /show reads metadata without loading weights or generating tokens.
    const ids = new Set([...running.map(modelId), ...rawIds]);
    const pending = ids.values();
    // Share a single queue across workers bounded by the host's available CPUs.
    async function probe() {
      for (const name of pending) {
        const details = await ollamaMetadata(ollamaRoot + '/api/show', headers, params.signal, name);
        if (details) observe([{ name, capabilities: details.capabilities, model_info: details.model_info, thinking: details.thinking }]);
      }
    }
    await Promise.all(Array.from({ length: Math.min(ids.size, availableParallelism()) }, probe));
  }
  return rawIds;
}
