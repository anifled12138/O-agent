import { useCallback, useEffect, useState } from 'react';
import {
  GitFork,
  Hammer,
  BookOpen,
  Server,
  Sparkles,
  Activity,
  Lock,
} from 'lucide-react';
import {
  apiFetch,
  getAuthToken,
  setAuthToken,
  type CapabilityContract,
  type EvalReport,
  type HealthInfo,
  type HotSwapRecord,
  type ProviderItem,
  type RuntimeNodeInfo,
  type TaskRecord,
  type WikiEntry,
} from './api';
import { TaskStudioView } from './views/TaskStudioView';
import { CapabilityForgeView } from './views/CapabilityForgeView';
import { WikiView } from './views/WikiView';
import { EvolutionNodesView } from './views/EvolutionNodesView';

type TabKey = 'studio' | 'forge' | 'wiki' | 'nodes';

export default function App() {
  const [tab, setTab] = useState<TabKey>('studio');
  const [health, setHealth] = useState<HealthInfo | null>(null);
  const [nodes, setNodes] = useState<RuntimeNodeInfo[]>([]);
  const [tasks, setTasks] = useState<TaskRecord[]>([]);
  const [selectedTaskId, setSelectedTaskId] = useState<string | null>(null);
  const [capabilities, setCapabilities] = useState<CapabilityContract[]>([]);
  const [hotSwaps, setHotSwaps] = useState<HotSwapRecord[]>([]);
  const [wikiEntries, setWikiEntries] = useState<WikiEntry[]>([]);
  const [providers, setProviders] = useState<ProviderItem[]>([]);
  const [experiments, setExperiments] = useState<EvalReport[]>([]);
  const [toast, setToast] = useState<{ msg: string; kind: 'ok' | 'err' } | null>(null);
  const [needsAuth, setNeedsAuth] = useState(false);
  const [tokenInput, setTokenInput] = useState(getAuthToken());

  const showToast = useCallback((msg: string, kind: 'ok' | 'err' = 'ok') => {
    setToast({ msg, kind });
    setTimeout(() => setToast(null), 4200);
  }, []);

  const refreshAll = useCallback(async () => {
    try {
      const h = await apiFetch<HealthInfo>('/api/v2/health');
      setHealth(h);
      const [nodesRes, tasksRes, capsRes, wikiRes, provRes, evalRes] = await Promise.all([
        apiFetch<{ nodes: RuntimeNodeInfo[] }>('/api/v2/nodes'),
        apiFetch<{ tasks: TaskRecord[] }>('/api/v2/tasks'),
        apiFetch<{ activeCapabilities: CapabilityContract[]; hotSwapHistory: HotSwapRecord[] }>('/api/v2/capabilities'),
        apiFetch<{ entries: WikiEntry[] }>('/api/v2/wiki'),
        apiFetch<{ providers: ProviderItem[] }>('/api/v2/providers'),
        apiFetch<{ experiments: EvalReport[] }>('/api/v2/eval/overview'),
      ]);
      setNeedsAuth(false);
      setNodes(nodesRes.nodes);
      setTasks(tasksRes.tasks);
      setCapabilities(capsRes.activeCapabilities);
      setHotSwaps(capsRes.hotSwapHistory);
      setWikiEntries(wikiRes.entries);
      setProviders(provRes.providers);
      setExperiments(evalRes.experiments);
    } catch (err) {
      if (err instanceof Error && err.message.includes('Unauthorized')) {
        setNeedsAuth(true);
      }
    }
  }, []);

  useEffect(() => {
    void refreshAll();
    const id = setInterval(() => void refreshAll(), 12000);
    return () => clearInterval(id);
  }, [refreshAll]);

  async function handleSeedDemo() {
    try {
      const res = await apiFetch<{ task: TaskRecord }>('/api/v2/demo/seed', { method: 'POST' });
      await refreshAll();
      setSelectedTaskId(res.task.id);
      setTab('studio');
      showToast('已载入完整演示场景：L3 自举插件 + 并行 ReAct-DAG + 不可逆门禁 + Domain Wiki 稳定词条');
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), 'err');
    }
  }

  if (needsAuth) {
    return (
      <div className="min-h-screen bg-[#09090b] flex items-center justify-center p-4">
        <div className="w-full max-w-sm rounded-2xl border border-white/10 bg-[#111114] p-6 space-y-4 shadow-2xl">
          <div className="flex items-center gap-2 text-zinc-100 font-semibold">
            <Lock className="w-5 h-5 text-indigo-400" />
            Harness V2 云端认证
          </div>
          <p className="text-xs text-zinc-400">请输入服务器配置的 `HARNESS_AUTH_TOKEN` 访问令牌。</p>
          <input
            type="password"
            value={tokenInput}
            onChange={(e) => setTokenInput(e.target.value)}
            placeholder="Bearer Token"
            className="w-full rounded-lg bg-zinc-950 border border-white/10 px-3 py-2 text-sm text-zinc-100"
          />
          <button
            onClick={() => {
              setAuthToken(tokenInput.trim());
              void refreshAll();
            }}
            className="w-full py-2 rounded-lg bg-indigo-500 hover:bg-indigo-400 text-xs font-semibold text-white"
          >
            登录工作台
          </button>
        </div>
      </div>
    );
  }

  const navItems: Array<{ key: TabKey; label: string; icon: typeof GitFork }> = [
    { key: 'studio', label: '任务 & DAG', icon: GitFork },
    { key: 'forge', label: '能力自举工坊', icon: Hammer },
    { key: 'wiki', label: '领域 Wiki 库', icon: BookOpen },
    { key: 'nodes', label: '云边节点 & 评测', icon: Server },
  ];

  return (
    <div className="min-h-screen bg-[#09090b] text-zinc-100 flex flex-col">
      {/* Subtle Top Radial Glow */}
      <div className="pointer-events-none fixed inset-x-0 top-0 h-44 bg-[radial-gradient(ellipse_at_top,rgba(99,102,241,0.14),transparent_65%)]" />

      {/* Top Header */}
      <header className="sticky top-0 z-30 border-b border-white/[0.07] bg-[#09090b]/85 backdrop-blur-md">
        <div className="max-w-[1600px] mx-auto px-4 h-14 flex items-center justify-between gap-4">
          <div className="flex items-center gap-6">
            <div className="flex items-center gap-2.5">
              <div className="w-7 h-7 rounded-lg bg-gradient-to-br from-indigo-500 to-emerald-400 flex items-center justify-center font-mono text-xs font-bold text-zinc-950">
                H2
              </div>
              <div>
                <div className="text-sm font-semibold tracking-tight leading-none">O-Agent Harness V2</div>
                <div className="text-[10px] text-zinc-500 font-mono mt-0.5">Microkernel · Self-Bootstrap · Cloud/Local</div>
              </div>
            </div>

            <nav className="hidden md:flex items-center gap-1">
              {navItems.map((item) => {
                const Icon = item.icon;
                const active = tab === item.key;
                return (
                  <button
                    key={item.key}
                    onClick={() => setTab(item.key)}
                    className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium transition ${
                      active
                        ? 'bg-white/[0.09] text-zinc-100 shadow-inner'
                        : 'text-zinc-400 hover:text-zinc-200 hover:bg-white/[0.04]'
                    }`}
                  >
                    <Icon className="w-3.5 h-3.5" />
                    {item.label}
                  </button>
                );
              })}
            </nav>
          </div>

          <div className="flex items-center gap-3">
            {health && (
              <div className="hidden sm:flex items-center gap-3 font-mono text-[11px] text-zinc-400 px-3 py-1 rounded-full border border-white/[0.08] bg-zinc-900/70">
                <span className="inline-flex items-center gap-1.5 text-emerald-400">
                  <Activity className="w-3 h-3" />
                  Epoch #{health.epochSnapshot.epoch}
                </span>
                <span>RAM {health.memoryMb.rss}MB</span>
                <span>Nodes {nodes.filter((n) => n.status !== 'offline').length}</span>
              </div>
            )}
            <button
              onClick={handleSeedDemo}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-indigo-500/15 hover:bg-indigo-500/25 border border-indigo-500/40 text-xs font-medium text-indigo-200 transition"
            >
              <Sparkles className="w-3.5 h-3.5" />
              载入演示场景
            </button>
          </div>
        </div>
      </header>

      {/* Main Content */}
      <main className="relative z-10 flex-1 max-w-[1600px] w-full mx-auto p-4 pb-20 md:pb-6 flex flex-col">
        {tab === 'studio' && (
          <TaskStudioView
            tasks={tasks}
            nodes={nodes}
            selectedTaskId={selectedTaskId}
            onSelectTask={setSelectedTaskId}
            onRefresh={refreshAll}
            onToast={showToast}
          />
        )}
        {tab === 'forge' && (
          <CapabilityForgeView
            epoch={health?.epochSnapshot.epoch ?? 0}
            activeLeaseCount={health?.epochSnapshot.activeLeaseCount ?? 0}
            capabilities={capabilities}
            hotSwapHistory={hotSwaps}
            onRefresh={refreshAll}
            onToast={showToast}
          />
        )}
        {tab === 'wiki' && (
          <WikiView
            entries={wikiEntries}
            onRefresh={refreshAll}
            onCompiledTask={(id) => {
              setSelectedTaskId(id);
              setTab('studio');
            }}
            onToast={showToast}
          />
        )}
        {tab === 'nodes' && (
          <EvolutionNodesView
            nodes={nodes}
            providers={providers}
            experiments={experiments}
            onRefresh={refreshAll}
            onToast={showToast}
          />
        )}
      </main>

      {/* Mobile Bottom Nav (Phone Remote Control Ready) */}
      <nav className="md:hidden fixed bottom-0 inset-x-0 z-30 border-t border-white/10 bg-[#09090b]/95 backdrop-blur-md grid grid-cols-4">
        {navItems.map((item) => {
          const Icon = item.icon;
          const active = tab === item.key;
          return (
            <button
              key={item.key}
              onClick={() => setTab(item.key)}
              className={`py-2.5 flex flex-col items-center gap-1 text-[10px] ${
                active ? 'text-indigo-400' : 'text-zinc-500'
              }`}
            >
              <Icon className="w-4 h-4" />
              {item.label}
            </button>
          );
        })}
      </nav>

      {/* Toast */}
      {toast && (
        <div
          className={`fixed bottom-16 md:bottom-5 right-5 z-50 max-w-md rounded-xl border px-4 py-2.5 text-xs shadow-2xl backdrop-blur-md ${
            toast.kind === 'err'
              ? 'bg-rose-950/90 border-rose-500/40 text-rose-100'
              : 'bg-zinc-900/95 border-indigo-500/40 text-zinc-100'
          }`}
        >
          {toast.msg}
        </div>
      )}
    </div>
  );
}
