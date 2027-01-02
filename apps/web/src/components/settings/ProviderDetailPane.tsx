import { useEffect, useMemo, useRef, useState } from 'react';
import {
  Eye,
  EyeOff,
  Loader2,
  Plus,
  RefreshCw,
  Save,
  Search,
  Trash2,
} from 'lucide-react';
import { apiFetch, type ModelOption, type ProviderItem } from '../../api';
import { ModelRowEditor } from './ModelRowEditor';

const QUICK_PRESETS = [
  { label: 'DeepSeek', kind: 'deepseek' as const, baseUrl: 'https://api.deepseek.com/v1' },
  { label: 'OpenAI', kind: 'openai' as const, baseUrl: 'https://api.openai.com/v1' },
  { label: 'Claude', kind: 'anthropic' as const, baseUrl: 'https://api.anthropic.com' },
  { label: 'Google Gemini', kind: 'gemini' as const, baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai' },
  { label: 'One-API / 中转站', kind: 'openai-compatible' as const, baseUrl: 'https://api.openai.com/v1' },
  { label:'本地 LM Studio', kind:'openai-compatible' as const, baseUrl:'http://127.0.0.1:1234/v1' },
  { label:'本地 vLLM', kind:'openai-compatible' as const, baseUrl:'http://127.0.0.1:8000/v1' },
  { label: '本地 Ollama', kind: 'ollama' as const, baseUrl: 'http://127.0.0.1:11434/v1' },
];

export function ProviderDetailPane({
  provider,
  isCreatingNew,
  onSaved,
  onDeleted,
  onToast,
}: {
  provider: ProviderItem | null;
  isCreatingNew: boolean;
  onSaved: (savedId: string) => Promise<void>;
  onDeleted: () => Promise<void>;
  onToast: (msg: string, err?: boolean) => void;
}) {
  const [name, setName] = useState('One-API / 中转站');
  const [kind, setKind] = useState<ProviderItem['kind']>('openai-compatible');
  const [baseUrl, setBaseUrl] = useState('https://api.openai.com/v1');
  const local = kind === 'ollama' || /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?\//i.test(baseUrl.trim() + '/');
  const keyRequired = kind !== 'mock' && kind !== 'ollama' && !(kind === 'openai-compatible' && local);
  const [apiKey, setApiKey] = useState('');
  const [showKey, setShowKey] = useState(false);
  const [models, setModels] = useState<ModelOption[]>([]);
  const [defaultModel, setDefaultModel] = useState('');
  const [isDefaultProvider, setIsDefaultProvider] = useState(false);
  const [renamedModels, setRenamedModels] = useState<Array<{ from: string; to: string }>>([]);
  const [dirty, setDirty] = useState(false);

  const [filterMode, setFilterMode] = useState<'all' | 'enabled'>('all');
  const [searchQuery, setSearchQuery] = useState('');
  const [customModelId, setCustomModelId] = useState('');
  const [fetching, setFetching] = useState(false);
  const [saving, setSaving] = useState(false);
  const [testStates, setTestStates] = useState<
    Record<string, { status: 'testing' | 'ok' | 'error'; detail?: string }>
  >({});

  // Guards against async race condition when user switches providers while /models fetch is in flight
  const fetchSeqRef = useRef(0);
  const contextKeyRef = useRef<string>('new');

  useEffect(() => {
    const nextCtxKey = isCreatingNew || !provider ? 'new' : provider.id;
    contextKeyRef.current = nextCtxKey;
    fetchSeqRef.current += 1;
    setFetching(false);

    if (isCreatingNew || !provider) {
      setName('DeepSeek');
      setKind('deepseek');
      setBaseUrl('https://api.deepseek.com/v1');
      setApiKey('');
      setShowKey(false);
      // Start clean with zero fake placeholder models so fetched models are never polluted!
      setModels([]);
      setDefaultModel('');
      setIsDefaultProvider(!provider);
      setRenamedModels([]);
      setDirty(true);
      setFilterMode('all');
      setSearchQuery('');
      setTestStates({});
      return;
    }

    setName(provider.name);
    setKind(provider.kind);
    setBaseUrl(provider.baseUrl);
    setApiKey('');
    setShowKey(false);
    const list: ModelOption[] =
      provider.models && provider.models.length > 0
        ? provider.models
        : (provider.enabledModels?.length ? provider.enabledModels : [provider.model]).map((id) => ({
            id,
            enabled: true,
            contextWindow: provider.contextWindow || 128000,
            supportsVision: false,
          }));
    setModels(list);
    setDefaultModel(provider.model || list.find((m) => m.enabled)?.id || list[0]?.id || '');
    setIsDefaultProvider(provider.isDefault);
    setRenamedModels([]);
    setDirty(false);
    setSearchQuery('');
    setTestStates({});
  }, [provider?.id, isCreatingNew]);

  const enabledCount = useMemo(() => models.filter((m) => m.enabled).length, [models]);
  const missingUpstreamCount = useMemo(
    () => models.filter((m) => m.missingUpstream).length,
    [models],
  );
  const endpointUnchanged = Boolean(
    !isCreatingNew &&
      provider &&
      provider.baseUrl.replace(/\/+$/, '') === baseUrl.trim().replace(/\/+$/, '') &&
      provider.kind === kind &&
      !apiKey.trim(),
  );

  const displayedModels = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return models.filter((m) => {
      if (filterMode === 'enabled' && !m.enabled) return false;
      if (!q) return true;
      return m.id.toLowerCase().includes(q) || (m.displayName ?? '').toLowerCase().includes(q);
    });
  }, [models, filterMode, searchQuery]);

  function applyPreset(preset: (typeof QUICK_PRESETS)[number]) {
    setName(preset.label);
    setKind(preset.kind);
    setBaseUrl(preset.baseUrl);
    // Keep clean model list when picking a preset for a new API
    setModels([]);
    setDefaultModel('');
    setDirty(true);
  }

  async function autoPersistModels(
    nextModels: ModelOption[],
    nextDefaultModel: string,
    extraRenamed: Array<{ from: string; to: string }> = [],
    successToast?: string,
  ) {
    if (isCreatingNew || !provider || !endpointUnchanged) {
      setDirty(true);
      return;
    }
    const enabledList = nextModels.filter((m) => m.enabled);
    if (enabledList.length === 0) {
      setDirty(true);
      return;
    }
    const primary = enabledList.some((m) => m.id === nextDefaultModel)
      ? nextDefaultModel
      : enabledList[0].id;
    try {
      const saved = await apiFetch<{ provider: ProviderItem }>(`/api/v2/providers/${provider.id}`, {
        method: 'PUT',
        body: JSON.stringify({
          name: name.trim() || provider.name,
          kind,
          baseUrl: baseUrl.trim() || provider.baseUrl,
          model: primary,
          models: nextModels,
          renamedModels: [...renamedModels, ...extraRenamed],
          isDefault: isDefaultProvider,
        }),
      });
      setModels(current => current === nextModels ? saved.provider.models : current);
      setRenamedModels([]);
      setDirty(false);
      await onSaved(provider.id);
      if (successToast) onToast(successToast);
    } catch (err) {
      setDirty(true);
      onToast(err instanceof Error ? err.message : String(err), true);
    }
  }

  function handleToggleModel(id: string) {
    const next = models.map((m) => (m.id === id ? { ...m, enabled: !m.enabled } : m));
    const enabledIds = next.filter((m) => m.enabled).map((m) => m.id);
    const nextDef = enabledIds.includes(defaultModel) ? defaultModel : enabledIds[0] ?? '';
    setModels(next);
    setDefaultModel(nextDef);
    void autoPersistModels(next, nextDef);
  }

  function handleUpdateModel(oldId: string, updated: ModelOption) {
    if (oldId !== updated.id && models.some((m) => m.id === updated.id)) {
      onToast(`模型 ID "${updated.id}" 已存在`, true);
      return;
    }
    const next = models.map((m) =>
      m.id === oldId ? { ...updated, missingUpstream: false } : m,
    );
    const nextDef = defaultModel === oldId ? updated.id : defaultModel;
    const ren = oldId !== updated.id ? [{ from: oldId, to: updated.id }] : [];
    setModels(next);
    setDefaultModel(nextDef);
    if (ren.length > 0) setRenamedModels((prev) => [...prev, ...ren]);
    void autoPersistModels(next, nextDef, ren, `已保存模型 "${updated.displayName || updated.id}" 配置`);
  }

  function handleDeleteModel(id: string) {
    const next = models.filter((m) => m.id !== id);
    const nextDef =
      defaultModel === id ? next.find((m) => m.enabled)?.id ?? next[0]?.id ?? '' : defaultModel;
    setModels(next);
    setDefaultModel(nextDef);
    void autoPersistModels(next, nextDef, [], `已移除模型 "${id}"`);
  }

  function handlePruneMissingUpstream() {
    const next = models.filter((m) => !m.missingUpstream);
    const nextDef = next.some((m) => m.id === defaultModel)
      ? defaultModel
      : next.find((m) => m.enabled)?.id ?? next[0]?.id ?? '';
    setModels(next);
    setDefaultModel(nextDef);
    void autoPersistModels(next, nextDef, [], '已清理所有接口下线的旧模型');
  }

  async function handleAddCustomModel() {
    const id = customModelId.trim();
    if (!id) return;
    if (models.some((m) => m.id === id)) {
      onToast(`模型 "${id}" 已在列表中`, true);
      return;
    }
    const ctxKey = contextKeyRef.current;
    let defaults: { contextWindow: number; supportsVision: boolean; supportsReasoning: boolean } = {
      contextWindow: local ? 8192 : 128000,
      supportsVision: false,
      supportsReasoning: false,
    };
    let limits: ModelOption['limits'] | undefined;
    try {
      const qs = new URLSearchParams({ id, kind, baseUrl: baseUrl.trim() });
      const lookedUp = await apiFetch<{
        defaults?: { contextWindow?: number; supportsVision?: boolean; supportsReasoning?: boolean };
        limits?: ModelOption['limits'];
      }>(`/api/v2/models/lookup?${qs.toString()}`);
      if (contextKeyRef.current !== ctxKey) return;
      if (lookedUp.defaults) {
        defaults = {
          contextWindow: lookedUp.defaults.contextWindow || defaults.contextWindow,
          supportsVision: Boolean(lookedUp.defaults.supportsVision),
          supportsReasoning: Boolean(lookedUp.defaults.supportsReasoning),
        };
      }
      if (lookedUp.limits && Object.keys(lookedUp.limits).length > 0) {
        limits = lookedUp.limits;
      }
    } catch {
      // Offline or lookup error: continue with safe fallback defaults.
    }
    if (contextKeyRef.current !== ctxKey) return;
    const newOpt: ModelOption = {
      id,
      enabled: true,
      ...defaults,
      limits,
      origin: 'custom',
      missingUpstream: false,
    };
    const next = [newOpt, ...models];
    const nextDef = defaultModel || id;
    setModels(next);
    setDefaultModel(nextDef);
    setCustomModelId('');
    void autoPersistModels(next, nextDef, [], `已添加并启用模型 "${id}"`);
  }

  async function handleFetchModels() {
    if (!baseUrl.trim()) {
      onToast('请先填写 Base URL', true);
      return;
    }
    if (isCreatingNew && keyRequired && !apiKey.trim()) {
      onToast('请先填写 API Key 再拉取模型列表', true);
      return;
    }

    const reqSeq = ++fetchSeqRef.current;
    const reqCtxKey = contextKeyRef.current;
    setFetching(true);

    try {
      const res = await apiFetch<{
        ok: boolean;
        models: string[];
        modelOptions?: ModelOption[];
        persisted?: boolean;
      }>('/api/v2/providers/fetch-models', {
        method: 'POST',
        body: JSON.stringify({
          providerId: !isCreatingNew && provider ? provider.id : undefined,
          kind,
          baseUrl: baseUrl.trim(),
          apiKey: apiKey.trim() || undefined,
          persist: endpointUnchanged,
        }),
      });

      // Discard stale response if user switched to another provider while request was in flight!
      if (fetchSeqRef.current !== reqSeq || contextKeyRef.current !== reqCtxKey) {
        return;
      }

      const fetchedSet = new Set(res.models);
      const refreshed = new Map(res.modelOptions?.map(m => [m.id, m.limits]));
      const refresh = (m: ModelOption) => {
        const limits = refreshed.get(m.id) ?? m.limits;
        const contextWindow = m.contextWindow || limits?.deployed || limits?.native || 128000;
        return {
          ...m,
          limits,
          contextWindow,
          maxTokens: m.maxTokens != null ? Math.min(m.maxTokens, limits?.output ?? Infinity, contextWindow - 1) : undefined,
          supportsVision: limits?.vision === false ? false : m.supportsVision,
          supportsReasoning: limits?.reasoning === false ? false : m.supportsReasoning,
        };
      };
      let merged: ModelOption[];
      if (isCreatingNew) {
        // For new provider: replace cleanly with actual remote models (keep any manually added custom models)
        const customs = models.filter((m) => m.origin === 'custom').map(refresh);
        const customIds = new Set(customs.map((c) => c.id));
        const remoteOpts = (res.modelOptions ?? []).filter((m) => !customIds.has(m.id));
        merged = [...customs, ...remoteOpts];
      } else {
        // For existing provider: keep existing settings, flag vanished remote models, append new ones
        const updatedExisting = models.map((m) => ({
          ...refresh(m),
          missingUpstream: m.origin === 'remote' && !fetchedSet.has(m.id),
        }));
        const existingIds = new Set(updatedExisting.map((m) => m.id));
        const incoming = (res.modelOptions ?? []).filter((m) => !existingIds.has(m.id));
        merged = [...updatedExisting, ...incoming];
      }

      let nextDef = defaultModel;
      if (merged.every((m) => !m.enabled) && merged.length > 0) {
        merged[0] = { ...merged[0], enabled: true };
        if (merged[1]) merged[1] = { ...merged[1], enabled: true };
        nextDef = merged[0].id;
      }

      setModels(merged);
      setDefaultModel(nextDef);
      setFilterMode('all');

      if (res.persisted && provider) {
        await onSaved(provider.id);
        onToast(`已从接口拉取 ${res.models.length} 个模型，直接拨动开关即可启用`);
      } else {
        setDirty(true);
        onToast(`成功拉取 ${res.models.length} 个模型，勾选启用后请点击右上角「保存配置」`);
      }
    } catch (err) {
      if (fetchSeqRef.current === reqSeq && contextKeyRef.current === reqCtxKey) {
        onToast(err instanceof Error ? err.message : String(err), true);
      }
    } finally {
      if (fetchSeqRef.current === reqSeq && contextKeyRef.current === reqCtxKey) {
        setFetching(false);
      }
    }
  }

  async function handleTestSingleModel(
    modelId: string,
    options?: boolean | { probe?: boolean; probeVision?: boolean; apply?: boolean },
  ) {
    const opts = typeof options === 'boolean' ? { probe: options } : (options ?? {});
    const probe = Boolean(opts.probe);
    const probeVision = Boolean(opts.probeVision);
    const apply = Boolean(opts.apply);
    setTestStates((prev) => ({ ...prev, [modelId]: { status: 'testing' } }));
    try {
      const res = await apiFetch<{
        reply?: string;
        latencyMs?: number;
        applied?: boolean;
        provider?: ProviderItem;
        probe?: {
          toolCall: boolean;
          reasoningReturned: boolean;
          visionSupported?: boolean;
          promptCacheObserved?: boolean;
          cachedPromptTokens?: number;
          truncated: boolean;
          latencyMs?: number;
        };
      }>('/api/v2/providers/test', {
        method: 'POST',
        body: JSON.stringify({
          providerId: !isCreatingNew && provider ? provider.id : undefined,
          name,
          kind,
          baseUrl: baseUrl.trim(),
          model: modelId,
          probe,
          probeVision,
          apply,
          apiKey: apiKey.trim() || undefined,
        }),
      });
      if (res.applied && res.provider) {
        setModels(res.provider.models);
        await onSaved(res.provider.id);
      }
      const p = res.probe;
      const probeParts = p
        ? [
            '工具调用: ' + (p.toolCall ? '已验证' : '未确认'),
            '推理: ' + (p.reasoningReturned ? '已返回' : '未观察到'),
            ...(p.visionSupported !== undefined ? ['视觉: ' + (p.visionSupported ? '支持' : '不支持')] : []),
            ...(p.promptCacheObserved ? [`缓存命中: ${p.cachedPromptTokens ?? 0} tok`] : []),
            ...(p.truncated ? ['响应被截断'] : []),
            ...(res.applied ? ['已同步保存'] : ['未确认不代表不支持']),
          ]
        : [];
      setTestStates((prev) => ({
        ...prev,
        [modelId]: {
          status: 'ok',
          detail: p
            ? probeParts.join(' | ')
            : `连接正常 (${res.latencyMs ?? 0}ms) 回复 "${res.reply ?? ''}"`,
        },
      }));
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      setTestStates((prev) => ({
        ...prev,
        [modelId]: { status: 'error', detail },
      }));
      onToast(detail, true);
    }
  }

  async function handleSave() {
    const enabledList = models.filter((m) => m.enabled);
    if (!name.trim()) {
      onToast('请填写供应商名称', true);
      return;
    }
    if (enabledList.length === 0) {
      onToast('请至少启用 1 个模型，再保存配置', true);
      return;
    }
    if (isCreatingNew && keyRequired && !apiKey.trim()) {
      onToast('新建供应商必须填写 API Key', true);
      return;
    }

    setSaving(true);
    try {
      const primary = enabledList.some((m) => m.id === defaultModel)
        ? defaultModel
        : enabledList[0].id;
      const payload = {
        name: name.trim(),
        kind,
        baseUrl: baseUrl.trim(),
        model: primary,
        models,
        renamedModels,
        apiKey: apiKey.trim() || undefined,
        isDefault: isDefaultProvider,
      };

      let savedId: string;
      if (!isCreatingNew && provider) {
        const res = await apiFetch<{ provider: ProviderItem }>(`/api/v2/providers/${provider.id}`, {
          method: 'PUT',
          body: JSON.stringify(payload),
        });
        setModels(res.provider.models);
        savedId = res.provider.id;
        onToast(`已保存 "${res.provider.name}"（启用 ${enabledList.length} 个模型）`);
      } else {
        const res = await apiFetch<{ provider: ProviderItem }>('/api/v2/providers', {
          method: 'POST',
          body: JSON.stringify(payload),
        });
        setModels(res.provider.models);
        savedId = res.provider.id;
        onToast(`已新增 "${res.provider.name}"（启用 ${enabledList.length} 个模型）`);
      }
      setApiKey('');
      setRenamedModels([]);
      setDirty(false);
      await onSaved(savedId);
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), true);
    } finally {
      setSaving(false);
    }
  }

  async function handleDeleteProvider() {
    if (!provider || isCreatingNew) return;
    try {
      await apiFetch(`/api/v2/providers/${provider.id}`, { method: 'DELETE' });
      onToast(`已删除供应商 "${provider.name}"`);
      await onDeleted();
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), true);
    }
  }

  return (
    <div className="flex-1 min-w-0 space-y-4">
      {/* Top Action Header */}
      <div className="rounded-2xl border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 px-5 py-3.5 flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            <h2 className="text-sm font-semibold text-zinc-900 dark:text-zinc-100 truncate">
              {isCreatingNew ? '新建模型供应商' : name}
            </h2>
            {dirty && (
              <span className="text-[11px] px-2 py-0.5 rounded-full bg-amber-500/12 text-amber-700 dark:text-amber-300 font-medium">
                未保存
              </span>
            )}
          </div>
          <p className="text-xs text-zinc-400 mt-0.5">
            {isCreatingNew
              ? '填写地址与密钥后拉取模型并保存'
              : '模型开关自动保存，修改地址或密钥后请保存'}
          </p>
        </div>

        <div className="flex items-center gap-2 shrink-0">
          {!isCreatingNew && provider && (
            <button
              type="button"
              onClick={handleDeleteProvider}
              className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-xl text-xs text-zinc-500 hover:text-rose-600 hover:bg-rose-50 dark:hover:bg-rose-950/30 transition"
            >
              <Trash2 className="w-3.5 h-3.5" />
              删除
            </button>
          )}
          <button
            type="button"
            onClick={handleSave}
            disabled={saving || enabledCount === 0}
            className="inline-flex items-center gap-1.5 px-4 py-1.5 rounded-xl text-xs font-medium transition disabled:opacity-40 bg-zinc-900 hover:bg-zinc-800 dark:bg-zinc-100 dark:hover:bg-zinc-200 text-white dark:text-zinc-900 shadow-xs"
          >
            {saving ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Save className="w-3.5 h-3.5" />}
            保存
          </button>
        </div>
      </div>

      {/* Section 1: Connection Settings */}
      <div className="rounded-2xl border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 p-5 space-y-4">
        {isCreatingNew && (
          <div className="flex flex-wrap gap-1.5">
            {QUICK_PRESETS.map((p) => (
              <button
                key={p.label}
                type="button"
                onClick={() => applyPreset(p)}
                className={`px-3 py-1 rounded-full text-xs border transition ${
                  name === p.label
                    ? 'border-zinc-900 bg-zinc-900 text-white dark:border-zinc-100 dark:bg-zinc-100 dark:text-zinc-900'
                    : 'border-zinc-200 dark:border-zinc-700 text-zinc-600 dark:text-zinc-300 hover:bg-zinc-100 dark:hover:bg-zinc-800'
                }`}
              >
                {p.label}
              </button>
            ))}
          </div>
        )}

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <div>
            <label className="block text-xs text-zinc-500 mb-1">供应商名称</label>
            <input
              value={name}
              onChange={(e) => {
                setName(e.target.value);
                setDirty(true);
              }}
              className="w-full rounded-xl border border-zinc-200 dark:border-zinc-700 bg-zinc-50 dark:bg-zinc-950 px-3 py-2 text-sm"
            />
          </div>
          <div>
            <label className="block text-xs text-zinc-500 mb-1">接口协议</label>
            <select
              value={kind}
              onChange={(e) => {
                setKind(e.target.value as ProviderItem['kind']);
                setDirty(true);
              }}
              className="w-full rounded-xl border border-zinc-200 dark:border-zinc-700 bg-zinc-50 dark:bg-zinc-950 px-3 py-2 text-sm"
            >
              <option value="deepseek">DeepSeek (OpenAI 兼容)</option>
              <option value="openai">OpenAI 官方</option>
              <option value="openai-compatible">通用 OpenAI 兼容 / One-API 中转站</option>
              <option value="anthropic">Anthropic Claude</option>
              <option value="gemini">Google Gemini</option>
              <option value="ollama">本地 Ollama（免 Key）</option>
            </select>
          </div>
        </div>

        <div>
          <label className="block text-xs text-zinc-500 mb-1">API 地址 (Base URL)</label>
          <input
            value={baseUrl}
            onChange={(e) => {
              setBaseUrl(e.target.value);
              setDirty(true);
            }}
            placeholder="https://api.deepseek.com/v1"
            className="w-full rounded-xl border border-zinc-200 dark:border-zinc-700 bg-zinc-50 dark:bg-zinc-950 px-3 py-2 text-sm font-mono"
          />
        </div>

        <div>
          <div className="flex items-center justify-between mb-1">
            <label className="text-xs text-zinc-500">
              API Key {!keyRequired ? '（可留空）' : ''}
            </label>
            {!isCreatingNew && provider?.hasApiKey && (
              <span className="text-[11px] text-emerald-600 dark:text-emerald-400">
                已本地加密保存 / 留空则保持原密钥不变
              </span>
            )}
          </div>
          <div className="relative">
            <input
              type={showKey ? 'text' : 'password'}
              value={apiKey}
              onChange={(e) => {
                setApiKey(e.target.value);
                setDirty(true);
              }}
              placeholder={
                !keyRequired
                  ? '本地服务未启用鉴权时可留空'
                  : !isCreatingNew && provider?.hasApiKey
                    ? '••••••••••••••••••••（留空保持不变）'
                    : 'sk-...'
              }
              className="w-full rounded-xl border border-zinc-200 dark:border-zinc-700 bg-zinc-50 dark:bg-zinc-950 pl-3 pr-9 py-2 text-sm font-mono"
            />
            <button data-oa-tip="" aria-label={showKey ? '隐藏密钥' : '显示密钥'}
              type="button"
              onClick={() => setShowKey((v) => !v)}
              className="absolute right-2.5 top-1/2 -translate-y-1/2 text-zinc-400 hover:text-zinc-700 dark:hover:text-zinc-200"
            >
              {showKey ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
            </button>
          </div>
        </div>

        <label className="inline-flex items-center gap-2 text-xs text-zinc-600 dark:text-zinc-400 cursor-pointer pt-0.5">
          <input
            type="checkbox"
            checked={isDefaultProvider}
            onChange={(e) => {
              setIsDefaultProvider(e.target.checked);
              setDirty(true);
            }}
            className="rounded accent-zinc-900 dark:accent-zinc-100"
          />
          设为全局默认供应商
        </label>
      </div>

      {/* Section 2: Per-Model Management */}
      <div className="rounded-2xl border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 p-5 space-y-3.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-1 bg-zinc-100 dark:bg-zinc-800/80 p-0.5 rounded-lg text-xs">
            <button
              type="button"
              onClick={() => setFilterMode('all')}
              className={`px-2.5 py-1 rounded-md font-medium transition ${
                filterMode === 'all'
                  ? 'bg-white dark:bg-zinc-900 text-zinc-900 dark:text-zinc-100 shadow-2xs'
                  : 'text-zinc-500 hover:text-zinc-800 dark:hover:text-zinc-200'
              }`}
            >
              全部模型 ({models.length})
            </button>
            <button
              type="button"
              onClick={() => setFilterMode('enabled')}
              className={`px-2.5 py-1 rounded-md font-medium transition ${
                filterMode === 'enabled'
                  ? 'bg-white dark:bg-zinc-900 text-zinc-900 dark:text-zinc-100 shadow-2xs'
                  : 'text-zinc-500 hover:text-zinc-800 dark:hover:text-zinc-200'
              }`}
            >
              已在对话框展示 ({enabledCount})
            </button>
          </div>

          <div className="flex items-center gap-2 text-xs flex-wrap">
            <button
              type="button"
              onClick={handleFetchModels}
              disabled={fetching}
              className="inline-flex items-center gap-1.5 px-3 py-1 rounded-lg bg-zinc-100 dark:bg-zinc-800 hover:bg-zinc-200/80 dark:hover:bg-zinc-700 border border-zinc-200 dark:border-zinc-700 text-zinc-800 dark:text-zinc-100 font-medium transition disabled:opacity-40"
            >
              {fetching ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <RefreshCw className="w-3.5 h-3.5" />}
              拉取模型
            </button>
            {missingUpstreamCount > 0 && (
              <button
                type="button"
                onClick={handlePruneMissingUpstream}
                className="text-rose-600 dark:text-rose-400 hover:underline"
              >
                清理已下线 ({missingUpstreamCount})
              </button>
            )}
            <button
              type="button"
              onClick={() => {
                const next = models.map((m) => ({ ...m, enabled: true }));
                const nextDef = defaultModel || next[0]?.id || '';
                setModels(next);
                setDefaultModel(nextDef);
                void autoPersistModels(next, nextDef);
              }}
              className="text-zinc-600 dark:text-zinc-300 hover:underline"
            >
              全选
            </button>
            <span className="text-zinc-300 dark:text-zinc-700">|</span>
            <button
              type="button"
              onClick={() => {
                setModels((prev) => prev.map((m) => ({ ...m, enabled: false })));
                setDefaultModel('');
                setDirty(true);
              }}
              className="text-zinc-400 hover:underline"
            >
              清空
            </button>
          </div>
        </div>

        {/* Search + Manual Add */}
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
          <div className="relative">
            <Search className="w-3.5 h-3.5 text-zinc-400 absolute left-3 top-1/2 -translate-y-1/2" />
            <input
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="搜索模型名称..."
              className="w-full rounded-xl border border-zinc-200 dark:border-zinc-800 bg-zinc-50 dark:bg-zinc-950 pl-8 pr-3 py-1.5 text-xs"
            />
          </div>
          <div className="flex gap-1.5">
            <input
              value={customModelId}
              onChange={(e) => setCustomModelId(e.target.value)}
              onKeyDown={(e) => e.key === 'Enter' && (e.preventDefault(), handleAddCustomModel())}
              placeholder="手动添加模型 ID（如 deepseek-v4）"
              className="flex-1 rounded-xl border border-zinc-200 dark:border-zinc-800 bg-zinc-50 dark:bg-zinc-950 px-3 py-1.5 text-xs font-mono"
            />
            <button
              type="button"
              onClick={handleAddCustomModel}
              disabled={!customModelId.trim()}
              className="inline-flex items-center gap-1 px-3 py-1.5 rounded-xl border border-zinc-200 dark:border-zinc-700 bg-white dark:bg-zinc-900 hover:bg-zinc-100 dark:hover:bg-zinc-800 text-xs disabled:opacity-40 shrink-0"
            >
              <Plus className="w-3.5 h-3.5" />
              添加
            </button>
          </div>
        </div>

        {/* Model List */}
        <div className="space-y-1.5 max-h-[420px] overflow-y-auto pr-0.5">
          {displayedModels.length === 0 ? (
            <div className="text-xs text-zinc-400 text-center py-8">
              {models.length === 0
                ? '点击上方「从接口拉取模型」读取该 API 可用模型，或直接手动输入模型 ID。'
                : '没有匹配的模型。'}
            </div>
          ) : (
            displayedModels.map((m) => (
              <ModelRowEditor
                key={m.id}
                model={m}
                local={local}
                isDefault={defaultModel === m.id}
                suggestions={models.map((x) => x.id)}
                testState={testStates[m.id]}
                onToggleEnabled={() => handleToggleModel(m.id)}
                onSetDefault={() => {
                  setDefaultModel(m.id);
                  void autoPersistModels(models, m.id, [], `已将 "${m.displayName || m.id}" 设为默认模型`);
                }}
                onUpdate={handleUpdateModel}
                onDelete={() => handleDeleteModel(m.id)}
                onTest={() => void handleTestSingleModel(m.id)}
                onProbe={(opts) => void handleTestSingleModel(m.id, { probe: true, ...opts })}
              />
            ))
          )}
        </div>
      </div>
    </div>
  );
}
