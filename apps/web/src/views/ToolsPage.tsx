import { useState } from 'react';
import { Wrench, Plus, ArrowUpCircle, Trash2, CheckCircle2, X } from 'lucide-react';
import { apiFetch, type ToolItem } from '../api';

function tierLabel(tier: ToolItem['tier']): { text: string; cls: string } {
  switch (tier) {
    case 'BUILTIN':
      return { text: '内置核心', cls: 'bg-zinc-100 text-zinc-600 dark:bg-zinc-800 dark:text-zinc-300' };
    case 'L1_FRAGMENT':
      return { text: '临时脚本', cls: 'bg-amber-50 text-amber-700 dark:bg-amber-500/15 dark:text-amber-300' };
    case 'L2_CAPSULE':
      return { text: '已验证工具', cls: 'bg-indigo-50 text-indigo-700 dark:bg-indigo-500/15 dark:text-indigo-300' };
    case 'L3_RELEASE':
      return { text: '正式插件', cls: 'bg-emerald-50 text-emerald-700 dark:bg-emerald-500/15 dark:text-emerald-300' };
  }
}

export function ToolsPage({
  tools,
  onRefresh,
  onToast,
}: {
  tools: ToolItem[];
  onRefresh: () => Promise<void>;
  onToast: (msg: string, err?: boolean) => void;
}) {
  const [creating, setCreating] = useState(false);
  const [name, setName] = useState('');
  const [desc, setDesc] = useState('');
  const [code, setCode] = useState(`(input) => {\n  return { result: input };\n}`);
  const [sample, setSample] = useState('{"text": "hello"}');
  const [busy, setBusy] = useState(false);

  const builtIn = tools.filter((t) => t.tier === 'BUILTIN');
  const custom = tools.filter((t) => t.tier !== 'BUILTIN');

  async function handleCreate() {
    if (!name.trim()) return;
    setBusy(true);
    try {
      const sampleInput = JSON.parse(sample) as Record<string, unknown>;
      await apiFetch('/api/v2/tools/create', {
        method: 'POST',
        body: JSON.stringify({ name: name.trim(), description: desc.trim() || name.trim(), sourceCode: code, sampleInput }),
      });
      setCreating(false);
      setName('');
      setDesc('');
      await onRefresh();
      onToast(`工具 "${name.trim()}" 已通过沙箱测试并立即可用`);
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), true);
    } finally {
      setBusy(false);
    }
  }

  async function handlePromote(tool: ToolItem) {
    setBusy(true);
    try {
      await apiFetch(`/api/v2/tools/${tool.id}/promote`, { method: 'POST' });
      await onRefresh();
      onToast(`工具 "${tool.name}" 已通过校验并升级固化`);
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), true);
    } finally {
      setBusy(false);
    }
  }

  async function handleDelete(tool: ToolItem) {
    setBusy(true);
    try {
      await apiFetch(`/api/v2/tools/${tool.id}`, { method: 'DELETE' });
      await onRefresh();
      onToast(`已移除工具 "${tool.name}"`);
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), true);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="max-w-4xl mx-auto px-6 py-8 space-y-8">
      <div className="flex items-start justify-between gap-4">
        <div>
          <h1 className="text-xl font-semibold text-zinc-900 dark:text-zinc-100">工具与扩展</h1>
          <p className="text-sm text-zinc-500 dark:text-zinc-400 mt-1">
            对话过程中助手不仅能调用内置工具，遇到新需求还可以自己编写、测试并热挂载新工具。
          </p>
        </div>
        <button
          type="button"
          onClick={() => setCreating((v) => !v)}
          className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-zinc-900 dark:bg-zinc-100 text-white dark:text-zinc-900 text-xs font-medium hover:opacity-90 transition shrink-0"
        >
          <Plus className="w-4 h-4" />
          新建工具
        </button>
      </div>

      {creating && (
        <div className="rounded-2xl border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 p-5 space-y-3 shadow-sm">
          <div className="flex items-center justify-between">
            <span className="text-sm font-medium text-zinc-900 dark:text-zinc-100">新建自定义工具（在安全沙箱中测试并热加载）</span>
            <button type="button" onClick={() => setCreating(false)} className="text-zinc-400 hover:text-zinc-700">
              <X className="w-4 h-4" />
            </button>
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <input
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="工具英文名（如 parse_logs）"
              className="rounded-xl border border-zinc-200 dark:border-zinc-700 bg-zinc-50 dark:bg-zinc-950 px-3 py-2 text-sm font-mono"
            />
            <input
              value={desc}
              onChange={(e) => setDesc(e.target.value)}
              placeholder="一句话说明用途"
              className="rounded-xl border border-zinc-200 dark:border-zinc-700 bg-zinc-50 dark:bg-zinc-950 px-3 py-2 text-sm"
            />
          </div>
          <textarea
            value={code}
            onChange={(e) => setCode(e.target.value)}
            rows={5}
            className="w-full rounded-xl border border-zinc-200 dark:border-zinc-700 bg-zinc-950 text-emerald-300 p-3 text-xs font-mono"
          />
          <input
            value={sample}
            onChange={(e) => setSample(e.target.value)}
            placeholder='测试输入 JSON，例如 {"values": [1, 2, 3]}'
            className="w-full rounded-xl border border-zinc-200 dark:border-zinc-700 bg-zinc-50 dark:bg-zinc-950 px-3 py-2 text-xs font-mono"
          />
          <div className="flex justify-end">
            <button
              type="button"
              onClick={handleCreate}
              disabled={busy || !name.trim()}
              className="px-4 py-2 rounded-xl bg-indigo-600 hover:bg-indigo-500 text-white text-xs font-medium disabled:opacity-40"
            >
              测试并立即启用
            </button>
          </div>
        </div>
      )}

      {/* Agent Self-Created / Custom Tools */}
      <section className="space-y-3">
        <h2 className="text-xs font-semibold uppercase tracking-wider text-zinc-400">
          助手自举与自定义工具 ({custom.length})
        </h2>
        {custom.length === 0 ? (
          <div className="rounded-2xl border border-dashed border-zinc-200 dark:border-zinc-800 p-8 text-center text-sm text-zinc-400">
            还没有自定义工具。在对话中让助手帮你编写一个数据处理工具，它会自动出现在这里。
          </div>
        ) : (
          <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
            {custom.map((tool) => {
              const badge = tierLabel(tool.tier);
              return (
                <div
                  key={tool.id}
                  className="rounded-2xl border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 p-4 flex flex-col justify-between gap-3"
                >
                  <div>
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-mono text-sm font-semibold text-zinc-900 dark:text-zinc-100">{tool.name}</span>
                      <span className={`text-[11px] px-2 py-0.5 rounded-full font-medium ${badge.cls}`}>{badge.text}</span>
                    </div>
                    <p className="text-xs text-zinc-500 dark:text-zinc-400 mt-1">{tool.description}</p>
                  </div>
                  <div className="flex items-center justify-between pt-2 border-t border-zinc-100 dark:border-zinc-800 text-xs">
                    <span className="text-zinc-400">已验证样本：{tool.evidenceCount} 次</span>
                    <div className="flex items-center gap-2">
                      {tool.tier !== 'L3_RELEASE' ? (
                        <button
                          type="button"
                          onClick={() => handlePromote(tool)}
                          disabled={busy}
                          className="inline-flex items-center gap-1 text-indigo-600 dark:text-indigo-400 hover:underline"
                        >
                          <ArrowUpCircle className="w-3.5 h-3.5" />
                          {tool.tier === 'L1_FRAGMENT' ? '固化为稳定工具' : '升级为正式插件'}
                        </button>
                      ) : (
                        <span className="inline-flex items-center gap-1 text-emerald-600 dark:text-emerald-400">
                          <CheckCircle2 className="w-3.5 h-3.5" /> 已固化
                        </span>
                      )}
                      {tool.tier === 'L1_FRAGMENT' && (
                        <button
                          type="button"
                          onClick={() => handleDelete(tool)}
                          className="text-zinc-400 hover:text-rose-500"
                          title="卸载"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      )}
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </section>

      {/* Built-in Core Tools */}
      <section className="space-y-3">
        <h2 className="text-xs font-semibold uppercase tracking-wider text-zinc-400">
          内置核心工具 ({builtIn.length})
        </h2>
        <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
          {builtIn.map((tool) => (
            <div
              key={tool.id}
              className="rounded-2xl border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 p-4 flex items-start gap-3"
            >
              <div className="p-2 rounded-xl bg-zinc-100 dark:bg-zinc-800 text-zinc-600 dark:text-zinc-300">
                <Wrench className="w-4 h-4" />
              </div>
              <div>
                <div className="font-mono text-sm font-medium text-zinc-900 dark:text-zinc-100">{tool.name}</div>
                <p className="text-xs text-zinc-500 dark:text-zinc-400 mt-0.5 leading-relaxed">{tool.description}</p>
              </div>
            </div>
          ))}
        </div>
      </section>
    </div>
  );
}
