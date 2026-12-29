import { useEffect, useState } from 'react';
import { Eye, Save } from 'lucide-react';
import type { OcrEngineKind, OcrEngineSettings } from '@harness/api-contracts';
import { apiFetch } from '../api';

const ENGINE_LABELS: Record<OcrEngineKind, string> = {
  auto: '自动选择（优先本机可用引擎）',
  windows_ocr: 'Windows OCR（系统内置）',
  tesseract: 'Tesseract OCR',
  paddle_ocr: 'PaddleOCR',
};

const ENDPOINT = '/api/v2/plugins/vision-bridge/settings';

export function OcrBridgeSettings({
  onRefresh,
  onToast,
}: {
  onRefresh: () => Promise<void>;
  onToast: (msg: string, err?: boolean) => void;
}) {
  const [settings, setSettings] = useState<OcrEngineSettings | null>(null);
  const [engine, setEngine] = useState<OcrEngineKind>('auto');
  const [language, setLanguage] = useState('auto');
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');

  useEffect(() => {
    const ctrl = new AbortController();
    apiFetch<OcrEngineSettings>(ENDPOINT, { signal: ctrl.signal })
      .then((res) => {
        if (ctrl.signal.aborted) return;
        setSettings(res);
        setEngine(res.engine);
        setLanguage(res.language);
      })
      .catch((err) => {
        if (!ctrl.signal.aborted) setNotice(err instanceof Error ? err.message : String(err));
      });
    return () => ctrl.abort();
  }, []);

  async function handleSave() {
    if (!settings || busy) return;
    setBusy(true);
    setNotice('');
    try {
      const saved = await apiFetch<OcrEngineSettings>(ENDPOINT, {
        method: 'PUT',
        body: JSON.stringify({ engine, language: language.trim() || 'auto' }),
      });
      setSettings(saved);
      setEngine(saved.engine);
      setLanguage(saved.language);
      await onRefresh();
      setNotice(`已保存 OCR 配置：${ENGINE_LABELS[saved.engine]} / 语言 ${saved.language}`);
      onToast('已保存本地 OCR 视觉桥接配置');
    } catch (err) {
      const msg = err instanceof Error ? err.message : '保存 OCR 配置失败';
      setNotice(msg);
      onToast(msg, true);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="rounded-2xl border border-zinc-200 dark:border-zinc-800 bg-zinc-50/70 dark:bg-zinc-900/50 p-5 space-y-4 text-xs">
      <div className="flex items-center justify-between gap-2">
        <span className="inline-flex items-center gap-2 font-semibold text-zinc-800 dark:text-zinc-100">
          <Eye className="w-4 h-4 text-indigo-500" />
          本地 OCR 识别引擎与语言设置
        </span>
        {settings && (
          <span className="text-[11px] px-2 py-0.5 rounded-full bg-emerald-500/15 text-emerald-700 dark:text-emerald-300">
            检测到 {Math.max(0, settings.availableEngines.length - 1)} 个本机引擎
          </span>
        )}
      </div>

      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
        <div>
          <label className="block text-zinc-500 mb-1" htmlFor="ocr-engine-select">
            识别引擎
          </label>
          <select
            id="ocr-engine-select"
            value={engine}
            disabled={!settings || busy}
            onChange={(e) => setEngine(e.target.value as OcrEngineKind)}
            className="w-full rounded-xl border border-zinc-200 dark:border-zinc-700 bg-white dark:bg-zinc-950 px-3 py-2 text-xs"
          >
            {(settings?.availableEngines ?? ['auto']).map((item) => (
              <option key={item} value={item}>
                {ENGINE_LABELS[item] ?? item}
              </option>
            ))}
          </select>
        </div>

        <div>
          <label className="block text-zinc-500 mb-1" htmlFor="ocr-language-input">
            识别语言代码
          </label>
          <input
            id="ocr-language-input"
            value={language}
            disabled={!settings || busy}
            onChange={(e) => setLanguage(e.target.value)}
            placeholder="auto / zh-Hans / eng / chi_sim+eng"
            className="w-full rounded-xl border border-zinc-200 dark:border-zinc-700 bg-white dark:bg-zinc-950 px-3 py-2 font-mono text-xs"
          />
        </div>
      </div>

      <p className="text-[11px] text-zinc-400 leading-relaxed">
        当主模型不支持图像输入且未启用独立视觉模型（或独立视觉模型调用失败）时，系统自动使用所选本地 OCR 引擎识别上传图片与浏览器截图。常用语言示例：<code className="font-mono">auto</code>（跟随系统）、<code className="font-mono">zh-Hans</code>（Windows 中文）、<code className="font-mono">chi_sim+eng</code>（Tesseract 中英）、<code className="font-mono">ch</code>（PaddleOCR）。
      </p>

      <div className="flex items-center justify-between gap-2">
        <button
          type="button"
          disabled={!settings || busy}
          onClick={() => void handleSave()}
          className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-zinc-900 dark:bg-zinc-100 text-white dark:text-zinc-900 text-xs font-medium disabled:opacity-40"
        >
          <Save className="w-3.5 h-3.5" />
          保存 OCR 配置
        </button>
        {notice && (
          <span role="status" className="text-[11px] text-zinc-500 dark:text-zinc-400">
            {notice}
          </span>
        )}
      </div>
    </div>
  );
}
