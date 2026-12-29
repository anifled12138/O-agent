import { useEffect, useMemo, useState } from 'react';
import { Activity, KeyRound, Server, Clock } from 'lucide-react';
import {
  buildOrderedEnabledModels,
  type CloudLinkStatus,
  type ProviderItem,
  type RuntimeNodeInfo,
} from '../api';
import { ProviderSidebar, type ProviderSidebarMode } from '../components/settings/ProviderSidebar';
import { ProviderDetailPane } from '../components/settings/ProviderDetailPane';
import { GlobalModelsOverview } from '../components/settings/GlobalModelsOverview';
import { CloudDevicesPane } from '../components/settings/CloudDevicesPane';
import { AutomationsPane } from '../components/settings/AutomationsPane';
import { EvalHealthPane } from '../components/settings/EvalHealthPane';

export function SettingsPage({
  providers,
  modelOrder,
  nodes,
  runtimeKind,
  cloudLink,
  contractMock = false,
  onToggleContractMock = () => {},
  onOrderChanged,
  onPulledSession,
  onRefresh,
  onToast,
}: {
  providers: ProviderItem[];
  modelOrder: string[];
  nodes: RuntimeNodeInfo[];
  runtimeKind: 'cloud' | 'local';
  cloudLink: CloudLinkStatus | null;
  contractMock?: boolean;
  onToggleContractMock?: () => void;
  onOrderChanged: (nextOrder: string[]) => void;
  onPulledSession: (sessionId: string) => void;
  onRefresh: () => Promise<void>;
  onToast: (msg: string, err?: boolean) => void;
}) {
  const [section, setSection] = useState<'models' | 'devices' | 'automations' | 'eval'>('models');
  const [mode, setMode] = useState<ProviderSidebarMode>(providers.length > 0 ? 'overview' : 'create');
  const [selectedId, setSelectedId] = useState<string | null>(providers[0]?.id ?? null);

  const totalEnabledModels = useMemo(
    () => buildOrderedEnabledModels(providers, modelOrder).length,
    [providers, modelOrder],
  );

  useEffect(() => {
    if (providers.length === 0) {
      setSelectedId(null);
      setMode('create');
      return;
    }
    if (mode === 'provider' && (!selectedId || !providers.some((p) => p.id === selectedId))) {
      setSelectedId(providers[0].id);
    }
  }, [providers, selectedId, mode]);

  const selectedProvider = providers.find((p) => p.id === selectedId) ?? null;

  return (
    <div className="max-w-5xl w-full mx-auto px-6 py-7 space-y-6">
      {/* Header + Clean Section Switcher */}
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h1 className="text-xl font-semibold text-zinc-900 dark:text-zinc-100">设置与设备</h1>
          <p className="text-sm text-zinc-500 dark:text-zinc-400 mt-0.5">
            支持多 API 供应商独立拉取模型，在「全部已启用模型」中总览跨渠道模型并自由调整对话顺序。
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
          <button
            type="button"
            onClick={() => setSection('automations')}
            className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg font-medium transition ${
              section === 'automations'
                ? 'bg-white dark:bg-zinc-800 text-zinc-900 dark:text-zinc-100 shadow-2xs'
                : 'text-zinc-500 hover:text-zinc-800 dark:hover:text-zinc-200'
            }`}
          >
            <Clock className="w-3.5 h-3.5" />
            定时自动化
          </button>
          <button
            type="button"
            onClick={() => setSection('eval')}
            className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg font-medium transition ${
              section === 'eval'
                ? 'bg-white dark:bg-zinc-800 text-zinc-900 dark:text-zinc-100 shadow-2xs'
                : 'text-zinc-500 hover:text-zinc-800 dark:hover:text-zinc-200'
            }`}
          >
            <Activity className="w-3.5 h-3.5" />
            评测与健康
          </button>
        </div>
      </div>

      {/* Master-Detail Provider & Global Overview Panel */}
      {section === 'models' && (
        <div className="flex flex-col md:flex-row items-start gap-5">
          <ProviderSidebar
            providers={providers}
            mode={mode}
            selectedId={selectedId}
            totalEnabledModels={totalEnabledModels}
            onSelectOverview={() => setMode('overview')}
            onSelectProvider={(p) => {
              setSelectedId(p.id);
              setMode('provider');
            }}
            onCreateNew={() => setMode('create')}
          />

          {mode === 'overview' ? (
            <GlobalModelsOverview
              providers={providers}
              modelOrder={modelOrder}
              onOrderChanged={onOrderChanged}
              onJumpToProvider={(provId) => {
                setSelectedId(provId);
                setMode('provider');
              }}
              onRefresh={onRefresh}
              onToast={onToast}
            />
          ) : (
            <ProviderDetailPane
              provider={mode === 'create' ? null : selectedProvider}
              isCreatingNew={mode === 'create'}
              onSaved={async (savedId) => {
                setSelectedId(savedId);
                setMode('provider');
                await onRefresh();
              }}
              onDeleted={async () => {
                setSelectedId(null);
                setMode('overview');
                await onRefresh();
              }}
              onToast={onToast}
            />
          )}
        </div>
      )}

      {/* Connected Devices & Cloud Tunnel Panel */}
      {section === 'devices' && (
        <CloudDevicesPane
          runtimeKind={runtimeKind}
          nodes={nodes}
          cloudLink={cloudLink}
          onRefresh={onRefresh}
          onPulledSession={onPulledSession}
          onToast={onToast}
        />
      )}

      {/* Scheduled Automations Panel */}
      {section === 'automations' && (
        <AutomationsPane onOpenSession={onPulledSession} onToast={onToast} />
      )}

      {/* E2E Benchmarks & Deployment Health (Track 7 Contract) */}
      {section === 'eval' && (
        <EvalHealthPane
          runtimeKind={runtimeKind}
          contractMock={contractMock}
          onToggleContractMock={onToggleContractMock}
        />
      )}
    </div>
  );
}
