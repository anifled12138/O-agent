import { useMemo, useState } from 'react';
import {
  KeyRound,
  CheckCircle2,
  Trash2,
  Cloud,
  Laptop,
  Copy,
  Check,
  Loader2,
  RefreshCw,
  Pencil,
  Plus,
  Search,
  Star,
  X,
} from 'lucide-react';
import { apiFetch, type ProviderItem, type RuntimeNodeInfo } from '../api';

const PRESETS = [
  { label: 'DeepSeek', kind: 'deepseek' as const, baseUrl: 'https://api.deepseek.com/v1', models: ['deepseek-chat', 'deepseek-reasoner'] },
  { label: 'OpenAI', kind: 'openai' as const, baseUrl: 'https://api.openai.com/v1', models: ['gpt-4o', 'gpt-4o-mini'] },
  { label: 'Claude', kind: 'anthropic' as const, baseUrl: 'https://api.anthropic.com', models: ['claude-3-7-sonnet-latest'] },
  { label: 'OpenRouter', kind: 'openai-compatible' as const, baseUrl: 'https://openrouter.ai/api/v1', models: [] },
  { label: '自定义中转站', kind: 'openai-compatible' as const, baseUrl: 'https://api.openai.com/v1', models: [] },
];

export function SettingsPage({
  providers,
  nodes,
  onRefresh,
  onToast,
}: {
  providers: ProviderItem[];
  nodes: RuntimeNodeInfo[];
  onRefresh: () => Promise<void>;
  onToast: (msg: string, err?: boolean) => void;
}) {
  const [editingId, setEditingId] = useState<string | null>(null);
  const [name, setName] = useState('DeepSeek');
  const [kind, setKind] = useState<ProviderItem['kind']>('deepseek');
  const [baseUrl, setBaseUrl] = useState('https://api.deepseek.com/v1');
  const [apiKey, setApiKey] = useState('');
  const [availableModels, setAvailableModels] = useState<string[]>(['deepseek-chat', 'deepseek-reasoner']);
  const [enabledModels, setEnabledModels] = useState<string[]>(['deepseek-chat']);
  const [defaultModel, setDefaultModel] = useState<string>('deepseek-chat');
  const [customModelInput, setCustomModelInput] = useState('');
  const [searchQuery, setSearchQuery] = useState('');
  const [setAsDefaultProvider, setSetAsDefaultProvider] = useState(true);

  const [fetching, setFetching] = useState(false);
  const [testing, setTesting] = useState(false);
  const [saving, setSaving] = useState(false);
  const [copied, setCopied] = useState(false);

  const wsUrl = `${window.location.protocol === 'https:' ? 'wss' : 'ws'}://${window.location.host}/ws/node`;
  const pairCmd = `HARNESS_CLOUD_WS=${wsUrl} npm --workspace @harness/local-daemon run dev`;

  const filteredModels = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    const all = Array.from(new Set([...enabledModels, ...availableModels]));
    return q ? all.filter((m) => m.toLowerCase().includes(q)) : all;
  }, [availableModels, enabledModels, searchQuery]);

  function resetToNew() {
    setEditingId(null);
    setName('DeepSeek');
    setKind('deepseek');
    setBaseUrl('https://api.deepseek.com/v1');
    setApiKey('');
    setAvailableModels(['deepseek-chat', 'deepseek-reasoner']);
    setEnabledModels(['deepseek-chat']);
    setDefaultModel('deepseek-chat');
    setSearchQuery('');
    setSetAsDefaultProvider(providers.length === 0);
  }

  function applyPreset(p: (typeof PRESETS)[number]) {
    setEditingId(null);
    setName(p.label);
    setKind(p.kind);
    setBaseUrl(p.baseUrl);
    setAvailableModels(p.models);
    setEnabledModels(p.models.slice(0, 1));
    setDefaultModel(p.models[0] ?? '');
  }

  function startEdit(p: ProviderItem) {
    setEditingId(p.id);
    setName(p.name);
    setKind(p.kind);
    setBaseUrl(p.baseUrl);
    setApiKey('');
    const enabled = p.enabledModels.length > 0 ? p.enabledModels : [p.model];
    const avail = Array.from(new Set([...(p.availableModels ?? []), ...enabled]));
    setAvailableModels(avail);
    setEnabledModels(enabled);
    setDefaultModel(p.model || enabled[0] || '');
    setSearchQuery('');
    setSetAsDefaultProvider(p.isDefault);
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }

  function toggleModel(modelId: string) {
    setEnabledModels((prev) => {
      if (prev.includes(modelId)) {
        const next = prev.filter((m) => m !== modelId);
        if (defaultModel === modelId) {
          setDefaultModel(next[0] ?? '');
        }
        return next;
      }
      const next = [...prev, modelId];
      if (!defaultModel) setDefaultModel(modelId);
      return next;
    });
  }

  function addCustomModel() {
    const m = customModelInput.trim();
    if (!m) return;
    setAvailableModels((prev) => (prev.includes(m) ? prev : [m, ...prev]));
    setEnabledModels((prev) => (prev.includes(m) ? prev : [...prev, m]));
    if (!defaultModel) setDefaultModel(m);
    setCustomModelInput('');
  }

  function removeModelFromList(modelId: string) {
    setAvailableModels((prev) => prev.filter((m) => m !== modelId));
    setEnabledModels((prev) => {
      const next = prev.filter((m) => m !== modelId);
      if (defaultModel === modelId) setDefaultModel(next[0] ?? '');
      return next;
    });
  }

  async function handleFetchModels() {
    if (!baseUrl.trim()) {
      onToast('请先填写 API 地址 (Base URL)', true);
      return;
    }
    if (!editingId && !apiKey.trim() && kind !== 'mock') {
      onToast('请先填入 API Key 再拉取模型列表', true);
      return;
    }
    setFetching(true);
    try {
      const res = await apiFetch<{ ok: boolean; models: string[] }>('/api/v2/providers/fetch-models', {
        method: 'POST',
        body: JSON.stringify({
          providerId: editingId ?? undefined,
          kind,
          baseUrl: baseUrl.trim(),
          apiKey: apiKey.trim() || undefined,
        }),
      });
      const mergedAvail = Array.from(new Set([...res.models, ...enabledModels]));
      setAvailableModels(mergedAvail);
      // If user hasn't chosen any models yet, preselect up to 3 common ones
      if (enabledModels.length === 0 && res.models.length > 0) {
        const initial = res.models.slice(0, 3);
        setEnabledModels(initial);
        setDefaultModel(initial[0]);
      }
      onToast(`成功读取 ${res.models.length} 个可用模型，请勾选要在对话框中展示的模型`);
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), true);
    } finally {
      setFetching(false);
    }
  }

  async function handleTest() {
    const testModel = defaultModel || enabledModels[0];
    if (!testModel) {
      onToast('请先勾选或添加一个要测试的模型', true);
      return;
    }
    setTesting(true);
    try {
      const res = await apiFetch<{ ok: boolean; reply: string; latencyMs: number }>('/api/v2/providers/test', {
        method: 'POST',
        body: JSON.stringify({
          providerId: editingId ?? undefined,
          name,
          kind,
          baseUrl: baseUrl.trim(),
          model: testModel,
          apiKey: apiKey.trim() || undefined,
        }),
      });
      onToast(`模型 ${testModel} 连接成功！响应 "${res.reply}"，耗时 ${res.latencyMs}ms`);
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), true);
    } finally {
      setTesting(false);
    }
  }

  async function handleSave() {
    if (!name.trim() || enabledModels.length === 0) {
      onToast('请填写名称，并至少勾选 1 个要在对话框使用的模型', true);
      return;
    }
    if (!editingId && !apiKey.trim() && kind !== 'mock') {
      onToast('新建供应商请填写 API Key', true);
      return;
    }
    setSaving(true);
    try {
      const primary = enabledModels.includes(defaultModel) ? defaultModel : enabledModels[0];
      const payload = {
        name: name.trim(),
        kind,
        baseUrl: baseUrl.trim(),
        model: primary,
        enabledModels,
        availableModels,
        apiKey: apiKey.trim() || undefined,
        isDefault: setAsDefaultProvider,
      };
      if (editingId) {
        await apiFetch(`/api/v2/providers/${editingId}`, {
          method: 'PUT',
          body: JSON.stringify(payload),
        });
        onToast(`已更新 "${name.trim()}"（共启用 ${enabledModels.length} 个模型）`);
      } else {
        await apiFetch('/api/v2/providers', {
          method: 'POST',
          body: JSON.stringify(payload),
        });
        onToast(`已保存 "${name.trim()}"（共启用 ${enabledModels.length} 个模型）`);
      }
      resetToNew();
      await onRefresh();
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), true);
    } finally {
      setSaving(false);
    }
  }

  async function handleDelete(id: string) {
    await apiFetch(`/api/v2/providers/${id}`, { method: 'DELETE' });
    if (editingId === id) resetToNew();
    await onRefresh();
    onToast('已删除该供应商配置');
  }

  return (
    <div className="max-w-3xl mx-auto px-6 py-8 space-y-8">
      <div>
        <h1 className="text-xl font-semibold text-zinc-900 dark:text-zinc-100">设置与设备</h1>
        <p className="text-sm text-zinc-500 dark:text-zinc-400 mt-1">
          填写 API 后可一键拉取全部模型，自由勾选在对话框中展示哪些模型，并随时修改已有供应商的模型列表。
        </p>
      </div>

      {/* Add / Edit Provider Form */}
      <section className="rounded-2xl border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 p-6 space-y-4">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2 text-sm font-semibold text-zinc-900 dark:text-zinc-100">
            <KeyRound className="w-4 h-4 text-indigo-500" />
            {editingId ? `编辑已配置的 API：${name}` : '添加大模型 API'}
          </div>
          {editingId && (
            <button
              type="button"
              onClick={resetToNew}
              className="inline-flex items-center gap-1 text-xs text-zinc-500 hover:text-zinc-900 dark:hover:text-zinc-100"
            >
              <X className="w-3.5 h-3.5" />
              取消编辑
            </button>
          )}
        </div>

        {!editingId && (
          <div className="flex flex-wrap gap-2">
            {PRESETS.map((p) => (
              <button
                key={p.label}
                type="button"
                onClick={() => applyPreset(p)}
                className={`px-3 py-1.5 rounded-full text-xs border transition ${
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
              onChange={(e) => setName(e.target.value)}
              className="w-full rounded-xl border border-zinc-200 dark:border-zinc-700 bg-zinc-50 dark:bg-zinc-950 px-3 py-2 text-sm"
            />
          </div>
          <div>
            <label className="block text-xs text-zinc-500 mb-1">协议类型</label>
            <select
              value={kind}
              onChange={(e) => setKind(e.target.value as ProviderItem['kind'])}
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
            onChange={(e) => setBaseUrl(e.target.value)}
            placeholder="https://api.deepseek.com/v1"
            className="w-full rounded-xl border border-zinc-200 dark:border-zinc-700 bg-zinc-50 dark:bg-zinc-950 px-3 py-2 text-sm font-mono"
          />
        </div>

        <div>
          <label className="block text-xs text-zinc-500 mb-1">API Key（本地 AES-256-GCM 加密存储）</label>
          <div className="flex gap-2">
            <input
              type="password"
              value={apiKey}
              onChange={(e) => setApiKey(e.target.value)}
              placeholder={editingId ? '已加密保存，留空则保持原密钥不变' : 'sk-...'}
              className="flex-1 rounded-xl border border-zinc-200 dark:border-zinc-700 bg-zinc-50 dark:bg-zinc-950 px-3 py-2 text-sm font-mono"
            />
            <button
              type="button"
              onClick={handleFetchModels}
              disabled={fetching}
              className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-indigo-600 hover:bg-indigo-500 text-white text-xs font-medium disabled:opacity-40 shrink-0 transition"
            >
              {fetching ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <RefreshCw className="w-3.5 h-3.5" />}
              获取模型列表
            </button>
          </div>
        </div>

        {/* Model Selection & Management Box */}
        <div className="rounded-xl border border-zinc-200 dark:border-zinc-800 bg-zinc-50/70 dark:bg-zinc-950/70 p-4 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <div className="text-xs font-semibold text-zinc-800 dark:text-zinc-200">
                选择在对话框中展示的模型（已勾选 {enabledModels.length} / {Array.from(new Set([...enabledModels, ...availableModels])).length}）
              </div>
              <div className="text-[11px] text-zinc-400">勾选的模型会出现在聊天输入框下拉菜单中，点星标设为该供应商默认模型</div>
            </div>
            {availableModels.length > 0 && (
              <div className="flex items-center gap-2 text-[11px]">
                <button
                  type="button"
                  onClick={() => {
                    const all = Array.from(new Set([...enabledModels, ...availableModels]));
                    setEnabledModels(all);
                    if (!defaultModel && all[0]) setDefaultModel(all[0]);
                  }}
                  className="text-indigo-600 dark:text-indigo-400 hover:underline"
                >
                  全选
                </button>
                <span className="text-zinc-300 dark:text-zinc-700">|</span>
                <button
                  type="button"
                  onClick={() => {
                    setEnabledModels([]);
                    setDefaultModel('');
                  }}
                  className="text-zinc-500 hover:underline"
                >
                  清空
                </button>
              </div>
            )}
          </div>

          {/* Search & Manual Add Row */}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
            <div className="relative">
              <Search className="w-3.5 h-3.5 text-zinc-400 absolute left-3 top-1/2 -translate-y-1/2" />
              <input
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="筛选拉取到的模型..."
                className="w-full rounded-lg border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 pl-8 pr-3 py-1.5 text-xs"
              />
            </div>
            <div className="flex gap-1.5">
              <input
                value={customModelInput}
                onChange={(e) => setCustomModelInput(e.target.value)}
                onKeyDown={(e) => e.key === 'Enter' && (e.preventDefault(), addCustomModel())}
                placeholder="手动输入/新增模型 ID..."
                className="flex-1 rounded-lg border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 px-2.5 py-1.5 text-xs font-mono"
              />
              <button
                type="button"
                onClick={addCustomModel}
                disabled={!customModelInput.trim()}
                className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg border border-zinc-200 dark:border-zinc-700 bg-white dark:bg-zinc-900 text-xs hover:bg-zinc-100 dark:hover:bg-zinc-800 disabled:opacity-40"
              >
                <Plus className="w-3.5 h-3.5" />
                添加
              </button>
            </div>
          </div>

          {/* Selectable Model List */}
          <div className="max-h-52 overflow-y-auto space-y-1 pr-1">
            {filteredModels.length === 0 ? (
              <div className="text-xs text-zinc-400 text-center py-6">
                点击上方「获取模型列表」读取接口模型，或直接手动输入模型名添加。
              </div>
            ) : (
              filteredModels.map((m) => {
                const checked = enabledModels.includes(m);
                const isDef = defaultModel === m;
                return (
                  <div
                    key={m}
                    className={`flex items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-xs border transition ${
                      checked
                        ? 'bg-white dark:bg-zinc-900 border-indigo-200 dark:border-indigo-500/40'
                        : 'bg-transparent border-transparent hover:bg-zinc-100 dark:hover:bg-zinc-900/50'
                    }`}
                  >
                    <label className="flex items-center gap-2 flex-1 min-w-0 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={checked}
                        onChange={() => toggleModel(m)}
                        className="rounded accent-indigo-600"
                      />
                      <span className={`font-mono truncate ${checked ? 'text-zinc-900 dark:text-zinc-100 font-medium' : 'text-zinc-500'}`}>
                        {m}
                      </span>
                    </label>
                    <div className="flex items-center gap-1.5 shrink-0">
                      {checked && (
                        <button
                          type="button"
                          onClick={() => setDefaultModel(m)}
                          className={`inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded text-[10px] transition ${
                            isDef
                              ? 'bg-amber-50 text-amber-700 dark:bg-amber-500/15 dark:text-amber-300 font-medium'
                              : 'text-zinc-400 hover:text-amber-500'
                          }`}
                          title="设为该供应商默认模型"
                        >
                          <Star className={`w-3 h-3 ${isDef ? 'fill-current' : ''}`} />
                          {isDef ? '默认' : '设默认'}
                        </button>
                      )}
                      <button
                        type="button"
                        onClick={() => removeModelFromList(m)}
                        className="text-zinc-300 hover:text-rose-500 dark:text-zinc-600 dark:hover:text-rose-400"
                        title="从列表移除"
                      >
                        <X className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  </div>
                );
              })
            )}
          </div>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
          <label className="inline-flex items-center gap-2 text-xs text-zinc-600 dark:text-zinc-400 cursor-pointer">
            <input
              type="checkbox"
              checked={setAsDefaultProvider}
              onChange={(e) => setSetAsDefaultProvider(e.target.checked)}
              className="rounded accent-zinc-900 dark:accent-zinc-100"
            />
            设为全局默认供应商
          </label>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={handleTest}
              disabled={testing || enabledModels.length === 0}
              className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl border border-zinc-200 dark:border-zinc-700 text-xs font-medium hover:bg-zinc-50 dark:hover:bg-zinc-800 disabled:opacity-40"
            >
              {testing && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
              测试默认模型连通性
            </button>
            <button
              type="button"
              onClick={handleSave}
              disabled={saving || enabledModels.length === 0}
              className="px-4 py-2 rounded-xl bg-zinc-900 dark:bg-zinc-100 text-white dark:text-zinc-900 text-xs font-medium hover:opacity-90 disabled:opacity-40"
            >
              {editingId ? '保存修改' : '保存供应商'}
            </button>
          </div>
        </div>
      </section>

      {/* Saved Providers List */}
      <section className="rounded-2xl border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 p-6 space-y-3">
        <div className="text-sm font-semibold text-zinc-900 dark:text-zinc-100">
          已配置的 API 供应商 ({providers.length})
        </div>
        {providers.length === 0 ? (
          <div className="text-xs text-zinc-400 py-4">还没有配置任何供应商，请在上方添加。</div>
        ) : (
          <div className="space-y-2.5">
            {providers.map((p) => {
              const shownModels = p.enabledModels?.length ? p.enabledModels : [p.model];
              return (
                <div
                  key={p.id}
                  className={`rounded-xl border px-4 py-3 space-y-2 transition ${
                    editingId === p.id
                      ? 'border-indigo-500 bg-indigo-50/30 dark:bg-indigo-950/20'
                      : 'border-zinc-200/80 dark:border-zinc-800 bg-zinc-50/60 dark:bg-zinc-950'
                  }`}
                >
                  <div className="flex items-start justify-between gap-3">
                    <div className="min-w-0">
                      <div className="text-sm font-medium text-zinc-900 dark:text-zinc-100 flex items-center gap-2">
                        <span>{p.name}</span>
                        {p.isDefault && (
                          <span className="inline-flex items-center gap-1 text-[11px] text-emerald-600 dark:text-emerald-400">
                            <CheckCircle2 className="w-3 h-3" /> 默认
                          </span>
                        )}
                      </div>
                      <div className="text-xs font-mono text-zinc-400 truncate mt-0.5">{p.baseUrl}</div>
                    </div>
                    <div className="flex items-center gap-1.5 shrink-0">
                      <button
                        type="button"
                        onClick={() => startEdit(p)}
                        className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg border border-zinc-200 dark:border-zinc-700 bg-white dark:bg-zinc-900 text-xs text-zinc-700 dark:text-zinc-200 hover:bg-zinc-100 dark:hover:bg-zinc-800"
                      >
                        <Pencil className="w-3 h-3" />
                        编辑模型
                      </button>
                      <button
                        type="button"
                        onClick={() => handleDelete(p.id)}
                        className="p-1.5 rounded-lg text-zinc-400 hover:text-rose-500 hover:bg-rose-50 dark:hover:bg-rose-950/30"
                        title="删除"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  </div>
                  <div className="flex flex-wrap gap-1.5">
                    {shownModels.map((m) => (
                      <span
                        key={m}
                        className={`font-mono text-[11px] px-2 py-0.5 rounded-md border ${
                          m === p.model
                            ? 'bg-zinc-900 text-white border-zinc-900 dark:bg-zinc-100 dark:text-zinc-900 dark:border-zinc-100'
                            : 'bg-white dark:bg-zinc-900 text-zinc-600 dark:text-zinc-300 border-zinc-200 dark:border-zinc-800'
                        }`}
                      >
                        {m}
                      </span>
                    ))}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </section>

      {/* Connected Devices */}
      <section className="rounded-2xl border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 p-6 space-y-4">
        <div className="text-sm font-semibold text-zinc-900 dark:text-zinc-100">已连接的执行设备</div>
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          {nodes.map((n) => (
            <div
              key={n.nodeId}
              className="rounded-xl border border-zinc-200 dark:border-zinc-800 bg-zinc-50 dark:bg-zinc-950 p-3.5 flex items-start gap-3"
            >
              {n.kind === 'cloud' ? (
                <Cloud className="w-4 h-4 text-sky-500 mt-0.5" />
              ) : (
                <Laptop className="w-4 h-4 text-emerald-500 mt-0.5" />
              )}
              <div className="min-w-0 flex-1">
                <div className="text-sm font-medium text-zinc-900 dark:text-zinc-100 flex items-center justify-between">
                  <span className="truncate">{n.name}</span>
                  <span className="text-[11px] text-emerald-600 dark:text-emerald-400">
                    {n.status === 'offline' ? '离线' : '在线'}
                  </span>
                </div>
                <div className="text-xs text-zinc-400 font-mono mt-0.5 truncate">{n.os}</div>
              </div>
            </div>
          ))}
        </div>

        <div className="rounded-xl bg-zinc-50 dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-800 p-3 flex items-center justify-between gap-3">
          <div className="min-w-0 flex-1">
            <div className="text-xs text-zinc-500 mb-0.5">在本地电脑运行以下命令以接入云端远程控制：</div>
            <code className="block text-[11px] text-indigo-600 dark:text-indigo-400 break-all whitespace-pre-wrap">
              {pairCmd}
            </code>
          </div>
          <button
            type="button"
            onClick={() => {
              void navigator.clipboard.writeText(pairCmd);
              setCopied(true);
              setTimeout(() => setCopied(false), 1600);
            }}
            className="inline-flex items-center gap-1 px-3 py-1.5 rounded-lg border border-zinc-200 dark:border-zinc-700 text-xs shrink-0 hover:bg-zinc-100 dark:hover:bg-zinc-800"
          >
            {copied ? <Check className="w-3.5 h-3.5 text-emerald-500" /> : <Copy className="w-3.5 h-3.5" />}
            {copied ? '已复制' : '复制'}
          </button>
        </div>
      </section>
    </div>
  );
}
