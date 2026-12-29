import type { Hono } from 'hono';
import { newId } from '@harness/protocol';
import {
  catalog, referencePrices, refreshPrices,
  createModelClient,
  defaultWindow,
  fetchProviderModels,
  inferModelDefaults,
  keyOptional,
  probeCapabilities,
  type ModelLimits,
  type ModelOption,
  type ProviderConfig,
} from '@harness/provider';
import type { ServerRouteContext } from './context.js';

/**
 * Provider & Model management routes (Track 3 territory).
 */
export function registerProviderRoutes(app: Hono, ctx: ServerRouteContext): void {
  const reload = () => {
    try { refreshPrices(); }
    catch (err) { console.warn('参考价格刷新失败，继续使用上次有效价格', err); }
  };
  reload();
  const timer = setInterval(reload, 24 * 60 * 60 * 1000);
  timer.unref();
  ctx.kernel.rootScope.effect('provider-prices', () => clearInterval(timer));
  app.get('/api/v2/providers/prices', c => c.json(referencePrices()));
  app.post('/api/v2/providers/prices/refresh', c => {
    try { return c.json(refreshPrices()); }
    catch { return c.json({ error: '价格表刷新失败，保留上次有效价格' }, 400); }
  });

  // 3. Providers (CRUD + Live Model Fetch + Global Enabled Model Order + Test)
  app.get('/api/v2/providers', (c) => {
    return c.json({
      providers: ctx.store.listProviders().map(({ encryptedApiKey: _hidden, ...rest }) => rest),
      modelOrder: ctx.store.getSetting<string[]>('enabled_model_order', []),
    });
  });

  app.put('/api/v2/models/order', async (c) => {
    const body = (await c.req.json()) as { order: string[] };
    if (!Array.isArray(body.order)) {
      return c.json({ error: 'order 必须是数组' }, 400);
    }
    const clean = Array.from(new Set(body.order.map((x) => String(x).trim()).filter(Boolean)));
    ctx.store.setSetting('enabled_model_order', clean);
    return c.json({ ok: true, modelOrder: clean });
  });

  app.post('/api/v2/providers/fetch-models', async (c) => {
    try {
      const body = (await c.req.json()) as {
        providerId?: string;
        kind?: ProviderConfig['kind'];
        baseUrl?: string;
        apiKey?: string;
        persist?: boolean;
      };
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
        const sameBase =
          baseUrl.trim().replace(/\/+$/, '') === existing.baseUrl.trim().replace(/\/+$/, '');
        if (!apiKey && sameBase && existing.encryptedApiKey) {
          apiKey = ctx.vault.decrypt(existing.encryptedApiKey);
        }
      }

      if (!kind || !baseUrl) {
        return c.json({ error: '请填写接口类型与 Base URL' }, 400);
      }

      const discovered = new Map<string, ModelLimits>();
      const fetchedIds = await fetchProviderModels({ kind, baseUrl, apiKey, discovered });
      const policy = (m: ModelOption) =>
        ctx.store.modelPolicy(
          kind!,
          baseUrl!,
          m,
          discovered.get(m.id),
          existing?.baseUrl === baseUrl && existing.kind === kind ? m.limits : undefined,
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
        const defaults = inferModelDefaults(id);
        const limits = { ...catalog(kind, id), ...discovered.get(id) };
        mergedOptions.push(
          policy({
            id,
            enabled: false,
            origin: 'remote',
            missingUpstream: false,
            ...defaults,
            contextWindow: defaultWindow(kind, baseUrl),
            supportsVision: limits?.vision ?? defaults.supportsVision,
            supportsReasoning: limits?.reasoning ?? defaults.supportsReasoning,
          }),
        );
      }

      // Only auto-persist to DB if caller didn't alter baseUrl/apiKey in-memory without saving
      const sameEndpoint =
        existing &&
        existing.kind === kind &&
        existing.baseUrl.replace(/\/+$/, '') === baseUrl.replace(/\/+$/, '') &&
        !body.apiKey?.trim();
      if (existing && sameEndpoint && body.persist !== false) {
        ctx.store.saveProvider({ ...existing, models: mergedOptions }, null, existing.isDefault);
      }
      return c.json({
        ok: true,
        models: fetchedIds,
        modelOptions: mergedOptions,
        persisted: Boolean(existing && sameEndpoint && body.persist !== false),
      });
    } catch (err) {
      return c.json({ ok: false, error: err instanceof Error ? err.message : String(err) }, 400);
    }
  });

  app.post('/api/v2/providers', async (c) => {
    const body = (await c.req.json()) as Partial<ProviderConfig> & {
      models?: ModelOption[];
      enabledModels?: string[];
      availableModels?: string[];
      isDefault?: boolean;
    };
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
    const id = c.req.param('id');
    const existing = ctx.store.getProvider(id);
    if (!existing) return c.json({ error: '供应商配置不存在' }, 404);

    const body = (await c.req.json()) as Partial<ProviderConfig> & {
      models?: ModelOption[];
      enabledModels?: string[];
      availableModels?: string[];
      renamedModels?: Array<{ from: string; to: string }>;
      isDefault?: boolean;
    };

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
    ctx.store.deleteProvider(c.req.param('id'));
    return c.json({ ok: true });
  });

  app.post('/api/v2/providers/test', async (c) => {
    try {
      const body = (await c.req.json()) as Partial<ProviderConfig> & { providerId?: string; probe?: boolean };
      let client;
      if (body.providerId && !body.apiKey?.trim() && !body.baseUrl?.trim()) {
        client = ctx.resolveModelClient(body.providerId, body.model);
      } else {
        const existing = body.providerId ? ctx.store.getProvider(body.providerId) : undefined;
        const kind = body.kind ?? existing?.kind;
        const baseUrl = body.baseUrl || existing?.baseUrl || 'https://api.deepseek.com/v1';
        const model = body.model?.trim() || existing?.model;
        const sameBase =
          existing &&
          baseUrl.trim().replace(/\/+$/, '') === existing.baseUrl.trim().replace(/\/+$/, '');
        const apiKey =
          body.apiKey?.trim() ||
          (sameBase && existing?.encryptedApiKey ? ctx.vault.decrypt(existing.encryptedApiKey) : undefined);
        if (!kind || !model) return c.json({ error: '请选择或填写要测试的模型名称' }, 400);
        const option = sameBase && existing?.kind === kind ? existing.models.find((m) => m.id === model) : undefined;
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
      if (body.probe === true) return c.json({ probe: await probeCapabilities(client) });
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
