import { useState } from 'react';
import {
  Hammer,
  ArrowRight,
  ShieldCheck,
  RotateCcw,
  Layers,
  Zap,
  CheckCircle2,
} from 'lucide-react';
import { apiFetch, type CapabilityContract, type HotSwapRecord } from '../api';

const DEFAULT_FORGE_CODE = `(input) => {
  const nums = Array.isArray(input.values) ? input.values.map(Number) : [];
  const sum = nums.reduce((a, b) => a + b, 0);
  return { count: nums.length, sum, avg: nums.length ? Number((sum / nums.length).toFixed(2)) : 0 };
}`;

export function CapabilityForgeView({
  epoch,
  activeLeaseCount,
  capabilities,
  hotSwapHistory,
  onRefresh,
  onToast,
}: {
  epoch: number;
  activeLeaseCount: number;
  capabilities: CapabilityContract[];
  hotSwapHistory: HotSwapRecord[];
  onRefresh: () => Promise<void>;
  onToast: (msg: string, kind?: 'ok' | 'err') => void;
}) {
  const [name, setName] = useState('stats_aggregator');
  const [desc, setDesc] = useState('Deterministic numeric summary calculator');
  const [code, setCode] = useState(DEFAULT_FORGE_CODE);
  const [sampleJson, setSampleJson] = useState('{"values":[10, 20, 30, 40]}');
  const [busy, setBusy] = useState(false);

  async function handleForgeL1() {
    setBusy(true);
    try {
      const sample = JSON.parse(sampleJson) as Record<string, unknown>;
      await apiFetch('/api/v2/capabilities/forge-l1', {
        method: 'POST',
        body: JSON.stringify({
          name: name.trim(),
          description: desc.trim(),
          sourceCode: code,
          sampleInputs: [{ input: sample, isHoldout: false }],
        }),
      });
      await onRefresh();
      onToast(`L1 Fragment "${name}" 已通过静态安全审计并在纯函数 Worker 中完成挂载`);
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), 'err');
    } finally {
      setBusy(false);
    }
  }

  async function handlePromoteL2(id: string) {
    setBusy(true);
    try {
      const res = await apiFetch<{ replayReport: { passedSamples: number; totalSamples: number }; hotSwap: HotSwapRecord }>(
        `/api/v2/capabilities/${id}/promote-l2`,
        { method: 'POST', body: JSON.stringify({}) },
      );
      await onRefresh();
      onToast(
        `证据回放门控通过 (${res.replayReport.passedSamples}/${res.replayReport.totalSamples})，已原子热挂载为 L2 Capsule (Epoch #${res.hotSwap.toEpoch})`,
      );
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), 'err');
    } finally {
      setBusy(false);
    }
  }

  async function handlePromoteL3(id: string) {
    setBusy(true);
    try {
      const res = await apiFetch<{ hotSwap: HotSwapRecord }>(`/api/v2/capabilities/${id}/promote-l3`, {
        method: 'POST',
        body: JSON.stringify({
          approved: true,
          permissions: { fsReadPaths: ['.'], fsWritePaths: ['output'], netHttpsHosts: [] },
        }),
      });
      await onRefresh();
      onToast(
        `权限清单已授权并接入零信任 Broker，2PC 热切换耗时 ${res.hotSwap.commitLatencyMs}ms (Epoch #${res.hotSwap.toEpoch})`,
      );
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), 'err');
    } finally {
      setBusy(false);
    }
  }

  async function handleRollback(capId: string, targetDigest: string) {
    setBusy(true);
    try {
      await apiFetch(`/api/v2/capabilities/${capId}/rollback`, {
        method: 'POST',
        body: JSON.stringify({ targetDigest }),
      });
      await onRefresh();
      onToast('已通过不可变历史快照完成 O(1) 秒级热回滚');
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), 'err');
    } finally {
      setBusy(false);
    }
  }

  const tierBadge = (tier: string) => {
    if (tier === 'L3_RELEASE') return 'bg-emerald-500/15 text-emerald-300 border-emerald-500/30';
    if (tier === 'L2_CAPSULE') return 'bg-indigo-500/15 text-indigo-300 border-indigo-500/30';
    if (tier === 'L1_FRAGMENT') return 'bg-amber-500/15 text-amber-300 border-amber-500/30';
    return 'bg-zinc-800 text-zinc-400 border-zinc-700';
  };

  return (
    <div className="space-y-4">
      {/* Live Epoch & 3-Tier Funnel Banner */}
      <div className="rounded-xl border border-white/[0.08] bg-[#111114] p-4 flex flex-wrap items-center justify-between gap-4">
        <div className="flex items-center gap-3 text-xs">
          <div className="px-3 py-1.5 rounded-lg bg-amber-500/10 border border-amber-500/25 text-amber-200 font-medium">
            L1 Fragment · 纯函数 Worker
          </div>
          <ArrowRight className="w-4 h-4 text-zinc-600" />
          <div className="px-3 py-1.5 rounded-lg bg-indigo-500/10 border border-indigo-500/25 text-indigo-200 font-medium">
            L2 Capsule · 证据回放门控
          </div>
          <ArrowRight className="w-4 h-4 text-zinc-600" />
          <div className="px-3 py-1.5 rounded-lg bg-emerald-500/10 border border-emerald-500/25 text-emerald-200 font-medium">
            L3 Release · 零信任 Broker + 2PC 热挂载
          </div>
        </div>
        <div className="flex items-center gap-4 font-mono text-xs">
          <span className="text-zinc-400">
            Registry Epoch: <strong className="text-indigo-300">#{epoch}</strong>
          </span>
          <span className="text-zinc-400">
            Active Leases: <strong className="text-emerald-300">{activeLeaseCount}</strong>
          </span>
        </div>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-12 gap-4">
        {/* Left: Live L1 Capability Forge Workbench */}
        <div className="lg:col-span-5 rounded-xl border border-white/[0.08] bg-[#111114] p-4 space-y-3">
          <div className="text-sm font-semibold text-zinc-100 flex items-center gap-2">
            <Hammer className="w-4 h-4 text-indigo-400" />
            现场自举新能力（L1 Fragment 工坊）
          </div>
          <div className="grid grid-cols-2 gap-2">
            <input
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="能力名称"
              className="rounded-lg bg-zinc-950 border border-white/10 px-3 py-1.5 text-xs font-mono text-zinc-100"
            />
            <input
              value={desc}
              onChange={(e) => setDesc(e.target.value)}
              placeholder="用途描述"
              className="rounded-lg bg-zinc-950 border border-white/10 px-3 py-1.5 text-xs text-zinc-100"
            />
          </div>
          <div>
            <div className="text-[11px] text-zinc-400 mb-1">纯函数源码（禁止 fs / net / env / Math.random / Date）</div>
            <textarea
              value={code}
              onChange={(e) => setCode(e.target.value)}
              rows={7}
              className="w-full rounded-lg bg-zinc-950 border border-white/10 p-3 text-xs font-mono text-emerald-300 focus:outline-none focus:border-indigo-500"
            />
          </div>
          <div>
            <div className="text-[11px] text-zinc-400 mb-1">验证样本输入（JSON）</div>
            <input
              value={sampleJson}
              onChange={(e) => setSampleJson(e.target.value)}
              className="w-full rounded-lg bg-zinc-950 border border-white/10 px-3 py-1.5 text-xs font-mono text-zinc-200"
            />
          </div>
          <button
            onClick={handleForgeL1}
            disabled={busy}
            className="w-full py-2 rounded-lg bg-indigo-500 hover:bg-indigo-400 disabled:opacity-40 text-xs font-medium text-white transition"
          >
            静态安全审计 + Worker 沙箱验证并热挂载 L1
          </button>
        </div>

        {/* Right: Active Capability Registry + Hot-Swap History */}
        <div className="lg:col-span-7 space-y-4">
          <div className="rounded-xl border border-white/[0.08] bg-[#111114] p-4">
            <div className="text-sm font-semibold text-zinc-100 flex items-center gap-2 mb-3">
              <Layers className="w-4 h-4 text-emerald-400" />
              能力注册表 ({capabilities.length})
            </div>
            <div className="space-y-2.5 max-h-[340px] overflow-y-auto pr-1">
              {capabilities.map((cap) => (
                <div
                  key={cap.id}
                  className="rounded-lg border border-white/[0.07] bg-zinc-950/70 p-3 flex flex-wrap items-center justify-between gap-3"
                >
                  <div className="min-w-0">
                    <div className="flex items-center gap-2">
                      <span className="font-mono text-xs font-semibold text-zinc-100">{cap.name}</span>
                      <span className={`text-[10px] font-mono px-2 py-0.5 rounded-full border ${tierBadge(cap.tier)}`}>
                        {cap.tier}
                      </span>
                      <span className="font-mono text-[10px] text-zinc-500">v{cap.version}</span>
                      <span className="font-mono text-[10px] text-sky-400">{cap.runtimeScope}</span>
                    </div>
                    <div className="text-xs text-zinc-400 mt-0.5">{cap.description}</div>
                    <div className="font-mono text-[10px] text-zinc-500 mt-1">
                      digest: {cap.digest.slice(0, 22)}… · evidence: {cap.evidenceCount}
                    </div>
                  </div>

                  <div className="flex items-center gap-2 shrink-0">
                    {cap.tier === 'L1_FRAGMENT' && (
                      <button
                        onClick={() => handlePromoteL2(cap.id)}
                        disabled={busy}
                        className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-indigo-500/20 hover:bg-indigo-500/30 border border-indigo-500/40 text-xs text-indigo-200"
                      >
                        <Zap className="w-3 h-3" />
                        回放验证 → L2
                      </button>
                    )}
                    {cap.tier === 'L2_CAPSULE' && (
                      <button
                        onClick={() => handlePromoteL3(cap.id)}
                        disabled={busy}
                        className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-emerald-500/20 hover:bg-emerald-500/30 border border-emerald-500/40 text-xs text-emerald-200"
                      >
                        <ShieldCheck className="w-3 h-3" />
                        审批热挂载 → L3
                      </button>
                    )}
                    {cap.tier === 'L3_RELEASE' && (
                      <span className="inline-flex items-center gap-1 text-xs text-emerald-400">
                        <CheckCircle2 className="w-3.5 h-3.5" />
                        正式隔离运行中
                      </span>
                    )}
                  </div>
                </div>
              ))}
            </div>
          </div>

          {/* 2PC Atomic Hot-Swap History */}
          <div className="rounded-xl border border-white/[0.08] bg-[#111114] p-4">
            <div className="text-xs font-semibold text-zinc-300 mb-2.5">
              两阶段原子热挂载审计日志（2PC Commit & Rollback）
            </div>
            {hotSwapHistory.length === 0 ? (
              <div className="text-xs text-zinc-500">尚无热挂载记录。晋升任意能力至 L2/L3 后可查看提交时延并一键回滚。</div>
            ) : (
              <div className="space-y-2 max-h-44 overflow-y-auto">
                {[...hotSwapHistory].reverse().map((rec) => (
                  <div
                    key={rec.id}
                    className="flex flex-wrap items-center justify-between gap-2 text-xs rounded-lg bg-zinc-950/80 border border-white/[0.06] px-3 py-2"
                  >
                    <div className="font-mono text-[11px] text-zinc-300">
                      Epoch #{rec.fromEpoch} → <span className="text-indigo-300">#{rec.toEpoch}</span> ·{' '}
                      <span className="text-emerald-400">{rec.commitLatencyMs}ms</span> · drained:{' '}
                      {rec.activeLeasesDrained}
                    </div>
                    {rec.fromDigest && (
                      <button
                        onClick={() => handleRollback(rec.capabilityId, rec.fromDigest!)}
                        disabled={busy}
                        className="inline-flex items-center gap-1 text-[11px] text-amber-300 hover:text-amber-200"
                      >
                        <RotateCcw className="w-3 h-3" />
                        回滚至上一不可变版本
                      </button>
                    )}
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
