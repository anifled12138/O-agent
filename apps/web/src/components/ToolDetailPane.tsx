import { useEffect, useState } from 'react';
import {
  Play,
  Save,
  ArrowUpCircle,
  Trash2,
  History,
  Shield,
  Code2,
  RotateCcw,
  CheckCircle2,
  AlertCircle,
  Wrench,
  Loader2,
} from 'lucide-react';
import { apiFetch, type ToolItem, type ToolPermissions } from '../api';

export function tierMeta(tier: ToolItem['tier']): { text: string; cls: string } {
  switch (tier) {
    case 'BUILTIN':
      return { text: '内置核心', cls: 'bg-zinc-100 text-zinc-600 dark:bg-zinc-800 dark:text-zinc-300' };
    case 'L1_FRAGMENT':
      return { text: '临时脚本 L1', cls: 'bg-amber-50 text-amber-700 dark:bg-amber-500/15 dark:text-amber-300' };
    case 'L2_CAPSULE':
      return { text: 'L2', cls: 'bg-zinc-200/80 text-zinc-700 dark:bg-zinc-800 dark:text-zinc-200' };
    case 'L3_RELEASE':
      return { text: '正式插件 L3', cls: 'bg-emerald-50 text-emerald-700 dark:bg-emerald-500/15 dark:text-emerald-300' };
  }
}

function parseList(text: string): string[] {
  return text
    .split(/[\n,，]/)
    .map((s) => s.trim())
    .filter(Boolean);
}

export function ToolDetailPane({
  tool,
  onRefresh,
  onDeleted,
  onToast,
}: {
  tool: ToolItem;
  onRefresh: () => Promise<void>;
  onDeleted: () => void;
  onToast: (msg: string, err?: boolean) => void;
}) {
  const [subTab, setSubTab] = useState<'code' | 'perms' | 'history'>('code');
  const [assertions, setAssertions] = useState('');
  const [desc, setDesc] = useState(tool.description);
  const [code, setCode] = useState(tool.sourceCode ?? '');
  const [sampleJson, setSampleJson] = useState(JSON.stringify(tool.sampleInput ?? {}, null, 2));
  const [testInputJson, setTestInputJson] = useState(JSON.stringify(tool.sampleInput ?? {}, null, 2));
  const [saveNote, setSaveNote] = useState('');

  // Permissions editor state (used for L3 editing or L2->L3 promotion)
  const [fsReadText, setFsReadText] = useState((tool.permissions?.fsReadPaths ?? ['.']).join('\n'));
  const [fsWriteText, setFsWriteText] = useState((tool.permissions?.fsWritePaths ?? []).join('\n'));
  const [hostsText, setHostsText] = useState((tool.permissions?.netHttpsHosts ?? []).join('\n'));
  const [timeoutMs, setTimeoutMs] = useState(tool.permissions?.timeoutMs ?? 5000);

  const [busy, setBusy] = useState(false);
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<{
    ok: boolean;
    output?: unknown;
    durationMs?: number;
    error?: string;
  } | null>(null);

  useEffect(() => {
    setAssertions('');
    setDesc(tool.description);
    setCode(tool.sourceCode ?? '');
    const formatted = JSON.stringify(tool.sampleInput ?? {}, null, 2);
    setSampleJson(formatted);
    setTestInputJson(formatted);
    setSaveNote('');
    setFsReadText((tool.permissions?.fsReadPaths ?? ['.']).join('\n'));
    setFsWriteText((tool.permissions?.fsWritePaths ?? []).join('\n'));
    setHostsText((tool.permissions?.netHttpsHosts ?? []).join('\n'));
    setTimeoutMs(tool.permissions?.timeoutMs ?? 5000);
    setTestResult(null);
    setSubTab('code');
  }, [tool.id, tool.version]);

  const badge = tierMeta(tool.tier);
  const isBuiltIn = tool.tier === 'BUILTIN';
  const isEnabled = tool.enabled !== false;

  function buildPermissionsPayload(): Partial<ToolPermissions> {
    return {
      fsReadPaths: parseList(fsReadText),
      fsWritePaths: parseList(fsWriteText),
      netHttpsHosts: parseList(hostsText),
      timeoutMs: Number(timeoutMs) || 5000,
    };
  }

  async function handleRunTest() {
    setTesting(true);
    setTestResult(null);
    try {
      const parsedInput = JSON.parse(testInputJson || '{}') as Record<string, unknown>;
      const res = await apiFetch<{ ok: true; output: unknown; durationMs: number }>(
        `/api/v2/tools/${tool.id}/test`,
        {
          method: 'POST',
          body: JSON.stringify({
            input: parsedInput,
            sourceCode: code,
            permissions: tool.tier === 'L3_RELEASE' ? buildPermissionsPayload() : undefined,
          }),
        },
      );
      setTestResult({ ok: true, output: res.output, durationMs: res.durationMs });
      await onRefresh();
    } catch (err) {
      setTestResult({ ok: false, error: err instanceof Error ? err.message : String(err) });
    } finally {
      setTesting(false);
    }
  }

  async function handleSaveUpdate() {
    setBusy(true);
    try {
      const parsedSample = JSON.parse(sampleJson || '{}') as Record<string, unknown>;
      const res = await apiFetch<{ tool: ToolItem; durationMs: number }>(`/api/v2/tools/${tool.id}`, {
        method: 'PATCH',
        body: JSON.stringify({
          description: desc.trim(),
          sourceCode: code,
          sampleInput: parsedSample,
          permissions: tool.tier === 'L3_RELEASE' ? buildPermissionsPayload() : undefined,
          note: saveNote.trim() || undefined,
        }),
      });
      setSaveNote('');
      await onRefresh();
      onToast(`已通过沙箱校验并热更新至 ${res.tool.version}（${res.durationMs}ms）`);
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), true);
    } finally {
      setBusy(false);
    }
  }

  async function handleToggleEnabled() {
    setBusy(true);
    try {
      await apiFetch(`/api/v2/tools/${tool.id}/toggle`, {
        method: 'POST',
        body: JSON.stringify({ enabled: !isEnabled }),
      });
      await onRefresh();
      onToast(!isEnabled ? `已启用工具 "${tool.name}"` : `已停用工具 "${tool.name}"（对话中暂不可调用）`);
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), true);
    } finally {
      setBusy(false);
    }
  }

  async function handlePromote() {
    setBusy(true);
    try {
      const payload =
        tool.tier === 'L2_CAPSULE' ? { permissions: buildPermissionsPayload() } : assertions.trim() ? { assertions: JSON.parse(assertions) } : {};
      const res = await apiFetch<{ tool: ToolItem }>(`/api/v2/tools/${tool.id}/promote`, {
        method: 'POST',
        body: JSON.stringify(payload),
      });
      await onRefresh();
      onToast(
        res.tool.tier === 'L2_CAPSULE'
          ? `工具 "${tool.name}" 已通过确定性回放校验并固化为 L2`
          : `工具 "${tool.name}" 已升级为 L3 正式受控插件`,
      );
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), true);
    } finally {
      setBusy(false);
    }
  }

  async function handleRollback(targetVersion: string) {
    setBusy(true);
    try {
      const res = await apiFetch<{ tool: ToolItem }>(`/api/v2/tools/${tool.id}/rollback`, {
        method: 'POST',
        body: JSON.stringify({ version: targetVersion }),
      });
      await onRefresh();
      onToast(`已将 "${tool.name}" 回滚至 ${targetVersion} 的实现（当前版本 ${res.tool.version}）`);
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), true);
    } finally {
      setBusy(false);
    }
  }

  async function handleDelete() {
    setBusy(true);
    try {
      await apiFetch(`/api/v2/tools/${tool.id}`, { method: 'DELETE' });
      onDeleted();
      await onRefresh();
      onToast(`已彻底卸载工具 "${tool.name}"`);
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), true);
    } finally {
      setBusy(false);
    }
  }

  if (isBuiltIn) {
    return (
      <div className="p-6 max-w-2xl space-y-5">
        <div className="flex items-start gap-3">
          <div className="p-2.5 rounded-2xl bg-zinc-100 dark:bg-zinc-800 text-zinc-600 dark:text-zinc-300">
            <Wrench className="w-5 h-5" />
          </div>
          <div className="space-y-1">
            <div className="flex items-center gap-2">
              <h2 className="font-mono text-lg font-semibold text-zinc-900 dark:text-zinc-100">{tool.name}</h2>
              <span className={`text-[11px] px-2 py-0.5 rounded-full font-medium ${badge.cls}`}>{badge.text}</span>
              <span className="text-[11px] font-mono text-zinc-400">v{tool.version}</span>
            </div>
            <p className="text-sm text-zinc-500 dark:text-zinc-400 leading-relaxed">{tool.description}</p>
          </div>
        </div>

        <div className="rounded-2xl border border-zinc-200 dark:border-zinc-800 bg-zinc-50/70 dark:bg-zinc-900/50 p-4 grid grid-cols-2 gap-4 text-xs">
          <div>
            <div className="text-zinc-400">运行范围</div>
            <div className="font-mono text-zinc-800 dark:text-zinc-200 mt-1">{tool.runtimeScope}</div>
          </div>
          <div>
            <div className="text-zinc-400">副作用级别</div>
            <div className="font-mono text-zinc-800 dark:text-zinc-200 mt-1">{tool.effectClass}</div>
          </div>
        </div>
        <p className="text-xs text-zinc-400 leading-relaxed">
          内置核心工具由内核原生提供，用于安全读写当前会话工作区和执行受控终端命令（遵循对话底部的权限审批策略）。
        </p>
      </div>
    );
  }

  return (
    <div className="flex flex-col h-full min-h-0">
      {/* Header */}
      <div className="px-6 py-4 border-b border-zinc-200 dark:border-zinc-800 flex flex-wrap items-center justify-between gap-3 shrink-0">
        <div className="min-w-0">
          <div className="flex items-center gap-2 flex-wrap">
            <h2 className="font-mono text-base font-semibold text-zinc-900 dark:text-zinc-100">{tool.name}</h2>
            <span className={`text-[11px] px-2 py-0.5 rounded-full font-medium ${badge.cls}`}>{badge.text}</span>
            <span className="text-[11px] font-mono px-1.5 py-0.5 rounded bg-zinc-100 dark:bg-zinc-800 text-zinc-500">
              v{tool.version}
            </span>
            <span className="text-[11px] text-zinc-400">累计验证 {tool.evidenceCount} 次</span>
            {tool.suspendedForFailures && <span className="text-xs text-amber-700 dark:text-amber-300">连续三个任务执行失败，已暂停。修复或回滚后可重新启用。</span>}
            {tool.stats && <span className="text-xs text-zinc-500">成功 {tool.stats.successes} / 失败 {tool.stats.failures}</span>}
          </div>
        </div>

        {tool.tier === 'L1_FRAGMENT' && <details className="w-full text-xs text-zinc-500">
          <summary className="cursor-pointer">固化校验 / 输入至少两组不同的测试用例</summary>
          <textarea value={assertions} onChange={e => setAssertions(e.target.value)} rows={3}
            aria-label="固化测试用例" placeholder={'[{"input":{"x":1},"expected":{"y":2}},{"input":{"x":3},"expected":{"y":6}}]'}
            className="mt-2 w-full rounded-lg border bg-transparent p-2 font-mono" />
        </details>}
        <div className="flex items-center gap-2 shrink-0">
          <button
            type="button"
            disabled={busy}
            onClick={() => void handleToggleEnabled()}
            className={`px-2.5 py-1.5 rounded-xl text-xs font-medium border transition ${
              isEnabled
                ? 'border-emerald-200 dark:border-emerald-500/30 bg-emerald-50/70 dark:bg-emerald-950/30 text-emerald-700 dark:text-emerald-300'
                : 'border-zinc-200 dark:border-zinc-800 bg-zinc-100 dark:bg-zinc-900 text-zinc-500'
            }`}
          >
            {isEnabled ? '已启用' : '已停用'}
          </button>

          {tool.tier !== 'L3_RELEASE' && (
            <button
              type="button"
              disabled={busy}
              onClick={() => void handlePromote()}
              className="inline-flex items-center gap-1 px-3 py-1.5 rounded-xl bg-zinc-900 hover:bg-zinc-800 dark:bg-zinc-100 dark:hover:bg-zinc-200 text-white dark:text-zinc-900 text-xs font-medium disabled:opacity-40 transition"
            >
              <ArrowUpCircle className="w-3.5 h-3.5" />
              {tool.tier === 'L1_FRAGMENT' ? '固化为 L2 工具' : '升级为 L3 插件'}
            </button>
          )}

          <button
            type="button"
            disabled={busy}
            onClick={() => void handleDelete()}
            className="p-1.5 rounded-xl text-zinc-400 hover:text-rose-500 hover:bg-rose-50 dark:hover:bg-rose-950/30 transition"
            aria-label="卸载该工具" data-oa-tip=""
          >
            <Trash2 className="w-4 h-4" />
          </button>
        </div>
      </div>

      {/* Sub-tabs */}
      <div className="px-6 pt-3 border-b border-zinc-200 dark:border-zinc-800 flex items-center gap-4 text-xs shrink-0">
        {[
          { key: 'code' as const, label: '源码与试跑', icon: Code2 },
          { key: 'perms' as const, label: '权限与安全', icon: Shield },
          {
            key: 'history' as const,
            label: `版本历史 (${tool.versions?.length ?? 0})`,
            icon: History,
          },
        ].map((t) => {
          const Icon = t.icon;
          const active = subTab === t.key;
          return (
            <button
              key={t.key}
              type="button"
              onClick={() => setSubTab(t.key)}
              className={`inline-flex items-center gap-1.5 pb-2.5 border-b-2 transition font-medium ${
                active
                  ? 'border-zinc-900 dark:border-zinc-100 text-zinc-900 dark:text-zinc-100'
                  : 'border-transparent text-zinc-500 hover:text-zinc-800 dark:hover:text-zinc-200'
              }`}
            >
              <Icon className="w-3.5 h-3.5" />
              {t.label}
            </button>
          );
        })}
      </div>

      {/* Body */}
      <div className="flex-1 overflow-y-auto p-6 space-y-5">
        {subTab === 'code' && (
          <>
            <div className="space-y-3">
              <div>
                <label className="block text-xs font-medium text-zinc-600 dark:text-zinc-300 mb-1">工具描述（供助手决定何时调用）</label>
                <input
                  value={desc}
                  onChange={(e) => setDesc(e.target.value)}
                  className="w-full rounded-xl border border-zinc-200 dark:border-zinc-800 bg-zinc-50 dark:bg-zinc-900 px-3 py-2 text-xs"
                />
              </div>

              <div>
                <div className="flex items-center justify-between mb-1">
                  <label className="text-xs font-medium text-zinc-600 dark:text-zinc-300">
                    工具源码（{tool.tier === 'L3_RELEASE' ? '签名：async (input, broker) => ({ ... })' : '签名：(input) => ({ ... })'}）
                  </label>
                  <span className="text-[11px] text-zinc-400">保存前自动通过安全审计与沙箱测试</span>
                </div>
                <textarea
                  value={code}
                  onChange={(e) => setCode(e.target.value)}
                  rows={10}
                  spellCheck={false}
                  className="w-full rounded-xl border border-zinc-200 dark:border-zinc-800 bg-zinc-950 text-zinc-200 p-3.5 text-xs font-mono leading-relaxed focus:outline-none focus:border-zinc-400"
                />
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs font-medium text-zinc-600 dark:text-zinc-300 mb-1">默认验证输入 (JSON)</label>
                  <textarea
                    value={sampleJson}
                    onChange={(e) => setSampleJson(e.target.value)}
                    rows={3}
                    spellCheck={false}
                    className="w-full rounded-xl border border-zinc-200 dark:border-zinc-800 bg-zinc-50 dark:bg-zinc-900 p-2.5 text-xs font-mono"
                  />
                </div>
                <div className="flex flex-col justify-between gap-2">
                  <div>
                    <label className="block text-xs font-medium text-zinc-600 dark:text-zinc-300 mb-1">本次修改备注（可选）</label>
                    <input
                      value={saveNote}
                      onChange={(e) => setSaveNote(e.target.value)}
                      placeholder="例如：支持空数组边界处理"
                      className="w-full rounded-xl border border-zinc-200 dark:border-zinc-800 bg-zinc-50 dark:bg-zinc-900 px-3 py-2 text-xs"
                    />
                  </div>
                  <div className="flex justify-end">
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => void handleSaveUpdate()}
                      className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl bg-zinc-900 dark:bg-zinc-100 text-white dark:text-zinc-900 text-xs font-medium hover:opacity-90 disabled:opacity-40 transition"
                    >
                      <Save className="w-3.5 h-3.5" />
                      保存并热更新
                    </button>
                  </div>
                </div>
              </div>
            </div>

            {/* Interactive Sandbox Test Runner */}
            <div className="rounded-2xl border border-zinc-200 dark:border-zinc-800 bg-zinc-50/70 dark:bg-zinc-900/50 p-4 space-y-3">
              <div className="flex items-center justify-between">
                <div className="text-xs font-semibold text-zinc-800 dark:text-zinc-200">
                  沙箱单步试跑（直接运行上方当前代码）
                </div>
                <button
                  type="button"
                  disabled={testing}
                  onClick={() => void handleRunTest()}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-zinc-900 hover:bg-zinc-800 dark:bg-zinc-100 dark:hover:bg-zinc-200 text-white dark:text-zinc-900 text-xs font-medium disabled:opacity-40 transition"
                >
                  {testing ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Play className="w-3.5 h-3.5" />}
                  运行测试
                </button>
              </div>

              <textarea
                value={testInputJson}
                onChange={(e) => setTestInputJson(e.target.value)}
                rows={3}
                spellCheck={false}
                placeholder='输入测试参数 JSON，例如 {"values": [10, 20, 30]}'
                className="w-full rounded-xl border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-950 p-2.5 text-xs font-mono"
              />

              {testResult && (
                <div
                  className={`rounded-xl p-3 text-xs space-y-1.5 border ${
                    testResult.ok
                      ? 'bg-emerald-50/70 dark:bg-emerald-950/30 border-emerald-200 dark:border-emerald-800/60'
                      : 'bg-rose-50/80 dark:bg-rose-950/30 border-rose-200 dark:border-rose-800/60'
                  }`}
                >
                  <div className="flex items-center justify-between font-medium">
                    <span
                      className={`inline-flex items-center gap-1.5 ${
                        testResult.ok ? 'text-emerald-700 dark:text-emerald-300' : 'text-rose-700 dark:text-rose-300'
                      }`}
                    >
                      {testResult.ok ? <CheckCircle2 className="w-3.5 h-3.5" /> : <AlertCircle className="w-3.5 h-3.5" />}
                      {testResult.ok ? '沙箱执行成功' : '沙箱执行失败'}
                    </span>
                    {testResult.durationMs !== undefined && (
                      <span className="font-mono text-[11px] text-zinc-500">{testResult.durationMs}ms</span>
                    )}
                  </div>
                  <pre className="font-mono text-[11px] overflow-x-auto whitespace-pre-wrap text-zinc-800 dark:text-zinc-200">
                    {testResult.ok ? JSON.stringify(testResult.output, null, 2) : testResult.error}
                  </pre>
                </div>
              )}
            </div>
          </>
        )}

        {subTab === 'perms' && (
          <div className="max-w-xl space-y-4">
            {tool.tier !== 'L3_RELEASE' ? (
              <div className="rounded-2xl border border-amber-200 dark:border-amber-500/30 bg-amber-50/60 dark:bg-amber-950/20 p-4 text-xs text-amber-900 dark:text-amber-200 leading-relaxed">
                当前工具处于 <strong>{badge.text}</strong>，运行在完全零 I/O 的隔离纯函数 Worker 中（禁止文件系统、网络、环境变量与随机源）。
                如需通过 <code className="font-mono">broker.fs</code> 或 <code className="font-mono">broker.http</code> 访问受控资源，可先在下方预设权限清单，然后点击右上角升级至 <strong>L3 正式插件</strong>。
              </div>
            ) : (
              <div className="rounded-2xl border border-emerald-200 dark:border-emerald-500/30 bg-emerald-50/60 dark:bg-emerald-950/20 p-4 text-xs text-emerald-900 dark:text-emerald-200 leading-relaxed">
                当前工具运行在 <strong>L3 零信任资源代理（HostResourceBroker）</strong> 内：仅允许访问下方明确白名单内的工作区相对路径与 HTTPS 域名，自动拦截越界路径与内网 SSRF。
              </div>
            )}

            <div className="space-y-3 text-xs">
              <div>
                <label className="block font-medium text-zinc-700 dark:text-zinc-300 mb-1">
                  允许读取的工作区相对路径（每行一个，如 <code className="font-mono">.</code> 或 <code className="font-mono">data</code>）
                </label>
                <textarea
                  value={fsReadText}
                  onChange={(e) => setFsReadText(e.target.value)}
                  rows={2}
                  className="w-full rounded-xl border border-zinc-200 dark:border-zinc-800 bg-zinc-50 dark:bg-zinc-900 p-2.5 font-mono"
                />
              </div>
              <div>
                <label className="block font-medium text-zinc-700 dark:text-zinc-300 mb-1">
                  允许写入的工作区相对路径（留空则只读，如 <code className="font-mono">output</code>）
                </label>
                <textarea
                  value={fsWriteText}
                  onChange={(e) => setFsWriteText(e.target.value)}
                  rows={2}
                  className="w-full rounded-xl border border-zinc-200 dark:border-zinc-800 bg-zinc-50 dark:bg-zinc-900 p-2.5 font-mono"
                />
              </div>
              <div>
                <label className="block font-medium text-zinc-700 dark:text-zinc-300 mb-1">
                  允许访问的 HTTPS 域名白名单（留空则断网，如 <code className="font-mono">api.github.com</code>）
                </label>
                <textarea
                  value={hostsText}
                  onChange={(e) => setHostsText(e.target.value)}
                  rows={2}
                  className="w-full rounded-xl border border-zinc-200 dark:border-zinc-800 bg-zinc-50 dark:bg-zinc-900 p-2.5 font-mono"
                />
              </div>
              <div>
                <label className="block font-medium text-zinc-700 dark:text-zinc-300 mb-1">执行超时限制 (ms)</label>
                <input
                  type="number"
                  min={500}
                  value={timeoutMs}
                  onChange={(e) => setTimeoutMs(Number(e.target.value))}
                  className="w-36 rounded-xl border border-zinc-200 dark:border-zinc-800 bg-zinc-50 dark:bg-zinc-900 px-3 py-1.5 font-mono"
                />
              </div>

              {tool.tier === 'L3_RELEASE' && (
                <div className="pt-2">
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => void handleSaveUpdate()}
                    className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl bg-zinc-900 dark:bg-zinc-100 text-white dark:text-zinc-900 text-xs font-medium disabled:opacity-40"
                  >
                    <Save className="w-3.5 h-3.5" />
                    保存权限并热更新
                  </button>
                </div>
              )}
            </div>
          </div>
        )}

        {subTab === 'history' && (
          <div className="space-y-3 max-w-2xl">
            <div className="rounded-xl border border-emerald-200 dark:border-emerald-800/60 bg-emerald-50/50 dark:bg-emerald-950/20 px-4 py-3 flex items-center justify-between text-xs">
              <div className="flex items-center gap-2">
                <span className="font-mono font-semibold text-emerald-700 dark:text-emerald-300">v{tool.version}</span>
                <span className="px-1.5 py-0.5 rounded bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 text-[10px]">
                  当前生效
                </span>
              </div>
              <span className="text-zinc-400 text-[11px]">
                {tool.updatedAt ? new Date(tool.updatedAt).toLocaleString() : ''}
              </span>
            </div>

            {!tool.versions || tool.versions.length === 0 ? (
              <div className="text-xs text-zinc-400 text-center py-10">
                暂无历史版本记录。每次编辑源码、调整权限或升级等级时都会自动留存快照，支持一键回滚。
              </div>
            ) : (
              tool.versions.map((ver) => {
                const vBadge = tierMeta(ver.tier);
                return (
                  <div
                    key={`${ver.version}-${ver.savedAt}`}
                    className="rounded-xl border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 p-4 space-y-2.5 text-xs"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex items-center gap-2 flex-wrap">
                        <span className="font-mono font-semibold text-zinc-900 dark:text-zinc-100">v{ver.version}</span>
                        <span className={`text-[10px] px-1.5 py-0.5 rounded-full ${vBadge.cls}`}>{vBadge.text}</span>
                        {ver.note && <span className="text-zinc-500">{ver.note}</span>}
                      </div>
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => void handleRollback(ver.version)}
                        className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg border border-zinc-200 dark:border-zinc-700 text-zinc-700 dark:text-zinc-200 hover:bg-zinc-100 dark:hover:bg-zinc-800 disabled:opacity-40 transition"
                      >
                        <RotateCcw className="w-3 h-3" />
                        回滚到此版本
                      </button>
                    </div>
                    <pre className="rounded-lg bg-zinc-950 text-zinc-300 p-2.5 text-[11px] font-mono overflow-x-auto max-h-36">
                      {ver.sourceCode}
                    </pre>
                    <div className="text-[10px] text-zinc-400 flex items-center justify-between font-mono">
                      <span>digest: {ver.digest.slice(0, 14)}</span>
                      <span>{new Date(ver.savedAt).toLocaleString()}</span>
                    </div>
                  </div>
                );
              })
            )}
          </div>
        )}
      </div>
    </div>
  );
}
