import { useEffect, useMemo, useState } from 'react';
import { Activity, Archive, Bell, Blocks, Clock, Cpu, KeyRound, Palette, Server } from 'lucide-react';
import type { MountedUiPanelView } from '@harness/api-contracts';
import {
  buildOrderedEnabledModels,
  type CloudLinkStatus,
  type ProviderItem,
  type RuntimeNodeInfo,
} from '../api';
import type {
  AppearanceLibraryItem,
  AppearanceSettings,
  AppearanceStateResponse,
} from '../state/useAppearance';
import { ProviderSidebar, type ProviderSidebarMode } from '../components/settings/ProviderSidebar';
import { ProviderDetailPane } from '../components/settings/ProviderDetailPane';
import { GlobalModelsOverview } from '../components/settings/GlobalModelsOverview';
import { CloudDevicesPane } from '../components/settings/CloudDevicesPane';
import { AutomationsPane } from '../components/settings/AutomationsPane';
import { EvalHealthPane } from '../components/settings/EvalHealthPane';
import { TriggersNotificationsPane } from '../components/settings/TriggersNotificationsPane';
import { RuntimeOpsPane } from '../components/settings/RuntimeOpsPane';
import { BackupMigrationPane } from '../components/settings/BackupMigrationPane';
import { AppearancePane } from '../components/settings/AppearancePane';
import { ClientExtensionsPane } from '../components/settings/ClientExtensionsPane';
import { PluginSlotHost } from '../components/plugins/PluginSlotHost';
import { resolvePluginIcon } from '../components/plugins/pluginIconMap';
import { ImperativeExtensionView } from '../extensions/ExtensionOutlet';
import { useExtensionRegistry } from '../extensions/useExtensionRegistry';

type BuiltinSettingsSection =
  | 'models'
  | 'appearance'
  | 'extensions'
  | 'devices'
  | 'automations'
  | 'notifications'
  | 'ops'
  | 'backup'
  | 'eval';
type SettingsSection =
  | BuiltinSettingsSection
  | `plugin:${string}:${string}`
  | `ext:${string}`;

export function SettingsPage({
  initialSection,
  providers,
  modelOrder,
  nodes,
  runtimeKind,
  cloudLink,
  dark = false,
  onToggleDark,
  appearance,
  appearanceSaving = false,
  onUpdateAppearance,
  onRefreshAppearance,
  onUploadWallpaper,
  onLoadWallpaperLibrary,
  settingsPanels = [],
  onOrderChanged,
  onPulledSession,
  onReportPanelCrash = () => {},
  onResetPanelQuarantine = () => {},
  onRefresh,
  onToast,
}: {
  initialSection?: BuiltinSettingsSection;
  providers: ProviderItem[];
  modelOrder: string[];
  nodes: RuntimeNodeInfo[];
  runtimeKind: 'cloud' | 'local';
  cloudLink: CloudLinkStatus | null;
  dark?: boolean;
  onToggleDark?: () => void;
  appearance?: AppearanceStateResponse;
  appearanceSaving?: boolean;
  onUpdateAppearance?: (patch: Partial<AppearanceSettings>) => Promise<AppearanceStateResponse>;
  onRefreshAppearance?: () => Promise<void>;
  onUploadWallpaper?: (file: File) => Promise<{ path: string; name: string }>;
  onLoadWallpaperLibrary?: () => Promise<{ items: AppearanceLibraryItem[]; libraryDir: string; uploadedDir: string }>;
  settingsPanels?: MountedUiPanelView[];
  onOrderChanged: (nextOrder: string[]) => void;
  onPulledSession: (sessionId: string) => void;
  onReportPanelCrash?: (pluginId: string, panelId: string, reason: string) => void;
  onResetPanelQuarantine?: (pluginId: string, panelId: string) => void;
  onRefresh: () => Promise<void>;
  onToast: (msg: string, err?: boolean) => void;
}) {
  const [section, setSection] = useState<SettingsSection>(initialSection ?? 'models');
  const [mode, setMode] = useState<ProviderSidebarMode>(providers.length > 0 ? 'overview' : 'create');
  const [selectedId, setSelectedId] = useState<string | null>(providers[0]?.id ?? null);
  const extSnapshot = useExtensionRegistry();

  useEffect(() => {
    if (initialSection) setSection(initialSection);
  }, [initialSection]);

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
  const activePluginSettingsPanel = section.startsWith('plugin:')
    ? settingsPanels.find((p) => `plugin:${p.pluginId}:${p.panelId}` === section) ?? null
    : null;
  const activeClientExtTab = section.startsWith('ext:')
    ? extSnapshot.settingsTabs.find((t) => `ext:${t.key}` === section) ?? null
    : null;

  useEffect(() => {
    if (section.startsWith('plugin:') && !activePluginSettingsPanel) {
      setSection('models');
    } else if (section.startsWith('ext:') && !activeClientExtTab) {
      setSection('models');
    }
  }, [section, activePluginSettingsPanel, activeClientExtTab]);

  const navItems: Array<{ id: BuiltinSettingsSection; label: string; icon: typeof KeyRound }> = [
    { id: 'models', label: '模型', icon: KeyRound },
    { id: 'appearance', label: '外观', icon: Palette },
    { id: 'extensions', label: '扩展', icon: Blocks },
    { id: 'devices', label: '设备', icon: Server },
    { id: 'automations', label: '定时', icon: Clock },
    { id: 'notifications', label: '通知', icon: Bell },
    { id: 'ops', label: '监控', icon: Cpu },
    { id: 'backup', label: '备份', icon: Archive },
    { id: 'eval', label: '评测', icon: Activity },
  ];

  return (
    <div data-oa-region="settings" className="max-w-5xl w-full mx-auto px-6 py-7 space-y-6">
      {/* Header + Clean Section Switcher */}
      <div className="space-y-3">
        <h1 className="text-xl font-semibold text-zinc-900 dark:text-zinc-100">设置</h1>

        <div className="flex flex-wrap items-center gap-1 p-1 rounded-xl bg-zinc-100 dark:bg-zinc-900 border border-zinc-200/80 dark:border-zinc-800 text-xs w-fit max-w-full">
          {navItems.map(({ id, label, icon: Icon }) => (
            <button
              key={id}
              type="button"
              onClick={() => setSection(id)}
              className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg font-medium transition ${
                section === id
                  ? 'bg-white dark:bg-zinc-800 text-zinc-900 dark:text-zinc-100 shadow-2xs'
                  : 'text-zinc-500 hover:text-zinc-800 dark:hover:text-zinc-200'
              }`}
            >
              <Icon className="w-3.5 h-3.5" />
              {label}
            </button>
          ))}

          {extSnapshot.settingsTabs.map((tab) => {
            const key: SettingsSection = `ext:${tab.key}`;
            const Icon = resolvePluginIcon(tab.icon);
            return (
              <button
                key={key}
                type="button"
                onClick={() => setSection(key)}
                className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg font-medium transition ${
                  section === key
                    ? 'bg-white dark:bg-zinc-800 text-zinc-900 dark:text-zinc-100 shadow-2xs'
                    : 'text-zinc-500 hover:text-zinc-800 dark:hover:text-zinc-200'
                }`}
              >
                <Icon className="w-3.5 h-3.5" />
                {tab.title}
              </button>
            );
          })}

          {settingsPanels.map((panel) => {
            const key: SettingsSection = `plugin:${panel.pluginId}:${panel.panelId}`;
            const Icon = resolvePluginIcon(panel.icon);
            return (
              <button
                key={key}
                type="button"
                onClick={() => setSection(key)}
                className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg font-medium transition ${
                  section === key
                    ? 'bg-zinc-900 text-white dark:bg-zinc-100 dark:text-zinc-900 shadow-2xs'
                    : 'text-zinc-600 dark:text-zinc-300 hover:bg-zinc-200/60 dark:hover:bg-zinc-800'
                }`}
              >
                <Icon className="w-3.5 h-3.5" />
                {panel.title}
              </button>
            );
          })}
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

      {/* Native Upgrade-Proof Appearance & Wallpaper Panel */}
      {section === 'appearance' &&
        appearance &&
        onUpdateAppearance &&
        onRefreshAppearance &&
        onUploadWallpaper &&
        onLoadWallpaperLibrary && (
          <AppearancePane
            dark={dark}
            onToggleDark={onToggleDark ?? (() => {})}
            appearance={appearance}
            saving={appearanceSaving}
            onUpdateAppearance={onUpdateAppearance}
            onRefreshAppearance={onRefreshAppearance}
            onUploadWallpaper={onUploadWallpaper}
            onLoadLibrary={onLoadWallpaperLibrary}
            onToast={onToast}
          />
        )}

      {/* Open Client Extensions Runtime Manager */}
      {section === 'extensions' && <ClientExtensionsPane onToast={onToast} />}

      {/* Extension-Contributed Native Settings Tab */}
      {activeClientExtTab && (
        <div className="rounded-2xl border border-zinc-200/90 dark:border-zinc-800 bg-white/95 dark:bg-[#16161a]/95 p-5 min-h-[360px] flex flex-col">
          <ImperativeExtensionView
            renderKey={activeClientExtTab.key}
            render={activeClientExtTab.render}
          />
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

      {/* Track 10: Feishu / Telegram / WeCom Notifications & Inbound Triggers */}
      {section === 'notifications' && (
        <TriggersNotificationsPane
          onToast={onToast}
        />
      )}

      {/* Track 10: Runtime Observability, Token Usage & Subprocess Hygiene */}
      {section === 'ops' && (
        <RuntimeOpsPane
          onToast={onToast}
        />
      )}

      {/* Track 10: Full Consistent Backup & Atomic Master Secret Rotation */}
      {section === 'backup' && (
        <BackupMigrationPane
          onToast={onToast}
        />
      )}

      {/* E2E Benchmarks & Deployment Health (Track 7 Contract) */}
      {section === 'eval' && (
        <EvalHealthPane
          onToast={onToast}
        />
      )}

      {/* Track 8: Dynamic Mounted Settings Tab Plugin */}
      {activePluginSettingsPanel && (
        <div className="rounded-2xl border border-zinc-200/90 dark:border-zinc-800 bg-white dark:bg-[#16161a] overflow-hidden min-h-[420px] flex flex-col">
          <PluginSlotHost
            panel={activePluginSettingsPanel}
            dark={dark}
            onToast={onToast}
            onReportCrash={onReportPanelCrash}
            onResetQuarantine={onResetPanelQuarantine}
          />
        </div>
      )}
    </div>
  );
}
