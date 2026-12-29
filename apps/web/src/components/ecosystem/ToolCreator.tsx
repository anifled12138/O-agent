import { useEffect, useRef, useState } from 'react';
import { ShieldCheck, Sparkles, X } from 'lucide-react';
import type { PluginBundleLifecycleSummary } from '@harness/api-contracts';
import { apiFetch } from '../../api';
import type { ExtensionsSubTab } from './toolTabTypes';

const L1_TEMPLATE_CODE = `(input) => {
  const nums = Array.isArray(input.values) ? input.values.map(Number).filter(Number.isFinite) : [];
  if (nums.length === 0) return { count: 0, mean: 0, max: null, min: null };
  const sum = nums.reduce((a, b) => a + b, 0);
  return {
    count: nums.length,
    mean: Number((sum / nums.length).toFixed(4)),
    max: Math.max(...nums),
    min: Math.min(...nums),
  };
}`;

const L3_TEMPLATE_CODE = `async (input, broker) => {
  const target = String(input.path || 'README.md');
  const content = await broker.fs.read(target);
  const lines = content.split(/\\r?\\n/);
  return { path: target, lineCount: lines.length, preview: lines.slice(0, 5).join('\\n') };
}`;

function parseList(text: string): string[] {
  return text
    .split(/[\n,，]/)
    .map((s) => s.trim())
    .filter(Boolean);
}

export function ToolCreator({
  open, setCreating, setExtTab, onRefresh, onToast,
}: {
  open: boolean;
  setCreating: (value: boolean) => void;
  setExtTab: (value: ExtensionsSubTab) => void;
  onRefresh: () => Promise<void>;
  onToast: (msg: string, err?: boolean) => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [error, setError] = useState('');
  useEffect(() => {
    const el = dialog.current;
    if (!el) return;
    if (open) el.showModal();
    else el.close();
    return () => el.close();
  }, [open]);

  const [newTier, setNewTier] = useState<'L1_FRAGMENT' | 'L3_RELEASE'>('L1_FRAGMENT');
  const [name, setName] = useState('');
  const [desc, setDesc] = useState('');
  const [code, setCode] = useState(L1_TEMPLATE_CODE);
  const [sample, setSample] = useState('{\n  "values": [10, 20, 30, 42]\n}');
  const [fsReadText, setFsReadText] = useState('.');
  const [fsWriteText, setFsWriteText] = useState('');
  const [hostsText, setHostsText] = useState('');
  const [busy, setBusy] = useState(false);

  function applyTemplate(tier: 'L1_FRAGMENT' | 'L3_RELEASE') {
    setNewTier(tier);
    if (tier === 'L1_FRAGMENT') {
      setCode(L1_TEMPLATE_CODE);
      setSample('{\n  "values": [10, 20, 30, 42]\n}');
    } else {
      setCode(L3_TEMPLATE_CODE);
      setSample('{\n  "path": "notes.txt"\n}');
      setFsReadText('.');
      setFsWriteText('');
      setHostsText('');
    }
  }

  async function handleCreate() {
    if (!name.trim()) return;
    setBusy(true);
    setError('');
    try {
      const sampleInput = JSON.parse(sample || '{}') as Record<string, unknown>;
      const result = await apiFetch<{
        ok: boolean;
        status: string;
        summary?: PluginBundleLifecycleSummary;
      }>('/api/v2/tools/create', {
        method: 'POST',
        body: JSON.stringify({
          name: name.trim(),
          description: desc.trim() || name.trim(),
          sourceCode: code,
          sampleInput,
          tier: newTier,
          asBundle: true,
          permissions:
            newTier === 'L3_RELEASE'
              ? {
                  fsReadPaths: parseList(fsReadText),
                  fsWritePaths: parseList(fsWriteText),
                  netHttpsHosts: parseList(hostsText),
                  timeoutMs: 5000,
                }
              : undefined,
        }),
      });
      const pending = result.status === 'pending_approval';
      if (!pending && (!result.ok || result.status !== 'active' || !result.summary?.activeVersion)) {
        throw Error('无法确认插件包是否已激活，请检查插件包列表');
      }
      setCreating(false);
      setName('');
      setDesc('');
      await onRefresh();
      setExtTab('bundles');
      if (pending) return onToast(`扩展工具 "${name.trim()}" 等待权限审批，尚未激活`);
      onToast(`扩展工具 "${name.trim()}" 已通过沙箱校验并纳入版本化插件包管理`);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      setError(message);
      onToast(message, true);
    } finally {
      setBusy(false);
    }
  }

  return (
    <dialog
      ref={dialog}
      aria-labelledby="tool-creator-title"
      onCancel={(event) => {
        event.preventDefault();
        if (!busy) setCreating(false);
      }}
      className="m-auto max-h-[90dvh] w-full max-w-3xl overflow-y-auto rounded-2xl p-6 bg-white dark:bg-[#141417] dark:text-zinc-100 backdrop:bg-black/40"
    >
      <div className="max-w-2xl mx-auto space-y-5">
        <div className="flex items-center justify-between">
          <div>
            <h2 id="tool-creator-title" className="text-base font-semibold text-zinc-900 dark:text-zinc-100">新建扩展工具插件包</h2>
            <p className="text-xs text-zinc-500 dark:text-zinc-400 mt-0.5">
              创建后自动通过 AST 安全审计与沙箱试跑，直接纳入统一 PluginBundle 版本管理（支持多版本归档、权限 Diff 与一键回滚）。
            </p>
          </div>
          <button
            type="button"
            disabled={busy}
            onClick={() => setCreating(false)}
            aria-label="关闭新建工具窗口"
            className="p-1.5 rounded-lg text-zinc-400 hover:text-zinc-700 dark:hover:text-zinc-200"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
          <button
            type="button"
            onClick={() => applyTemplate('L1_FRAGMENT')}
            className={`text-left rounded-xl border p-3.5 transition space-y-1 ${
              newTier === 'L1_FRAGMENT'
                ? 'border-indigo-500 bg-indigo-50/50 dark:bg-indigo-950/30'
                : 'border-zinc-200 dark:border-zinc-800 hover:border-zinc-300 dark:hover:border-zinc-700'
            }`}
          >
            <div className="flex items-center gap-1.5 text-xs font-semibold text-zinc-900 dark:text-zinc-100">
              <Sparkles className="w-3.5 h-3.5 text-amber-500" />
              纯函数工具 (L1)
            </div>
            <p className="text-[11px] text-zinc-500 leading-relaxed">
              零 I/O 隔离 Worker，适合数据清洗、文本解析、指标统计与格式转换。
            </p>
          </button>
          <button
            type="button"
            onClick={() => applyTemplate('L3_RELEASE')}
            className={`text-left rounded-xl border p-3.5 transition space-y-1 ${
              newTier === 'L3_RELEASE'
                ? 'border-indigo-500 bg-indigo-50/50 dark:bg-indigo-950/30'
                : 'border-zinc-200 dark:border-zinc-800 hover:border-zinc-300 dark:hover:border-zinc-700'
            }`}
          >
            <div className="flex items-center gap-1.5 text-xs font-semibold text-zinc-900 dark:text-zinc-100">
              <ShieldCheck className="w-3.5 h-3.5 text-emerald-500" />
              受控插件 (L3 Broker)
            </div>
            <p className="text-[11px] text-zinc-500 leading-relaxed">
              通过零信任代理访问白名单内的工作区文件或 HTTPS 接口（自动防越界/SSRF）。
            </p>
          </button>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <div>
            <label className="block text-xs font-medium text-zinc-600 dark:text-zinc-300 mb-1">工具英文名</label>
            <input
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="例如 calc_metrics"
              className="w-full rounded-xl border border-zinc-200 dark:border-zinc-800 bg-zinc-50 dark:bg-zinc-900 px-3 py-2 text-xs font-mono"
            />
          </div>
          <div>
            <label className="block text-xs font-medium text-zinc-600 dark:text-zinc-300 mb-1">一句话用途说明</label>
            <input
              value={desc}
              onChange={(e) => setDesc(e.target.value)}
              placeholder="例如：计算数组均值、最大值与最小值"
              className="w-full rounded-xl border border-zinc-200 dark:border-zinc-800 bg-zinc-50 dark:bg-zinc-900 px-3 py-2 text-xs"
            />
          </div>
        </div>

        <div>
          <label className="block text-xs font-medium text-zinc-600 dark:text-zinc-300 mb-1">
            工具源码（{newTier === 'L3_RELEASE' ? 'async (input, broker) => ({ ... })' : '(input) => ({ ... })'}）
          </label>
          <textarea
            value={code}
            onChange={(e) => setCode(e.target.value)}
            rows={8}
            spellCheck={false}
            className="w-full rounded-xl border border-zinc-200 dark:border-zinc-800 bg-zinc-950 text-emerald-300 p-3.5 text-xs font-mono leading-relaxed"
          />
        </div>

        <div>
          <label className="block text-xs font-medium text-zinc-600 dark:text-zinc-300 mb-1">验证输入 (JSON)</label>
          <textarea
            value={sample}
            onChange={(e) => setSample(e.target.value)}
            rows={3}
            spellCheck={false}
            className="w-full rounded-xl border border-zinc-200 dark:border-zinc-800 bg-zinc-50 dark:bg-zinc-900 p-2.5 text-xs font-mono"
          />
        </div>

        {newTier === 'L3_RELEASE' && (
          <div className="rounded-xl border border-zinc-200 dark:border-zinc-800 bg-zinc-50/70 dark:bg-zinc-900/50 p-4 grid grid-cols-1 sm:grid-cols-3 gap-3 text-xs">
            <div>
              <label className="block text-zinc-500 mb-1">允许读路径</label>
              <input
                value={fsReadText}
                onChange={(e) => setFsReadText(e.target.value)}
                placeholder="."
                className="w-full rounded-lg border border-zinc-200 dark:border-zinc-700 bg-white dark:bg-zinc-950 px-2.5 py-1.5 font-mono"
              />
            </div>
            <div>
              <label className="block text-zinc-500 mb-1">允许写路径</label>
              <input
                value={fsWriteText}
                onChange={(e) => setFsWriteText(e.target.value)}
                placeholder="留空只读"
                className="w-full rounded-lg border border-zinc-200 dark:border-zinc-700 bg-white dark:bg-zinc-950 px-2.5 py-1.5 font-mono"
              />
            </div>
            <div>
              <label className="block text-zinc-500 mb-1">允许 HTTPS 域名</label>
              <input
                value={hostsText}
                onChange={(e) => setHostsText(e.target.value)}
                placeholder="留空断网"
                className="w-full rounded-lg border border-zinc-200 dark:border-zinc-700 bg-white dark:bg-zinc-950 px-2.5 py-1.5 font-mono"
              />
            </div>
          </div>
        )}

        {error && <p role="alert" className="text-sm text-rose-600">{error}</p>}
        <div className="flex justify-end gap-2 pt-2">
          <button
            type="button"
            disabled={busy}
            onClick={() => setCreating(false)}
            className="px-4 py-2 rounded-xl border border-zinc-200 dark:border-zinc-800 text-xs text-zinc-600 dark:text-zinc-300"
          >
            取消
          </button>
          <button
            type="button"
            disabled={busy || !name.trim()}
            onClick={() => void handleCreate()}
            className="px-4 py-2 rounded-xl bg-indigo-600 hover:bg-indigo-500 text-white text-xs font-medium disabled:opacity-40 transition"
          >
            {busy ? '正在沙箱测试...' : '测试并安装为插件包'}
          </button>
        </div>
      </div>
    </dialog>
  );
}
