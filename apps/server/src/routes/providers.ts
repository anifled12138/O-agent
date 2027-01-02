import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { Context, Hono } from 'hono';
import { newId } from '@harness/protocol';
import {
  catalog,
  createModelClient,
  defaultWindow,
  fetchProviderModels,
  getCatalogMetadata,
  inferModelDefaults,
  keyOptional,
  probeCapabilities,
  refreshModelCatalog,
  type ModelLimits,
  type ModelOption,
  type ProviderConfig,
} from '@harness/provider';
import type { ServerRouteContext } from './context.js';
import type { StoredProvider } from '../store.js';
import { providerApiKey } from '../store-providers.js';

type ProviderWrite = Partial<ProviderConfig> & {
  models?: ModelOption[];
  enabledModels?: string[];
  availableModels?: string[];
  isDefault?: boolean;
};

async function readJsonObject<T extends object>(c: Context): Promise<T | Response> {
  const value = await c.req.json<unknown>().catch(() => null);
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return c.json({ error: '需要 JSON 对象' }, 400);
  }
  return value as T;
}

const providerKinds: Record<ProviderConfig['kind'], true> = {
  deepseek: true, openai: true, anthropic: true, ollama: true,
  gemini: true, 'openai-compatible': true, mock: true,
};

function isProviderKind(value: unknown): value is ProviderConfig['kind'] {
  return typeof value === 'string' && Object.hasOwn(providerKinds, value);
}

function validateProviderWrite(body: ProviderWrite, kind: ProviderConfig['kind'] | undefined) {
  if (!isProviderKind(kind)) return '无效的供应商类型';
  if (body.baseUrl !== undefined) {
    const error = 'Base URL 必须是有效的 HTTP 或 HTTPS 地址';
    if (typeof body.baseUrl !== 'string') return error;
    try {
      const url = new URL(body.baseUrl.trim());
      // The in-process mock adapter uses mock:// URLs in existing server fixtures.
      const mockEndpoint = kind === 'mock' && url.protocol === 'mock:' && url.hostname;
      if (!mockEndpoint && url.protocol !== 'http:' && url.protocol !== 'https:') return error;
    } catch {
      return error;
    }
  }
  if (body.contextWindow !== undefined &&
      (!Number.isSafeInteger(body.contextWindow) || body.contextWindow < 1)) {
    return 'contextWindow 必须是正安全整数';
  }
}

function matchesEndpoint(provider: StoredProvider, kind: ProviderConfig['kind'], baseUrl: string) {
  return provider.kind === kind && provider.baseUrl.trim().replace(/\/+$/, '') === baseUrl.trim().replace(/\/+$/, '');
}

function applyProbe(ctx: ServerRouteContext, provider: StoredProvider, option: ModelOption,
  probe: Awaited<ReturnType<typeof probeCapabilities>>) {
  const { kind, baseUrl } = provider;
  const limits = {
    ...option.limits, tools: probe.toolCall,
    ...(probe.reasoningReturned ? { reasoning: true } : {}),
    ...(probe.visionSupported !== undefined ? { vision: probe.visionSupported } : {}),
  };
  try {
    return ctx.store.withSessionWrite(() => {
      const updated = ctx.store.modelPolicy(kind, baseUrl, {
        ...option,
        supportsReasoning: probe.reasoningReturned || option.supportsReasoning,
        supportsVision: probe.visionSupported ?? option.supportsVision,
      }, limits);
      const models = provider.models.map(m => m.id === option.id ? updated : m);
      ctx.store.saveProvider({ ...provider, models }, null);
      const saved = ctx.store.getProvider(provider.id);
      const verified = saved?.models.find(m => m.id === option.id);
      if (!saved || verified?.limits?.tools !== probe.toolCall ||
          (probe.reasoningReturned && !verified.supportsReasoning) ||
          (probe.visionSupported !== undefined &&
            (verified.supportsVision !== probe.visionSupported || verified.limits.vision !== probe.visionSupported))) {
        throw new Error('模型能力回读不一致');
      }
      const { encryptedApiKey: _hidden, ...publicProvider } = saved;
      return publicProvider;
    });
  } catch (error) {
    // The SQLite savepoint rolls back the write. Restore the in-memory observations as well.
    ctx.store.modelPolicy(kind, baseUrl, option, option.limits ?? {});
    throw error;
  }
}

/**
 * Provider & Model management routes (Track 3 territory).
 */
export function registerProviderRoutes(app: Hono, ctx: ServerRouteContext): void {
  // 3. Providers (CRUD + Live Model Fetch + Global Enabled Model Order + Test)
  app.get('/api/v2/providers', (c) => {
    return c.json({
      providers: ctx.store.listProviders().map(({ encryptedApiKey: _hidden, ...rest }) => rest),
      modelOrder: ctx.store.getSetting<string[]>('enabled_model_order', []),
    });
  });

  app.get('/api/v2/models/lookup', (c) => {
    const id = c.req.query('id')?.trim();
    if (!id) return c.json({ error: '请提供模型 id' }, 400);
    const kindParam = c.req.query('kind')?.trim();
    const kind: ProviderConfig['kind'] =
      kindParam && isProviderKind(kindParam) ? kindParam : 'openai-compatible';
    const baseUrl = c.req.query('baseUrl')?.trim() ?? '';
    const limits = catalog(kind, id);
    const defaults = inferModelDefaults(id, kind);
    return c.json({
      id,
      kind,
      defaults: {
        ...defaults,
        contextWindow: limits.native ?? defaultWindow(kind, baseUrl),
      },
      limits,
      catalog: getCatalogMetadata(),
    });
  });

  app.post('/api/v2/models/catalog/refresh', async (c) => {
    try {
      const cacheFilePath =
        ctx.config.dataDir !== ':memory:'
          ? path.join(ctx.config.dataDir, 'model-catalog-cache.json')
          : undefined;
      const meta = await refreshModelCatalog({ cacheFilePath });
      return c.json({ ok: true, catalog: meta });
    } catch (err) {
      return c.json(
        {
          ok: false,
          error: err instanceof Error ? err.message : String(err),
          catalog: getCatalogMetadata(),
        },
        502,
      );
    }
  });

  app.put('/api/v2/models/order', async (c) => {
    const body = await readJsonObject<{ order?: unknown }>(c);
    if (body instanceof Response) return body;
    if (!Array.isArray(body.order)) {
      return c.json({ error: 'order 必须是数组' }, 400);
    }
    const clean = Array.from(new Set(body.order.map((x) => String(x).trim()).filter(Boolean)));
    ctx.store.setSetting('enabled_model_order', clean);
    return c.json({ ok: true, modelOrder: clean });
  });

  app.post('/api/v2/providers/fetch-models', async (c) => {
    try {
      const body = await readJsonObject<{
        providerId?: string;
        kind?: ProviderConfig['kind'];
        baseUrl?: string;
        apiKey?: string;
        persist?: boolean;
      }>(c);
      if (body instanceof Response) return body;
      if (body.kind !== undefined && !isProviderKind(body.kind)) {
        return c.json({ ok: false, error: '无效的供应商类型' }, 400);
      }
      let kind = body.kind;
      let baseUrl = body.baseUrl;
      let apiKey = body.apiKey?.trim();

      const existing = body.providerId ? ctx.store.getProvider(body.providerId) : undefined;
      if (body.providerId && !existing) {
        return c.json({ error: '供应商配置不存在' }, 404);
      }
      if (existing) {
        kind = kind ?? existing.kind;
        baseUrl = baseUrl || existing.baseUrl;
        // Only attach stored secret when baseUrl matches the saved provider endpoint (prevents key exfiltration)
        if (!apiKey && matchesEndpoint(existing, kind, baseUrl) && existing.encryptedApiKey) {
          apiKey = providerApiKey(existing, ctx.vault);
        }
      }

      if (!kind || !baseUrl) {
        return c.json({ error: '请填写接口类型与 Base URL' }, 400);
      }

      const discovered = new Map<string, ModelLimits>();
      const maxModelLenIds = new Set<string>();
      const fetchedIds = await fetchProviderModels({ kind, baseUrl, apiKey, discovered, maxModelLenIds });
      const sameEndpoint = existing && matchesEndpoint(existing, kind, baseUrl);
      const persist = Boolean(sameEndpoint && !body.apiKey?.trim() && body.persist !== false);
      if (existing && persist && !isDeepStrictEqual(existing, ctx.store.getProvider(existing.id))) {
        return c.json({ error: '供应商配置已变更，请重新拉取模型列表' }, 409);
      }
      const policy = (m: ModelOption) =>
        ctx.store.modelPolicy(
          kind!,
          baseUrl!,
          m,
          discovered.get(m.id),
          sameEndpoint ? m.limits : undefined,
        );
      const fetchedSet = new Set(fetchedIds);

      // Merge newly discovered models without overwriting user customizations,
      // and accurately flag previously-remote models that disappeared upstream!
      const mergedOptions: ModelOption[] = [];
      const seen = new Set<string>();
      for (const m of existing?.models ?? []) {
        const isMissing = m.origin === 'remote' && !fetchedSet.has(m.id);
        mergedOptions.push(policy({ ...m, missingUpstream: isMissing }));
        seen.add(m.id);
      }
      for (const id of fetchedIds) {
        if (seen.has(id)) continue;
        seen.add(id);
        const defaults = inferModelDefaults(id, kind);
        const limits = { ...catalog(kind, id), ...discovered.get(id) };
        mergedOptions.push(
          policy({
            id,
            enabled: false,
            origin: 'remote',
            missingUpstream: false,
            ...defaults,
            contextWindow: limits.deployed ?? limits.native ?? defaultWindow(kind, baseUrl),
            supportsVision: limits?.vision ?? defaults.supportsVision,
            supportsReasoning: limits?.reasoning ?? defaults.supportsReasoning,
          }),
        );
      }

      if (existing && persist) {
        ctx.store.withSessionWrite(() => {
          ctx.store.saveProvider({ ...existing, models: mergedOptions }, null);
          const saved = ctx.store.getProvider(existing.id);
          if (!saved || mergedOptions.some((m, i) => saved.models[i]?.id !== m.id ||
              saved.models[i].contextWindow !== m.contextWindow)) {
            throw new Error('模型列表回读不一致');
          }
        });
      }
      return c.json({
        ok: true,
        models: fetchedIds,
        modelOptions: mergedOptions,
        persisted: persist,
      });
    } catch (err) {
      return c.json({ ok: false, error: err instanceof Error ? err.message : String(err) }, 400);
    }
  });

  app.post('/api/v2/providers', async (c) => {
    const body = await readJsonObject<ProviderWrite>(c);
    if (body instanceof Response) return body;
    const error = validateProviderWrite(body, body.kind);
    if (error) return c.json({ error }, 400);
    const enabledFromList = body.models?.filter((m) => m.enabled).map((m) => m.id.trim()).filter(Boolean) ?? [];
    const enabledModels = Array.from(
      new Set(
        (enabledFromList.length > 0 ? enabledFromList : body.enabledModels ?? [])
          .map((m) => m.trim())
          .filter(Boolean),
      ),
    );
    const primaryModel = body.model?.trim() || enabledModels[0] || '';
    if (!body.name?.trim() || !body.kind || !primaryModel) {
      return c.json({ error: '请填写名称、类型，并至少勾选或输入一个模型' }, 400);
    }
    const id = body.id ?? newId('prov');
    const existing = ctx.store.getProvider(id);
    if (!existing && !keyOptional(body.kind, body.baseUrl ?? '') && !body.apiKey?.trim()) {
      return c.json({ error: '新建供应商需要填写 API Key' }, 400);
    }

    const finalEnabled = enabledModels.length > 0 ? enabledModels : [primaryModel];
    const cfg = {
      id,
      name: body.name.trim(),
      kind: body.kind,
      baseUrl: (body.baseUrl ?? 'https://api.deepseek.com/v1').trim(),
      model: finalEnabled.includes(primaryModel) ? primaryModel : finalEnabled[0],
      models: body.models,
      enabledModels: finalEnabled,
      availableModels: Array.from(
        new Set([...(body.availableModels ?? []), ...finalEnabled].map((m) => m.trim()).filter(Boolean)),
      ),
      contextWindow: body.contextWindow ?? 128000,
    };
    const enc = body.apiKey?.trim() ? ctx.vault.encrypt(body.apiKey.trim()) : null;
    ctx.store.saveProvider(cfg, enc, body.isDefault ?? !existing);
    const saved = ctx.store.getProvider(id);
    if (!saved) return c.json({ error: '保存失败' }, 500);
    const { encryptedApiKey: _hidden, ...publicProvider } = saved;
    return c.json({ ok: true, provider: publicProvider });
  });

  app.put('/api/v2/providers/:id', async (c) => {
    const body = await readJsonObject<ProviderWrite & {
      renamedModels?: Array<{ from: string; to: string }>;
    }>(c);
    if (body instanceof Response) return body;
    const id = c.req.param('id');
    const existing = ctx.store.getProvider(id);
    if (!existing) return c.json({ error: '供应商配置不存在' }, 404);

    const error = validateProviderWrite(body, body.kind === undefined ? existing.kind : body.kind);
    if (error) return c.json({ error }, 400);

    const nextModels = body.models && body.models.length > 0 ? body.models : undefined;
    const enabledModels = nextModels
      ? nextModels.filter((m) => m.enabled).map((m) => m.id.trim()).filter(Boolean)
      : Array.from(
          new Set((body.enabledModels ?? existing.enabledModels).map((m) => m.trim()).filter(Boolean)),
        );
    const requestedModel = body.model?.trim() || existing.model;
    const finalEnabled = enabledModels.length > 0 ? enabledModels : [requestedModel].filter(Boolean);
    if (finalEnabled.length === 0) {
      return c.json({ error: '至少保留一个已启用的模型' }, 400);
    }
    const primaryModel = finalEnabled.includes(requestedModel) ? requestedModel : finalEnabled[0];

    const cfg = {
      id,
      name: body.name?.trim() || existing.name,
      kind: body.kind ?? existing.kind,
      baseUrl: body.baseUrl?.trim() || existing.baseUrl,
      model: primaryModel,
      models: nextModels,
      enabledModels: finalEnabled,
      availableModels: Array.from(
        new Set([...(body.availableModels ?? existing.availableModels), ...finalEnabled].filter(Boolean)),
      ),
      contextWindow: body.contextWindow ?? existing.contextWindow,
    };
    const enc = body.apiKey?.trim() ? ctx.vault.encrypt(body.apiKey.trim()) : null;
    ctx.store.saveProvider(cfg, enc, Boolean(body.isDefault));

    for (const ren of body.renamedModels ?? []) {
      if (ren.from && ren.to && ren.from !== ren.to) {
        ctx.store.renameSessionModel(id, ren.from, ren.to);
      }
    }

    const saved = ctx.store.getProvider(id)!;
    const { encryptedApiKey: _hidden, ...publicProvider } = saved;
    return c.json({ ok: true, provider: publicProvider });
  });

  app.delete('/api/v2/providers/:id', (c) => {
    const id = c.req.param('id');
    ctx.store.deleteProvider(id);
    if (ctx.store.getProvider(id)) return c.json({ error: '删除供应商校验失败' }, 500);
    return c.json({ ok: true });
  });

  // probe sends a synthetic tool request, probeVision adds a PNG. Only apply writes verified findings.
  app.post('/api/v2/providers/test', async (c) => {
    try {
      const body = await readJsonObject<Partial<ProviderConfig> & {
        providerId?: string; probe?: boolean; probeVision?: boolean; apply?: boolean; streamProbe?: boolean;
      }>(c);
      if (body instanceof Response) return body;
      if (body.kind !== undefined && !isProviderKind(body.kind)) {
        return c.json({ ok: false, error: '无效的供应商类型' }, 400);
      }
      const existing = body.providerId ? ctx.store.getProvider(body.providerId) : undefined;
      if (body.providerId && !existing) return c.json({ error: '供应商配置不存在' }, 404);
      let client;
      if (existing && (!body.kind || body.kind === existing.kind) && !body.apiKey?.trim() && !body.baseUrl?.trim()) {
        client = ctx.resolveModelClient(body.providerId, body.model, body.effort);
      } else {
        const kind = body.kind ?? existing?.kind;
        const baseUrl = body.baseUrl?.trim() || existing?.baseUrl || 'https://api.deepseek.com/v1';
        const model = body.model?.trim() || existing?.model;
        if (!kind || !model) return c.json({ error: '请选择或填写要测试的模型名称' }, 400);
        const sameBase = existing && matchesEndpoint(existing, kind, baseUrl);
        const apiKey =
          body.apiKey?.trim() ||
          (sameBase ? providerApiKey(existing, ctx.vault) : undefined);
        const option = sameBase ? existing.models.find((m) => m.id === model) : undefined;
        client = createModelClient({
          id: 'test_conn',
          name: body.name ?? existing?.name ?? 'Test',
          kind,
          baseUrl,
          model,
          apiKey,
          contextWindow: option?.contextWindow ?? defaultWindow(kind, baseUrl),
          limits: option?.limits,
          effort: option?.effort,
          maxTokens: option?.maxTokens,
        });
      }
      if (body.probe === true) {
        const stream = client.streamComplete?.bind(client);
        if (body.streamProbe && !stream) return c.json({ error: '该模型不支持流式测试' }, 400);
        const probe = await probeCapabilities(body.streamProbe && stream ? {
          config: client.config, complete: input => stream({ ...input, maxTokens: 512 }, {}),
        } : client, { probeVision: Boolean(body.probeVision), signal: c.req.raw.signal });
        if (body.apply !== true) return c.json({ probe });
        // Recheck after both network calls. Never overwrite edits made while the probe was in flight.
        const { model, kind, baseUrl, apiKey } = client.config;
        const option = existing?.models.find(m => m.id === model);
        if (probe.truncated || !existing || !option || !matchesEndpoint(existing, kind, baseUrl) ||
            !isDeepStrictEqual(existing, ctx.store.getProvider(existing.id)) ||
            (body.apiKey?.trim() && (!existing.encryptedApiKey || apiKey !== providerApiKey(existing, ctx.vault)))) {
          return c.json({ probe, applied: false });
        }
        const provider = applyProbe(ctx, existing, option, probe);
        return c.json({ probe, applied: true, provider });
      }
      const res = await client.complete({
        messages: [{ role: 'user', content: 'Reply with OK only.' }],
        maxTokens: 16,
      });
      return c.json({
        ok: true,
        reply: res.content.trim(),
        model: res.model,
        latencyMs: res.latencyMs,
      });
    } catch (err) {
      return c.json({ ok: false, error: err instanceof Error ? err.message : String(err) }, 400);
    }
  });
}
