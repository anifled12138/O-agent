import { LoadStatus } from '../LoadStatus';
import type { DomainState } from '../../services/httpClient';
import { useEffect, useState } from 'react';
import { KeyRound, Save, ShieldCheck, Trash2 } from 'lucide-react';
import type { PluginPublicSettingsView } from '@harness/api-contracts';
import { pluginLifecycleApi } from '../../services/platformApi';

export function PluginSettingsForm({
  pluginId,
  onSaved,
  onToast,
}: {
  pluginId: string;
  onSaved?: () => void;
  onToast: (msg: string, err?: boolean) => void;
}) {
  const [settings, setSettings] = useState<PluginPublicSettingsView | null>(null);
  const [loadState, setLoadState] = useState<DomainState>();
  const [attempt, setAttempt] = useState(0);
  const [values, setValues] = useState<Record<string, string | number | boolean | undefined>>({});
  const [secretDrafts, setSecretDrafts] = useState<Record<string, string>>({});
  const [clearedSecrets, setClearedSecrets] = useState<Record<string, boolean>>({});
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    let cancelled = false;
    setLoadState(undefined);
    setSecretDrafts({});
    setClearedSecrets({});
    void pluginLifecycleApi.getSettings(pluginId).then((result) => {
      if (cancelled) return;
      setLoadState(result);
      const res = result.data;
      setSettings(res);
      if (res) {
        const initVals: Record<string, string | number | boolean | undefined> = {};
        for (const field of res.schema) {
          if (field.type === 'secret') continue;
          const v = res.values[field.key] ?? field.default;
          if (v !== undefined) initVals[field.key] = v;
          else if (field.type === 'boolean') initVals[field.key] = false;
          else initVals[field.key] = undefined;
        }
        setValues(initVals);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [pluginId, attempt]);

  if (loadState?.source !== 'live') {
    return <LoadStatus label="插件配置" state={loadState} retry={() => setAttempt(n => n + 1)} />;
  }

  if (!settings || settings.schema.length === 0) {
    return (
      <div className="rounded-xl border border-dashed border-zinc-200 dark:border-zinc-800 p-6 text-center text-xs text-zinc-400">
        该插件未声明可配置项（`settingsSchema`）。
      </div>
    );
  }

  async function handleSubmit() {
    if (!settings) return;
    setSaving(true);
    try {
      const secretsPayload: Record<string, string | null> = {};
      for (const field of settings.schema) {
        if (field.type !== 'secret') continue;
        if (clearedSecrets[field.key]) {
          secretsPayload[field.key] = null;
        } else if (secretDrafts[field.key]?.trim()) {
          secretsPayload[field.key] = secretDrafts[field.key].trim();
        }
      }
      const cleanValues: Record<string, string | number | boolean> = {};
      for (const field of settings.schema) {
        if (field.type === 'secret') continue;
        const raw = values[field.key];
        if (raw === undefined) continue;
        if (!field.required && typeof raw === 'string' && raw === '') continue;
        cleanValues[field.key] = raw;
      }
      const next = await pluginLifecycleApi.saveSettings(
        pluginId,
        cleanValues,
        Object.keys(secretsPayload).length > 0 ? secretsPayload : undefined,
      );
      setSettings(next);
      setSecretDrafts({});
      setClearedSecrets({});
      onToast('插件配置已加密校验并保存');
      onSaved?.();
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), true);
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="space-y-4 text-xs">
      <div className="space-y-3">
        {settings.schema.map((field) => {
          if (field.type === 'boolean') {
            return (
              <label
                key={field.key}
                className="flex items-start justify-between gap-4 rounded-xl border border-zinc-200/80 dark:border-zinc-800 bg-white dark:bg-[#16161a] p-3.5 cursor-pointer"
              >
                <div className="space-y-0.5">
                  <div className="font-medium text-zinc-900 dark:text-zinc-100">{field.label}</div>
                  {field.description && <div className="text-[11px] text-zinc-500">{field.description}</div>}
                </div>
                <input
                  type="checkbox"
                  checked={Boolean(values[field.key])}
                  onChange={(e) => setValues((prev) => ({ ...prev, [field.key]: e.target.checked }))}
                  className="mt-0.5 w-4 h-4 rounded accent-zinc-900 dark:accent-zinc-100"
                />
              </label>
            );
          }

          if (field.type === 'secret') {
            const hint = settings.secretHints[field.key];
            const markedClear = Boolean(clearedSecrets[field.key]);
            return (
              <div
                key={field.key}
                className="rounded-xl border border-zinc-200/80 dark:border-zinc-800 bg-white dark:bg-[#16161a] p-3.5 space-y-2"
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="inline-flex items-center gap-1.5 font-medium text-zinc-900 dark:text-zinc-100">
                    <KeyRound className="w-3.5 h-3.5 text-amber-500" />
                    <span>{field.label}</span>
                    {field.required && <span className="text-rose-500">*</span>}
                  </span>
                  {hint?.configured && !markedClear && (
                    <span className="inline-flex items-center gap-1 text-[10px] px-2 py-0.5 rounded-full bg-emerald-500/12 text-emerald-700 dark:text-emerald-300 font-mono">
                      <ShieldCheck className="w-3 h-3" />
                      已加密 {hint.hint ?? '••••'}
                    </span>
                  )}
                </div>
                {field.description && <div className="text-[11px] text-zinc-500">{field.description}</div>}
                <div className="flex items-center gap-2">
                  <input
                    type="password"
                    value={secretDrafts[field.key] ?? ''}
                    onChange={(e) => {
                      setClearedSecrets((prev) => ({ ...prev, [field.key]: false }));
                      setSecretDrafts((prev) => ({ ...prev, [field.key]: e.target.value }));
                    }}
                    placeholder={
                      hint?.configured && !markedClear
                        ? '留空保持已加密密钥不变，输入新值将覆盖'
                        : (field.placeholder ?? '输入密钥（写入 SecretVault 加密保存）')
                    }
                    className="flex-1 rounded-lg border border-zinc-200 dark:border-zinc-700 bg-zinc-50 dark:bg-zinc-950 px-3 py-1.5 font-mono text-xs"
                  />
                  {hint?.configured && !markedClear && (
                    <button
                      type="button"
                      onClick={() => {
                        setClearedSecrets((prev) => ({ ...prev, [field.key]: true }));
                        setSecretDrafts((prev) => ({ ...prev, [field.key]: '' }));
                      }}
                      className="p-1.5 rounded-lg text-zinc-400 hover:text-rose-500 border border-zinc-200 dark:border-zinc-700"
                      aria-label="清除已保存密钥" data-oa-tip=""
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
                  )}
                </div>
                {markedClear && (
                  <div className="text-[11px] text-rose-500">点击下方「保存配置」后将清除该密钥。</div>
                )}
              </div>
            );
          }

          return (
            <div
              key={field.key}
              className="rounded-xl border border-zinc-200/80 dark:border-zinc-800 bg-white dark:bg-[#16161a] p-3.5 space-y-1.5"
            >
              <label className="block font-medium text-zinc-900 dark:text-zinc-100">
                {field.label}
                {field.required && <span className="text-rose-500 ml-0.5">*</span>}
              </label>
              {field.description && <div className="text-[11px] text-zinc-500">{field.description}</div>}
              {field.type === 'enum' ? (
                <select
                  value={String(values[field.key] ?? '')}
                  onChange={(e) =>
                    setValues((prev) => ({ ...prev, [field.key]: e.target.value || undefined }))
                  }
                  className="w-full rounded-lg border border-zinc-200 dark:border-zinc-700 bg-zinc-50 dark:bg-zinc-950 px-3 py-1.5 text-xs"
                >
                  {!field.required && <option value="">— 未设置 —</option>}
                  {(field.options ?? []).map((opt) => (
                    <option key={opt.value} value={opt.value}>
                      {opt.label}
                    </option>
                  ))}
                </select>
              ) : field.type === 'number' ? (
                <input
                  type="number"
                  min={field.min}
                  max={field.max}
                  value={values[field.key] === undefined ? '' : Number(values[field.key])}
                  onChange={(e) =>
                    setValues((prev) => ({
                      ...prev,
                      [field.key]: e.target.value === '' ? undefined : Number(e.target.value),
                    }))
                  }
                  className="w-full rounded-lg border border-zinc-200 dark:border-zinc-700 bg-zinc-50 dark:bg-zinc-950 px-3 py-1.5 font-mono text-xs"
                />
              ) : (
                <input
                  type="text"
                  value={String(values[field.key] ?? '')}
                  placeholder={field.placeholder}
                  onChange={(e) => setValues((prev) => ({ ...prev, [field.key]: e.target.value }))}
                  className="w-full rounded-lg border border-zinc-200 dark:border-zinc-700 bg-zinc-50 dark:bg-zinc-950 px-3 py-1.5 text-xs"
                />
              )}
            </div>
          );
        })}
      </div>

      <div className="flex items-center justify-between pt-1">
        <span className="text-[11px] text-zinc-400">
          {settings.updatedAt ? `上次保存: ${new Date(settings.updatedAt).toLocaleString()}` : ''}
        </span>
        <button
          type="button"
          disabled={saving}
          onClick={() => void handleSubmit()}
          className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl bg-zinc-900 dark:bg-zinc-100 text-white dark:text-zinc-900 font-medium disabled:opacity-40"
        >
          <Save className="w-3.5 h-3.5" />
          {saving ? '保存中...' : '保存配置'}
        </button>
      </div>
    </div>
  );
}
