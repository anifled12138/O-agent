import { useEffect, useMemo, useState } from 'react';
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
  {
    label: 'DeepSeek',
    kind: 'deepseek' as const,
    baseUrl: 'https://api.deepseek.com/v1',
    models: [
      { id: 'deepseek-chat', enabled: true, contextWindow: 128000, supportsVision: false, supportsReasoning: false },
      { id: 'deepseek-reasoner', enabled: true, contextWindow: 128000, supportsVision: false, supportsReasoning: true },
    ],
  },
  {
    label: 'OpenAI',
    kind: 'openai' as const,
    baseUrl: 'https://api.openai.com/v1',
    models: [
      { id: 'gpt-4o', enabled: true, contextWindow: 128000, supportsVision: true, supportsReasoning: false },
      { id: 'gpt-4o-mini', enabled: true, contextWindow: 128000, supportsVision: true, supportsReasoning: false },
    ],
  },
  {
    label: 'Claude',
    kind: 'anthropic' as const,
    baseUrl: 'https://api.anthropic.com',
    models: [
      { id: 'claude-3-7-sonnet-latest', enabled: true, contextWindow: 200000, supportsVision: true, supportsReasoning: true },
    ],
  },
  {
    label: 'OpenRouter',
    kind: 'openai-compatible' as const,
    baseUrl: 'https://openrouter.ai/api/v1',
    models: [],
  },
  {
    label: '自定义中转站',
    kind: 'openai-compatible' as const,
    baseUrl: 'https://api.openai.com/v1',
    models: [],
  },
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
  const [name, setName] = useState('DeepSeek');
  const [kind, setKind] = useState<ProviderItem['kind']>('deepseek');
  const [baseUrl, setBaseUrl] = useState('https://api.deepseek.com/v1');
  const [apiKey, setApiKey] = useState('');
  const [showKey, setShowKey] = useState(false);
  const [models, setModels] = useState<ModelOption[]>(QUICK_PRESETS[0].models);
  const [defaultModel, setDefaultModel] = useState('deepseek-chat');
  const [isDefaultProvider, setIsDefaultProvider] = useState(true);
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

  // Sync local form whenever selected provider changes
  useEffect(() => {
    if (isCreatingNew || !provider) {
      setName('DeepSeek');
      setKind('deepseek');
      setBaseUrl('https://api.deepseek.com/v1');
      setApiKey('');
      setShowKey(false);
      setModels(QUICK_PRESETS[0].models);
      setDefaultModel('deepseek-chat');
      setIsDefaultProvider(!provider);
      setRenamedModels([]);
      setDirty(true);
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
    setTestStates({});
  }, [provider?.id, isCreatingNew]);

  const enabledCount = useMemo(() => models.filter((m) => m.enabled).length, [models]);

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
    setModels(preset.models);
    setDefaultModel(preset.models[0]?.id ?? '');
    setDirty(true);
  }

  async function autoPersistModels(
    nextModels: ModelOption[],
    nextDefaultModel: string,
    extraRenamed: Array<{ from: string; to: string }> = [],
    successToast?: string,
  ) {
    if (isCreatingNew || !provider) {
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
      await apiFetch(`/api/v2/providers/${provider.id}`, {
        method: 'PUT',
        body: JSON.stringify({
          name: name.trim() || provider.name,
          kind,
          baseUrl: baseUrl.trim() || provider.baseUrl,
          model: primary,
          models: nextModels,
          renamedModels: [...renamedModels, ...extraRenamed],
          apiKey: apiKey.trim() || undefined,
          isDefault: isDefaultProvider,
        }),
      });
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
    const next = models.map((m) => (m.id === oldId ? updated : m));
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

  function handleAddCustomModel() {
    const id = customModelId.trim();
    if (!id) return;
    if (models.some((m) => m.id === id)) {
      onToast(`模型 "${id}" 已在列表中`, true);
      return;
    }
    const newOpt: ModelOption = {
      id,
      enabled: true,
      contextWindow: 128000,
      supportsVision: false,
      supportsReasoning: false,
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
    if (isCreatingNew && !apiKey.trim() && kind !== 'mock') {
      onToast('请先填写 API Key 再拉取模型列表', true);
      return;
    }
    setFetching(true);
    try {
      const res = await apiFetch<{ ok: boolean; models: string[]; modelOptions?: ModelOption[] }>(
        '/api/v2/providers/fetch-models',
        {
          method: 'POST',
          body: JSON.stringify({
            providerId: !isCreatingNew && provider ? provider.id : undefined,
            kind,
            baseUrl: baseUrl.trim(),
            apiKey: apiKey.trim() || undefined,
          }),
        },
      );

      // Merge remote models cleanly into current draft without losing edits
      const existingIds = new Set(models.map((m) => m.id));
      const incoming = res.modelOptions ?? res.models.map((id) => ({
        id,
        enabled: false,
        contextWindow: 128000,
        supportsVision: false,
        supportsReasoning: false,
      }));
      const additions = incoming.filter((m) => !existingIds.has(m.id));
      const merged = [...models, ...additions];
      let nextDef = defaultModel;
      if (merged.every((m) => !m.enabled) && merged.length > 0) {
        merged[0] = { ...merged[0], enabled: true };
        if (merged[1]) merged[1] = { ...merged[1], enabled: true };
        nextDef = merged[0].id;
      }
      setModels(merged);
      setDefaultModel(nextDef);
      setFilterMode('all');

      if (!isCreatingNew && provider) {
        await onSaved(provider.id);
        onToast(`已从接口拉取 ${res.models.length} 个模型（新增 ${additions.length} 个），直接拨动开关即可启用`);
      } else {
        setDirty(true);
        onToast(`成功拉取 ${res.models.length} 个模型，勾选启用后点击右上角「保存配置」`);
      }
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), true);
    } finally {
      setFetching(false);
    }
  }

  async function handleTestSingleModel(modelId: string) {
    setTestStates((prev) => ({ ...prev, [modelId]: { status: 'testing' } }));
    try {
      const res = await apiFetch<{ ok: boolean; reply: string; latencyMs: number }>('/api/v2/providers/test', {
        method: 'POST',
        body: JSON.stringify({
          providerId: !isCreatingNew && provider ? provider.id : undefined,
          name,
          kind,
          baseUrl: baseUrl.trim(),
          model: modelId,
          apiKey: apiKey.trim() || undefined,
        }),
      });
      setTestStates((prev) => ({
        ...prev,
        [modelId]: { status: 'ok', detail: `连接正常 · 耗时 ${res.latencyMs}ms · 回复 "${res.reply}"` },
      }));
    } catch (err) {
      setTestStates((prev) => ({
        ...prev,
        [modelId]: { status: 'error', detail: err instanceof Error ? err.message : String(err) },
      }));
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
    if (isCreatingNew && !apiKey.trim() && kind !== 'mock') {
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
        savedId = res.provider.id;
        onToast(`已保存 "${res.provider.name}"（启用 ${enabledList.length} 个模型）`);
      } else {
        const res = await apiFetch<{ provider: ProviderItem }>('/api/v2/providers', {
          method: 'POST',
          body: JSON.stringify(payload),
        });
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
    await apiFetch(`/api/v2/providers/${provider.id}`, { method: 'DELETE' });
    onToast(`已删除供应商 "${provider.name}"`);
    await onDeleted();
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
              <span className="text-[11px] px-2 py-0.5 rounded-full bg-amber-50 dark:bg-amber-500/15 text-amber-700 dark:text-amber-300 font-medium">
                有未保存修改
              </span>
            )}
          </div>
          <p className="text-xs text-zinc-400 mt-0.5">
            {isCreatingNew ? '填写 API 后点击拉取模型，勾选需要展示在对话框的模型' : '所有修改会在点击右侧「保存配置」后立即生效'}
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
            className={`inline-flex items-center gap-1.5 px-4 py-1.5 rounded-xl text-xs font-medium transition disabled:opacity-40 ${
              dirty
                ? 'bg-indigo-600 hover:bg-indigo-500 text-white shadow-xs'
                : 'bg-zinc-900 dark:bg-zinc-100 text-white dark:text-zinc-900 hover:opacity-90'
            }`}
          >
            {saving ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Save className="w-3.5 h-3.5" />}
            保存配置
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
              <option value="openai-compatible">通用 OpenAI 兼容 / 中转站</option>
              <option value="anthropic">Anthropic Claude</option>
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
            <label className="text-xs text-zinc-500">API Key</label>
            {!isCreatingNew && provider?.hasApiKey && (
              <span className="text-[11px] text-emerald-600 dark:text-emerald-400">
                已本地加密保存 · 留空则保持原密钥不变
              </span>
            )}
          </div>
          <div className="flex gap-2">
            <div className="relative flex-1">
              <input
                type={showKey ? 'text' : 'password'}
                value={apiKey}
                onChange={(e) => {
                  setApiKey(e.target.value);
                  setDirty(true);
                }}
                placeholder={!isCreatingNew && provider?.hasApiKey ? '••••••••••••••••••••（留空保持不变）' : 'sk-...'}
                className="w-full rounded-xl border border-zinc-200 dark:border-zinc-700 bg-zinc-50 dark:bg-zinc-950 pl-3 pr-9 py-2 text-sm font-mono"
              />
              <button
                type="button"
                onClick={() => setShowKey((v) => !v)}
                className="absolute right-2.5 top-1/2 -translate-y-1/2 text-zinc-400 hover:text-zinc-700 dark:hover:text-zinc-200"
              >
                {showKey ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
              </button>
            </div>
            <button
              type="button"
              onClick={handleFetchModels}
              disabled={fetching}
              className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl border border-zinc-200 dark:border-zinc-700 bg-zinc-50 dark:bg-zinc-800 hover:bg-zinc-100 dark:hover:bg-zinc-700 text-xs font-medium shrink-0 transition disabled:opacity-40"
            >
              {fetching ? <Loader2 className="w-3.5 h-3.5 animate-spin text-indigo-500" /> : <RefreshCw className="w-3.5 h-3.5" />}
              获取模型列表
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

          <div className="flex items-center gap-2 text-xs">
            <button
              type="button"
              onClick={handleFetchModels}
              disabled={fetching}
              className="inline-flex items-center gap-1.5 px-3 py-1 rounded-lg bg-indigo-50 dark:bg-indigo-500/15 hover:bg-indigo-100 dark:hover:bg-indigo-500/25 border border-indigo-200 dark:border-indigo-500/30 text-indigo-700 dark:text-indigo-300 font-medium transition disabled:opacity-40"
            >
              {fetching ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <RefreshCw className="w-3.5 h-3.5" />}
              从接口拉取模型
            </button>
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
              placeholder="手动添加新模型 ID（如 deepseek-v3）"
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
                ? '点击上方「获取模型列表」读取可用模型，或在右侧手动输入模型 ID。'
                : '没有匹配的模型。'}
            </div>
          ) : (
            displayedModels.map((m) => (
              <ModelRowEditor
                key={m.id}
                model={m}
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
              />
            ))
          )}
        </div>
      </div>
    </div>
  );
}
