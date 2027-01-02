import type { DatabaseSync } from 'node:sqlite';
import { computeDigest } from '@harness/protocol';
import {
  constrain, inferModelDefaults,
  type ModelLimits, type ModelOption, type ProviderConfig, type SecretVault,
} from '@harness/provider';

export type ProviderInput = ProviderConfig & {
  models?: ModelOption[];
  enabledModels?: string[];
  availableModels?: string[];
};

export interface StoredProvider extends ProviderConfig {
  models: ModelOption[];
  enabledModels: string[];
  availableModels: string[];
  hasApiKey: boolean;
  isDefault: boolean;
  encryptedApiKey?: string;
}

// Keep the persisted representation encrypted. Only resolve a key for a selected client.
export function providerApiKey(provider: StoredProvider, vault: SecretVault): string | undefined {
  return provider.encryptedApiKey ? vault.decrypt(provider.encryptedApiKey) : undefined;
}

export class ProvidersStore {
  constructor(private readonly db: DatabaseSync) {}

  private readonly pendingLimits = new Map<string, ModelLimits>();

  modelPolicy(kind: ProviderConfig['kind'], base: string, model: ModelOption, observed?: ModelLimits, prior?: ModelLimits) {
    const key = computeDigest([kind, base.trim().replace(/\/+$/, ''), model.id]);
    if (observed) {
      if (this.pendingLimits.size >= 4096) this.pendingLimits.delete(this.pendingLimits.keys().next().value!);
      this.pendingLimits.set(key, observed);
    }
    return constrain(model, kind, base, { ...prior, ...this.pendingLimits.get(key) });
  }

  saveProvider(
    cfg: ProviderInput,
    encryptedApiKey: string | null,
    isDefault = false,
  ): void {
    if (isDefault) {
      this.db.exec('UPDATE providers SET is_default = 0');
    }

    // Build normalized canonical ModelOption[]
    let normalizedModels: ModelOption[] = [];
    if (cfg.models && cfg.models.length > 0) {
      const seen = new Set<string>();
      for (const m of cfg.models) {
        const id = m.id.trim();
        if (!id || seen.has(id)) continue;
        seen.add(id);

        normalizedModels.push({
          id,
          displayName: m.displayName?.trim() || undefined,
          enabled: Boolean(m.enabled),
          contextWindow: m.contextWindow,
          maxTokens: m.maxTokens,
          effort: m.effort,
          compressAt: m.compressAt,
          taskTokens: m.taskTokens,
          supportsVision: Boolean(m.supportsVision),
          supportsReasoning: Boolean(m.supportsReasoning),
          origin: m.origin ?? 'custom',
          missingUpstream: Boolean(m.missingUpstream),
        });
      }
    } else {
      const enabledSet = new Set(
        (cfg.enabledModels && cfg.enabledModels.length > 0 ? cfg.enabledModels : [cfg.model])
          .map((s) => s.trim())
          .filter(Boolean),
      );
      const allIds = Array.from(
        new Set([...(cfg.availableModels ?? []), ...enabledSet].map((s) => s.trim()).filter(Boolean)),
      );
      normalizedModels = allIds.map((id) => {
        const defaults = inferModelDefaults(id, cfg.kind);
        return {
          id,
          enabled: enabledSet.has(id),
          ...defaults,
          contextWindow: cfg.contextWindow || defaults.contextWindow,
        };
      });
    }

    const previous = this.getProvider(cfg.id);
    const trusted = previous?.kind === cfg.kind && previous.baseUrl === cfg.baseUrl
      ? new Map(previous.models.map(m => [m.id, m.limits])) : undefined;
    normalizedModels = normalizedModels.map(m => this.modelPolicy(cfg.kind, cfg.baseUrl,
      cfg.models?.length ? m : { ...m, contextWindow: cfg.contextWindow || m.contextWindow },
      undefined, trusted?.get(m.id)));
    const enabledIds = normalizedModels.filter((m) => m.enabled).map((m) => m.id);
    if (enabledIds.length === 0 && normalizedModels.length > 0) {
      normalizedModels[0].enabled = true;
      enabledIds.push(normalizedModels[0].id);
    }
    const availableIds = normalizedModels.map((m) => m.id);
    const defaultModel =
      (cfg.model && enabledIds.includes(cfg.model) ? cfg.model : enabledIds[0]) ||
      availableIds[0] ||
      '';

    this.db
      .prepare(
        `INSERT INTO providers (id, name, kind, base_url, model, models_json, enabled_models_json, available_models_json, encrypted_api_key, context_window, is_default, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           name = excluded.name,
           kind = excluded.kind,
           base_url = excluded.base_url,
           model = excluded.model,
           models_json = excluded.models_json,
           enabled_models_json = excluded.enabled_models_json,
           available_models_json = excluded.available_models_json,
           encrypted_api_key = COALESCE(excluded.encrypted_api_key, providers.encrypted_api_key),
           context_window = excluded.context_window,
           is_default = CASE WHEN excluded.is_default = 1 THEN 1 ELSE providers.is_default END,
           updated_at = excluded.updated_at`,
      )
      .run(
        cfg.id,
        cfg.name,
        cfg.kind,
        cfg.baseUrl,
        defaultModel,
        JSON.stringify(normalizedModels),
        JSON.stringify(enabledIds),
        JSON.stringify(availableIds),
        encryptedApiKey,
        normalizedModels.find(m => m.id === defaultModel)?.contextWindow ?? cfg.contextWindow,
        isDefault ? 1 : 0,
        new Date().toISOString(),
      );
  }

  renameSessionModel(providerId: string, oldModelId: string, newModelId: string): void {
    this.db
      .prepare('UPDATE sessions SET model = ? WHERE provider_id = ? AND model = ?')
      .run(newModelId, providerId, oldModelId);
  }

  getProvider(id: string): StoredProvider | undefined {
    const row = this.db.prepare('SELECT * FROM providers WHERE id = ?').get(id) as
      | Record<string, unknown>
      | undefined;
    return row ? this.mapProvider(row) : undefined;
  }

  deleteProvider(id: string): void {
    const target = this.getProvider(id);
    this.db.prepare('DELETE FROM providers WHERE id = ?').run(id);
    if (target?.isDefault) {
      const next = this.listProviders()[0];
      if (next) {
        this.db.prepare('UPDATE providers SET is_default = 1 WHERE id = ?').run(next.id);
      }
    }
  }

  listProviders(): StoredProvider[] {
    const rows = this.db.prepare('SELECT * FROM providers ORDER BY is_default DESC, updated_at DESC').all() as Array<
      Record<string, unknown>
    >;
    return rows.map((r) => this.mapProvider(r));
  }

  private mapProvider(r: Record<string, unknown>): StoredProvider {
    const model = String(r.model);
    let models: ModelOption[] = [];
    try {
      const parsed = JSON.parse(String(r.models_json || '[]')) as ModelOption[];
      if (Array.isArray(parsed) && parsed.length > 0) {
        models = parsed;
      }
    } catch {
      models = [];
    }

    if (models.length === 0) {
      let enabled: string[] = [];
      let available: string[] = [];
      try {
        enabled = JSON.parse(String(r.enabled_models_json || '[]')) as string[];
      } catch {
        enabled = [];
      }
      try {
        available = JSON.parse(String(r.available_models_json || '[]')) as string[];
      } catch {
        available = [];
      }
      if (enabled.length === 0 && model) enabled = [model];
      const allIds = Array.from(new Set([...enabled, ...available].filter(Boolean)));
      const enabledSet = new Set(enabled);
      models = allIds.map((id) => ({
        id,
        enabled: enabledSet.has(id),
        ...inferModelDefaults(id, String(r.kind) as ProviderConfig['kind']),
      }));
    }

    models = models.map(m => constrain(m, String(r.kind) as ProviderConfig['kind'], String(r.base_url), m.limits));
    const enabledModels = models.filter((m) => m.enabled).map((m) => m.id);
    const availableModels = models.map((m) => m.id);

    return {
      id: String(r.id),
      name: String(r.name),
      kind: String(r.kind) as ProviderConfig['kind'],
      baseUrl: String(r.base_url),
      model: model || enabledModels[0] || availableModels[0] || '',
      models,
      enabledModels: enabledModels.length > 0 ? enabledModels : model ? [model] : [],
      availableModels,
      contextWindow: models.find(m => m.id === model)?.contextWindow ?? Number(r.context_window),
      hasApiKey: Boolean(r.encrypted_api_key),
      isDefault: Number(r.is_default) === 1,
      encryptedApiKey: r.encrypted_api_key ? String(r.encrypted_api_key) : undefined,
    };
  }
}
