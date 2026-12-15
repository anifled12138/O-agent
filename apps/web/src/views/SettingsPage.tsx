import { useState } from 'react';
import { KeyRound, CheckCircle2, Trash2, Cloud, Laptop, Copy, Check, Loader2 } from 'lucide-react';
import { apiFetch, type ProviderItem, type RuntimeNodeInfo } from '../api';

const PRESETS = [
  { label: 'DeepSeek', kind: 'deepseek' as const, baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-chat' },
  { label: 'DeepSeek R1', kind: 'deepseek' as const, baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-reasoner' },
  { label: 'OpenAI GPT-4o', kind: 'openai' as const, baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o' },
  { label: 'Claude Sonnet', kind: 'anthropic' as const, baseUrl: 'https://api.anthropic.com', model: 'claude-3-7-sonnet-latest' },
  { label: '自定义中转站', kind: 'openai-compatible' as const, baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o-mini' },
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
  const [name, setName] = useState('DeepSeek Chat');
  const [kind, setKind] = useState<ProviderItem['kind']>('deepseek');
  const [baseUrl, setBaseUrl] = useState('https://api.deepseek.com/v1');
  const [model, setModel] = useState('deepseek-chat');
  const [apiKey, setApiKey] = useState('');
  const [testing, setTesting] = useState(false);
  const [saving, setSaving] = useState(false);
  const [copied, setCopied] = useState(false);

  const wsUrl = `${window.location.protocol === 'https:' ? 'wss' : 'ws'}://${window.location.host}/ws/node`;
  const pairCmd = `HARNESS_CLOUD_WS=${wsUrl} npm --workspace @harness/local-daemon run dev`;

  function applyPreset(p: (typeof PRESETS)[number]) {
    setName(p.label);
    setKind(p.kind);
    setBaseUrl(p.baseUrl);
    setModel(p.model);
  }

  async function handleTest() {
    setTesting(true);
    try {
      const res = await apiFetch<{ ok: boolean; reply: string; latencyMs: number }>('/api/v2/providers/test', {
        method: 'POST',
        body: JSON.stringify({ name, kind, baseUrl, model, apiKey }),
      });
      onToast(`连接成功！模型响应 "${res.reply}"，耗时 ${res.latencyMs}ms`);
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), true);
    } finally {
      setTesting(false);
    }
  }

  async function handleSave() {
    setSaving(true);
    try {
      await apiFetch('/api/v2/providers', {
        method: 'POST',
        body: JSON.stringify({ name, kind, baseUrl, model, apiKey, isDefault: true }),
      });
      setApiKey('');
      await onRefresh();
      onToast(`已加密保存 "${name}" 并设为默认模型`);
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), true);
    } finally {
      setSaving(false);
    }
  }

  async function handleDelete(id: string) {
    await apiFetch(`/api/v2/providers/${id}`, { method: 'DELETE' });
    await onRefresh();
    onToast('已删除该模型配置');
  }

  return (
    <div className="max-w-3xl mx-auto px-6 py-8 space-y-8">
      <div>
        <h1 className="text-xl font-semibold text-zinc-900 dark:text-zinc-100">设置与设备</h1>
        <p className="text-sm text-zinc-500 dark:text-zinc-400 mt-1">
          配置你的大模型 API（本地 AES-256-GCM 加密存储），并管理在线的本地电脑与云端服务器。
        </p>
      </div>

      {/* Model Configuration */}
      <section className="rounded-2xl border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 p-6 space-y-4">
        <div className="flex items-center gap-2 text-sm font-semibold text-zinc-900 dark:text-zinc-100">
          <KeyRound className="w-4 h-4 text-indigo-500" />
          添加大模型 API
        </div>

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

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <div>
            <label className="block text-xs text-zinc-500 mb-1">显示名称</label>
            <input
              value={name}
              onChange={(e) => setName(e.target.value)}
              className="w-full rounded-xl border border-zinc-200 dark:border-zinc-700 bg-zinc-50 dark:bg-zinc-950 px-3 py-2 text-sm"
            />
          </div>
          <div>
            <label className="block text-xs text-zinc-500 mb-1">模型名称 (Model ID)</label>
            <input
              value={model}
              onChange={(e) => setModel(e.target.value)}
              className="w-full rounded-xl border border-zinc-200 dark:border-zinc-700 bg-zinc-50 dark:bg-zinc-950 px-3 py-2 text-sm font-mono"
            />
          </div>
        </div>

        <div>
          <label className="block text-xs text-zinc-500 mb-1">API 地址 (Base URL)</label>
          <input
            value={baseUrl}
            onChange={(e) => setBaseUrl(e.target.value)}
            className="w-full rounded-xl border border-zinc-200 dark:border-zinc-700 bg-zinc-50 dark:bg-zinc-950 px-3 py-2 text-sm font-mono"
          />
        </div>

        <div>
          <label className="block text-xs text-zinc-500 mb-1">API Key</label>
          <input
            type="password"
            value={apiKey}
            onChange={(e) => setApiKey(e.target.value)}
            placeholder="sk-..."
            className="w-full rounded-xl border border-zinc-200 dark:border-zinc-700 bg-zinc-50 dark:bg-zinc-950 px-3 py-2 text-sm font-mono"
          />
        </div>

        <div className="flex items-center justify-end gap-2 pt-1">
          <button
            type="button"
            onClick={handleTest}
            disabled={testing || !apiKey.trim()}
            className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl border border-zinc-200 dark:border-zinc-700 text-xs font-medium hover:bg-zinc-50 dark:hover:bg-zinc-800 disabled:opacity-40"
          >
            {testing && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
            测试连通性
          </button>
          <button
            type="button"
            onClick={handleSave}
            disabled={saving || !apiKey.trim()}
            className="px-4 py-2 rounded-xl bg-zinc-900 dark:bg-zinc-100 text-white dark:text-zinc-900 text-xs font-medium hover:opacity-90 disabled:opacity-40"
          >
            保存并设为默认
          </button>
        </div>

        {providers.length > 0 && (
          <div className="pt-4 border-t border-zinc-100 dark:border-zinc-800 space-y-2">
            <div className="text-xs font-medium text-zinc-500">已配置的模型</div>
            {providers.map((p) => (
              <div
                key={p.id}
                className="flex items-center justify-between rounded-xl bg-zinc-50 dark:bg-zinc-950 border border-zinc-200/70 dark:border-zinc-800 px-3.5 py-2.5 text-sm"
              >
                <div>
                  <div className="font-medium text-zinc-900 dark:text-zinc-100 flex items-center gap-2">
                    {p.name}
                    {p.isDefault && (
                      <span className="inline-flex items-center gap-1 text-[11px] text-emerald-600 dark:text-emerald-400">
                        <CheckCircle2 className="w-3 h-3" /> 默认
                      </span>
                    )}
                  </div>
                  <div className="text-xs font-mono text-zinc-400">{p.model} · {p.baseUrl}</div>
                </div>
                <button type="button" onClick={() => handleDelete(p.id)} className="text-zinc-400 hover:text-rose-500">
                  <Trash2 className="w-4 h-4" />
                </button>
              </div>
            ))}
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
                  <span className="text-[11px] text-emerald-600 dark:text-emerald-400">{n.status === 'offline' ? '离线' : '在线'}</span>
                </div>
                <div className="text-xs text-zinc-400 font-mono mt-0.5 truncate">{n.os}</div>
              </div>
            </div>
          ))}
        </div>

        <div className="rounded-xl bg-zinc-50 dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-800 p-3 flex items-center justify-between gap-3">
          <div className="min-w-0">
            <div className="text-xs text-zinc-500 mb-0.5">在本地电脑运行以下命令以接入云端远程控制：</div>
            <code className="text-xs text-indigo-600 dark:text-indigo-400 break-all">{pairCmd}</code>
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
