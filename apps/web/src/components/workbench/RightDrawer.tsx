import { lazy, Suspense } from 'react';
import { Activity, GitCompareArrows, Globe, Terminal, X } from 'lucide-react';
import type { MountedUiPanelView } from '@harness/api-contracts';
import type { ChatSession, ContextRecoveryReport } from '../../api';
import type { BuiltinDrawerTab, RightDrawerTab } from '../../state/useWorkbenchUI';
import { DiffReviewPane } from './DiffReviewPane';
import { TasksAgentsPane } from './TasksAgentsPane';
import { InsightsPane } from './InsightsPane';
import { PluginSlotHost } from '../plugins/PluginSlotHost';
import { resolvePluginIcon } from '../plugins/pluginIconMap';

const BrowserPane = lazy(() => import('../BrowserPane'));

const TABS: Array<{ id: BuiltinDrawerTab; label: string; icon: typeof Globe }> = [
  { id: 'changes', label: '变更', icon: GitCompareArrows },
  { id: 'browser', label: '浏览器', icon: Globe },
  { id: 'tasks', label: '进程与代理', icon: Terminal },
  { id: 'insights', label: '洞察', icon: Activity },
];

export function RightDrawer({
  session,
  branchRef,
  activeTab,
  onSelectTab,
  streaming,
  fileToOpen,
  lastRecoveryReport,
  contractMock,
  dark = false,
  drawerPanels = [],
  onToggleContractMock,
  onRewriteStep,
  onRollbackStep,
  onOpenArtifactFile,
  onRequestChatPrompt,
  onReportPanelCrash = () => {},
  onResetPanelQuarantine = () => {},
  onSessionMutated,
  onToast,
  onClose,
}: {
  session: ChatSession;
  branchRef?: (section: HTMLElement | null) => void;
  activeTab: RightDrawerTab;
  onSelectTab: (tab: RightDrawerTab) => void;
  streaming: boolean;
  fileToOpen?: string | null;
  lastRecoveryReport: ContextRecoveryReport | null;
  contractMock: boolean;
  dark?: boolean;
  drawerPanels?: MountedUiPanelView[];
  onToggleContractMock: () => void;
  onRewriteStep: (stepId: string, instruction: string, restoreCheckpoint: boolean) => Promise<void>;
  onRollbackStep: (stepId: string) => Promise<void>;
  onOpenArtifactFile: (relPath: string) => void;
  onRequestChatPrompt?: (prompt: string) => void;
  onReportPanelCrash?: (pluginId: string, panelId: string, reason: string) => void;
  onResetPanelQuarantine?: (pluginId: string, panelId: string) => void;
  onSessionMutated: () => Promise<void>;
  onToast: (msg: string, err?: boolean) => void;
  onClose: () => void;
}) {
  const activePluginPanel = activeTab.startsWith('plugin:')
    ? drawerPanels.find((p) => `plugin:${p.pluginId}:${p.panelId}` === activeTab) ?? null
    : null;

  const workspaceName = session.workspaceDir.split(/[\\/]/).filter(Boolean).pop() ?? session.workspaceDir;

  return (
    <aside className="w-[380px] xl:w-[440px] max-w-full shrink-0 border-l border-zinc-200/90 dark:border-zinc-800/90 bg-[#fafafa] dark:bg-[#0e0e11] flex flex-col min-h-0">
      {/* Compact Built-in Tab Header */}
      <div className="h-11 px-2.5 border-b border-zinc-200/80 dark:border-zinc-800/90 flex items-center justify-between gap-2 shrink-0 bg-white dark:bg-[#131317]">
        <div className="flex items-center gap-0.5 min-w-0">
          {TABS.map(({ id, label, icon: Icon }) => {
            const active = activeTab === id;
            return (
              <button
                key={id}
                type="button"
                onClick={() => onSelectTab(id)}
                className={`inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-xs font-medium transition shrink-0 ${
                  active
                    ? 'bg-zinc-900 text-white dark:bg-zinc-100 dark:text-zinc-900'
                    : 'text-zinc-500 hover:text-zinc-900 dark:hover:text-zinc-200 hover:bg-zinc-100 dark:hover:bg-zinc-800'
                }`}
              >
                <Icon className="w-3.5 h-3.5" />
                <span>{label}</span>
              </button>
            );
          })}
        </div>

        <button
          type="button"
          onClick={onClose}
          aria-label="收起右侧工作台"
          className="p-1.5 rounded-lg text-zinc-400 hover:text-zinc-900 dark:hover:text-zinc-100 hover:bg-zinc-100 dark:hover:bg-zinc-800 transition shrink-0"
        >
          <X className="w-4 h-4" />
        </button>
      </div>

      {/* Dynamic Mounted Plugin Tabs Strip (only shown when >= 1 right_drawer_tab plugin is active) */}
      {drawerPanels.length > 0 && (
        <div className="px-2.5 py-1.5 border-b border-zinc-200/70 dark:border-zinc-800/80 bg-zinc-50/80 dark:bg-[#111115] flex flex-wrap items-center gap-1 shrink-0">
          <span className="text-[10px] font-medium text-zinc-400 mr-1">扩展</span>
          {drawerPanels.map((panel) => {
            const tabKey: RightDrawerTab = `plugin:${panel.pluginId}:${panel.panelId}`;
            const Icon = resolvePluginIcon(panel.icon);
            const active = activeTab === tabKey;
            return (
              <button
                key={tabKey}
                type="button"
                onClick={() => onSelectTab(tabKey)}
                className={`inline-flex items-center gap-1 px-2 py-1 rounded-md text-[11px] font-medium transition ${
                  active
                    ? 'bg-indigo-600 text-white shadow-2xs'
                    : 'bg-white dark:bg-zinc-900 border border-zinc-200/80 dark:border-zinc-800 text-indigo-600 dark:text-indigo-400 hover:bg-indigo-50 dark:hover:bg-indigo-950/40'
                }`}
                title={`${panel.pluginName} (${panel.pluginId} v${panel.version})`}
              >
                <Icon className="w-3 h-3" />
                <span>{panel.title}</span>
              </button>
            );
          })}
        </div>
      )}

      {/* Active Tab Content */}
      {activeTab === 'changes' && (
        <DiffReviewPane
          session={session}
          fileToOpen={fileToOpen}
          contractMock={contractMock}
          onToggleContractMock={onToggleContractMock}
          onToast={onToast}
        />
      )}

      {activeTab === 'browser' && (
        <Suspense
          fallback={
            <div className="flex-1 flex items-center justify-center text-xs text-zinc-400">
              正在加载实时浏览器面板...
            </div>
          }
        >
          <BrowserPane sessionId={session.id} onEnabled={onSessionMutated} />
        </Suspense>
      )}

      {activeTab === 'tasks' && (
        <TasksAgentsPane
          session={session}
          contractMock={contractMock}
          onToggleContractMock={onToggleContractMock}
          onSessionMutated={onSessionMutated}
          onToast={onToast}
        />
      )}

      {activeTab === 'insights' && (
        <InsightsPane
          branchRef={branchRef}
          session={session}
          streaming={streaming}
          lastRecoveryReport={lastRecoveryReport}
          contractMock={contractMock}
          onToggleContractMock={onToggleContractMock}
          onRewriteStep={onRewriteStep}
          onRollbackStep={onRollbackStep}
          onOpenArtifactFile={onOpenArtifactFile}
          onSessionMutated={onSessionMutated}
          onToast={onToast}
        />
      )}

      {activePluginPanel && (
        <PluginSlotHost
          panel={activePluginPanel}
          dark={dark}
          sessionId={session.id}
          sessionTitle={session.title}
          workspaceName={workspaceName}
          onToast={onToast}
          onOpenWorkspaceFile={onOpenArtifactFile}
          onRequestChatPrompt={onRequestChatPrompt}
          onReportCrash={onReportPanelCrash}
          onResetQuarantine={onResetPanelQuarantine}
        />
      )}
    </aside>
  );
}
