import { useEffect, useState } from 'react';
import { Cloud, Laptop, Copy, Check, KeyRound, Server } from 'lucide-react';
import type { ProviderItem, RuntimeNodeInfo } from '../api';
import { ProviderSidebar } from '../components/settings/ProviderSidebar';
import { ProviderDetailPane } from '../components/settings/ProviderDetailPane';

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
  const [section, setSection] = useState<'models' | 'devices'>('models');
  const [selectedId, setSelectedId] = useState<string | null>(providers[0]?.id ?? null);
  const [isCreatingNew, setIsCreatingNew] = useState<boolean>(providers.length === 0);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    if (providers.length === 0) {
      setSelectedId(null);
      setIsCreatingNew(true);
      return;
    }
    if (!isCreatingNew && (!selectedId || !providers.some((p) => p.id === selectedId))) {
      setSelectedId(providers[0].id);
    }
  }, [providers, selectedId, isCreatingNew]);

  const selectedProvider = providers.find((p) => p.id === selectedId) ?? null;
  const wsUrl = `${window.location.protocol === 'https:' ? 'wss' : 'ws'}://${window.location.host}/ws/node`;
  const pairCmd = `HARNESS_CLOUD_WS=${wsUrl} npm --workspace @harness/local-daemon run dev`;

  return (
    <div className="max-w-5xl w-full mx-auto px-6 py-7 space-y-6">
      {/* Header + Clean Section Switcher */}
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h1 className="text-xl font-semibold text-zinc-900 dark:text-zinc-100">设置与设备</h1>
          <p className="text-sm text-zinc-500 dark:text-zinc-400 mt-0.5">
            管理大模型供应商、拉取并配置每个模型的名称与能力，以及查看云端与本地执行设备。
          </p>
        </div>

        <div className="inline-flex items-center gap-1 p-1 rounded-xl bg-zinc-100 dark:bg-zinc-900 border border-zinc-200/80 dark:border-zinc-800 text-xs">
          <button
            type="button"
            onClick={() => setSection('models')}
            className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg font-medium transition ${
              section === 'models'
                ? 'bg-white dark:bg-zinc-800 text-zinc-900 dark:text-zinc-100 shadow-2xs'
                : 'text-zinc-500 hover:text-zinc-800 dark:hover:text-zinc-200'
            }`}
          >
            <KeyRound className="w-3.5 h-3.5" />
            模型与供应商
          </button>
          <button
            type="button"
            onClick={() => setSection('devices')}
            className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg font-medium transition ${
              section === 'devices'
                ? 'bg-white dark:bg-zinc-800 text-zinc-900 dark:text-zinc-100 shadow-2xs'
                : 'text-zinc-500 hover:text-zinc-800 dark:hover:text-zinc-200'
            }`}
          >
            <Server className="w-3.5 h-3.5" />
            连接设备
          </button>
        </div>
      </div>

      {/* Master-Detail Provider & Model Panel */}
      {section === 'models' && (
        <div className="flex flex-col md:flex-row items-start gap-5">
          <ProviderSidebar
            providers={providers}
            selectedId={selectedId}
            isCreatingNew={isCreatingNew}
            onSelect={(p) => {
              setIsCreatingNew(false);
              setSelectedId(p.id);
            }}
            onCreateNew={() => setIsCreatingNew(true)}
          />
          <ProviderDetailPane
            provider={selectedProvider}
            isCreatingNew={isCreatingNew}
            onSaved={async (savedId) => {
              setIsCreatingNew(false);
              setSelectedId(savedId);
              await onRefresh();
            }}
            onDeleted={async () => {
              setSelectedId(null);
              await onRefresh();
            }}
            onToast={onToast}
          />
        </div>
      )}

      {/* Connected Devices Panel */}
      {section === 'devices' && (
        <section className="rounded-2xl border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 p-6 space-y-4">
          <div className="text-sm font-semibold text-zinc-900 dark:text-zinc-100">已连接的执行设备</div>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            {nodes.map((n) => (
              <div
                key={n.nodeId}
                className="rounded-xl border border-zinc-200 dark:border-zinc-800 bg-zinc-50 dark:bg-zinc-950 p-4 flex items-start gap-3"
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
                  <div className="text-xs text-zinc-400 font-mono mt-1 truncate">{n.os}</div>
                </div>
              </div>
            ))}
          </div>

          <div className="rounded-xl bg-zinc-50 dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-800 p-3.5 flex items-center justify-between gap-3">
            <div className="min-w-0 flex-1">
              <div className="text-xs text-zinc-500 mb-1">在本地电脑运行以下命令以接入云端远程控制：</div>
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
      )}
    </div>
  );
}
