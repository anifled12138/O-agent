import { useState } from 'react';
import {
  Cloud,
  Laptop,
  FlaskConical,
  KeyRound,
  Copy,
  Check,
  TrendingUp,
} from 'lucide-react';
import { apiFetch, type EvalReport, type ProviderItem, type RuntimeNodeInfo } from '../api';

export function EvolutionNodesView({
  nodes,
  providers,
  experiments,
  onRefresh,
  onToast,
}: {
  nodes: RuntimeNodeInfo[];
  providers: ProviderItem[];
  experiments: EvalReport[];
  onRefresh: () => Promise<void>;
  onToast: (msg: string, kind?: 'ok' | 'err') => void;
}) {
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState(false);
  const [provName, setProvName] = useState('DeepSeek V4');
  const [provKind, setProvKind] = useState('deepseek');
  const [provUrl, setProvUrl] = useState('https://api.deepseek.com/v1');
  const [provModel, setProvModel] = useState('deepseek-chat');
  const [provKey, setProvKey] = useState('');

  const wsUrl = `${window.location.protocol === 'https:' ? 'wss' : 'ws'}://${window.location.host}/ws/node`;
  const pairCmd = `HARNESS_CLOUD_WS=${wsUrl} npm --workspace @harness/local-daemon run dev`;

  async function handleRunAblation() {
    setBusy(true);
    try {
      await apiFetch('/api/v2/eval/experiments/run-ablation', { method: 'POST' });
      await onRefresh();
      onToast('配对 A/B 消融实验已完成，已计算 95% Bootstrap 置信区间与 Token 降幅');
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), 'err');
    } finally {
      setBusy(false);
    }
  }

  async function handleSaveProvider() {
    setBusy(true);
    try {
      await apiFetch('/api/v2/providers', {
        method: 'POST',
        body: JSON.stringify({
          name: provName,
          kind: provKind,
          baseUrl: provUrl,
          model: provModel,
          apiKey: provKey || undefined,
          isDefault: true,
        }),
      });
      setProvKey('');
      await onRefresh();
      onToast('模型 Provider 已加密保存（AES-256-GCM）并设为默认');
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), 'err');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="space-y-4">
      {/* Cloud & Local Nodes Topology */}
      <div className="rounded-xl border border-white/[0.08] bg-[#111114] p-4 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h2 className="text-sm font-semibold text-zinc-100">云边同构执行节点（Cloud + Local Daemons）</h2>
            <p className="text-xs text-zinc-400">
              本地电脑运行轻量 Daemon 通过加密 WSS 主动挂载到云端；不在电脑旁时可随时远程控制本地或一键移交云端接管。
            </p>
          </div>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-3">
          {nodes.map((n) => (
            <div key={n.nodeId} className="rounded-lg border border-white/[0.08] bg-zinc-950/80 p-3.5 space-y-2">
              <div className="flex items-center justify-between">
                <span className="inline-flex items-center gap-2 text-xs font-semibold text-zinc-100">
                  {n.kind === 'cloud' ? (
                    <Cloud className="w-4 h-4 text-sky-400" />
                  ) : (
                    <Laptop className="w-4 h-4 text-emerald-400" />
                  )}
                  {n.name}
                </span>
                <span
                  className={`text-[10px] font-mono px-2 py-0.5 rounded-full ${
                    n.status === 'online'
                      ? 'bg-emerald-500/15 text-emerald-300'
                      : n.status === 'busy'
                        ? 'bg-indigo-500/15 text-indigo-300'
                        : 'bg-zinc-800 text-zinc-500'
                  }`}
                >
                  {n.status}
                </span>
              </div>
              <div className="font-mono text-[11px] text-zinc-400 space-y-0.5">
                <div>id: {n.nodeId}</div>
                <div>os: {n.os} ({n.arch})</div>
                <div>epoch: #{n.capabilityEpoch} · active: {n.activeTaskIds.length}</div>
              </div>
            </div>
          ))}
        </div>

        <div className="rounded-lg bg-zinc-950 border border-white/[0.07] p-3 flex flex-wrap items-center justify-between gap-2">
          <div className="min-w-0">
            <div className="text-[11px] text-zinc-400 mb-0.5">在你的本地电脑执行以下命令，即可接入云端远程控制：</div>
            <code className="text-[11px] text-indigo-300 break-all">{pairCmd}</code>
          </div>
          <button
            onClick={() => {
              void navigator.clipboard.writeText(pairCmd);
              setCopied(true);
              setTimeout(() => setCopied(false), 1800);
            }}
            className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-zinc-900 border border-white/10 text-xs text-zinc-200 hover:bg-zinc-800 shrink-0"
          >
            {copied ? <Check className="w-3.5 h-3.5 text-emerald-400" /> : <Copy className="w-3.5 h-3.5" />}
            {copied ? '已复制' : '复制命令'}
          </button>
        </div>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-12 gap-4">
        {/* Evolution Lab: Paired A/B & Ablation */}
        <div className="lg:col-span-7 rounded-xl border border-white/[0.08] bg-[#111114] p-4 space-y-3">
          <div className="flex items-center justify-between">
            <div>
              <h2 className="text-sm font-semibold text-zinc-100 flex items-center gap-2">
                <FlaskConical className="w-4 h-4 text-indigo-400" />
                Evolution Lab · 配对 A/B 与消融评测台
              </h2>
              <p className="text-xs text-zinc-400">覆盖 Search / Office / General 基准，自动计算 95% Paired Bootstrap CI。</p>
            </div>
            <button
              onClick={handleRunAblation}
              disabled={busy}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-indigo-500 hover:bg-indigo-400 text-xs font-medium text-white"
            >
              <TrendingUp className="w-3.5 h-3.5" />
              运行配对消融实验
            </button>
          </div>

          {experiments.length === 0 ? (
            <div className="text-xs text-zinc-500 py-8 text-center">点击右上角按钮立即运行 Seed vs Harness V2 Full 配对评测。</div>
          ) : (
            <div className="space-y-3">
              {[...experiments].reverse().map((exp) => (
                <div key={exp.id} className="rounded-lg border border-white/[0.07] bg-zinc-950/80 p-3.5 space-y-2.5">
                  <div className="flex items-center justify-between">
                    <span className="text-xs font-semibold text-zinc-100">{exp.title}</span>
                    <span
                      className={`text-[10px] font-mono px-2 py-0.5 rounded-full ${
                        exp.summary?.recommendation === 'promote'
                          ? 'bg-emerald-500/15 text-emerald-300 border border-emerald-500/30'
                          : 'bg-rose-500/15 text-rose-300 border border-rose-500/30'
                      }`}
                    >
                      建议: {exp.summary?.recommendation ?? exp.status}
                    </span>
                  </div>
                  {exp.summary && (
                    <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 text-xs">
                      <div className="rounded bg-zinc-900/90 p-2">
                        <div className="text-[10px] text-zinc-500">Baseline → Candidate</div>
                        <div className="font-mono text-emerald-300 font-semibold mt-0.5">
                          {Math.round(exp.summary.baselinePassRate * 100)}% → {Math.round(exp.summary.candidatePassRate * 100)}%
                        </div>
                      </div>
                      <div className="rounded bg-zinc-900/90 p-2">
                        <div className="text-[10px] text-zinc-500">Token 降幅</div>
                        <div className="font-mono text-indigo-300 font-semibold mt-0.5">
                          -{Math.round(exp.summary.tokenReductionRatio * 100)}%
                        </div>
                      </div>
                      <div className="rounded bg-zinc-900/90 p-2">
                        <div className="text-[10px] text-zinc-500">95% Bootstrap CI</div>
                        <div className="font-mono text-zinc-200 mt-0.5">
                          [{exp.summary.bootstrapCi95[0]}, {exp.summary.bootstrapCi95[1]}]
                        </div>
                      </div>
                      <div className="rounded bg-zinc-900/90 p-2">
                        <div className="text-[10px] text-zinc-500">配对回归样本</div>
                        <div className="font-mono text-emerald-400 font-semibold mt-0.5">
                          {exp.summary.pairedRegressions}
                        </div>
                      </div>
                    </div>
                  )}
                </div>
              ))}
            </div>
          )}
        </div>

        {/* Encrypted Model Provider Vault */}
        <div className="lg:col-span-5 rounded-xl border border-white/[0.08] bg-[#111114] p-4 space-y-3">
          <div className="text-sm font-semibold text-zinc-100 flex items-center gap-2">
            <KeyRound className="w-4 h-4 text-amber-400" />
            模型路由与加密凭证库
          </div>
          <div className="space-y-2">
            <div className="grid grid-cols-2 gap-2">
              <input
                value={provName}
                onChange={(e) => setProvName(e.target.value)}
                placeholder="显示名称"
                className="rounded-lg bg-zinc-950 border border-white/10 px-2.5 py-1.5 text-xs text-zinc-100"
              />
              <select
                value={provKind}
                onChange={(e) => setProvKind(e.target.value)}
                className="rounded-lg bg-zinc-950 border border-white/10 px-2.5 py-1.5 text-xs text-zinc-100"
              >
                <option value="deepseek">DeepSeek (Prefix Cache)</option>
                <option value="openai">OpenAI</option>
                <option value="anthropic">Anthropic</option>
                <option value="openai-compatible">OpenAI Compatible</option>
                <option value="mock">Mock Simulator</option>
              </select>
            </div>
            <input
              value={provUrl}
              onChange={(e) => setProvUrl(e.target.value)}
              placeholder="Base URL"
              className="w-full rounded-lg bg-zinc-950 border border-white/10 px-2.5 py-1.5 text-xs font-mono text-zinc-200"
            />
            <div className="grid grid-cols-2 gap-2">
              <input
                value={provModel}
                onChange={(e) => setProvModel(e.target.value)}
                placeholder="Model ID"
                className="rounded-lg bg-zinc-950 border border-white/10 px-2.5 py-1.5 text-xs font-mono text-zinc-200"
              />
              <input
                type="password"
                value={provKey}
                onChange={(e) => setProvKey(e.target.value)}
                placeholder="API Key (AES-256-GCM)"
                className="rounded-lg bg-zinc-950 border border-white/10 px-2.5 py-1.5 text-xs text-zinc-200"
              />
            </div>
            <button
              onClick={handleSaveProvider}
              disabled={busy}
              className="w-full py-1.5 rounded-lg bg-zinc-100 hover:bg-white text-xs font-semibold text-zinc-950 transition"
            >
              保存并设为默认 Provider
            </button>
          </div>

          <div className="space-y-1.5 pt-2 border-t border-white/[0.06]">
            {providers.map((p) => (
              <div
                key={p.id}
                className="flex items-center justify-between text-xs rounded-lg bg-zinc-950/70 px-3 py-2 border border-white/[0.05]"
              >
                <div className="min-w-0">
                  <div className="font-medium text-zinc-200 truncate">{p.name}</div>
                  <div className="font-mono text-[10px] text-zinc-500">{p.kind} · {p.model}</div>
                </div>
                {p.isDefault && (
                  <span className="text-[10px] px-2 py-0.5 rounded bg-indigo-500/20 text-indigo-300 shrink-0">默认</span>
                )}
              </div>
            ))}
          </div>
        </div>
      </div>
    </div>
  );
}
