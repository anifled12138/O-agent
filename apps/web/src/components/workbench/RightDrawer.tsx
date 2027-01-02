import { lazy, Suspense, useEffect, useRef, useState } from 'react';
import { Activity, Check, ChevronDown, GitCompareArrows, Globe, Terminal, X } from 'lucide-react';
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
  { id: 'changes', label: '文件变更', icon: GitCompareArrows },
  { id: 'browser', label: '浏览器', icon: Globe },
  { id: 'tasks', label: '后台任务', icon: Terminal },
  { id: 'insights', label: '任务详情', icon: Activity },
];

export function RightDrawer({
  session,
  branchRef,
  activeTab,
  onSelectTab,
  streaming,
  fileToOpen,
  lastRecoveryReport,
  dark = false,
  drawerPanels = [],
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
  dark?: boolean;
  drawerPanels?: MountedUiPanelView[];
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
  const [switcherOpen, setSwitcherOpen] = useState(false);
  const switcherRef = useRef<HTMLDivElement | null>(null);
  const activePluginPanel = activeTab.startsWith('plugin:')
    ? drawerPanels.find((p) => `plugin:${p.pluginId}:${p.panelId}` === activeTab) ?? null
    : null;

  useEffect(() => {
    if (activeTab.startsWith('plugin:') && !activePluginPanel) {
      onSelectTab('changes');
    }
  }, [activeTab, activePluginPanel, onSelectTab]);

  useEffect(() => {
    if (!switcherOpen) return;
    const onMouseDown = (e: MouseEvent) => {
      if (switcherRef.current && !switcherRef.current.contains(e.target as Node)) {
        setSwitcherOpen(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setSwitcherOpen(false);
    };
    document.addEventListener('mousedown', onMouseDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onMouseDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [switcherOpen]);

  const workspaceName = session.workspaceDir.split(/[\\/]/).filter(Boolean).pop() ?? session.workspaceDir;
  const currentBuiltin = TABS.find((t) => t.id === activeTab);
  const ActiveIcon = activePluginPanel
    ? resolvePluginIcon(activePluginPanel.icon)
    : currentBuiltin?.icon ?? GitCompareArrows;
  const activeTitle = activePluginPanel?.title ?? currentBuiltin?.label ?? '文件变更';

  return (
    <aside className="oa-sidebar-surface oa-drawer-surface w-[380px] xl:w-[440px] max-w-full shrink-0 border-l border-zinc-200/90 dark:border-zinc-800/90 flex flex-col min-h-0">
      {/* Single Clean Contextual Panel Header (No Duplicated Tab Bar) */}
      <div className="h-11 px-3 border-b border-zinc-200/80 dark:border-zinc-800/90 flex items-center justify-between gap-2 shrink-0 bg-white dark:bg-[#131317]">
        <div ref={switcherRef} className="relative min-w-0">
          <button
            type="button"
            aria-expanded={switcherOpen}
            aria-label="切换右侧面板"
            onClick={() => setSwitcherOpen((v) => !v)}
            className="inline-flex items-center gap-1.5 px-2 py-1 rounded-lg text-xs font-semibold text-zinc-900 dark:text-zinc-100 hover:bg-zinc-100 dark:hover:bg-zinc-800 transition"
          >
            <ActiveIcon className="w-3.5 h-3.5 text-zinc-500 shrink-0" />
            <span className="truncate">{activeTitle}</span>
            <ChevronDown className={`w-3.5 h-3.5 text-zinc-400 transition-transform ${switcherOpen ? 'rotate-180' : ''}`} />
          </button>

          {switcherOpen && (
            <div
              role="menu"
              className="absolute left-0 top-full mt-1.5 z-50 w-52 rounded-xl border border-zinc-200/90 dark:border-zinc-700/80 bg-white dark:bg-[#18181d] shadow-xl p-1 text-xs space-y-0.5"
            >
              {TABS.map(({ id, label, icon: Icon }) => {
                const active = activeTab === id;
                return (
                  <button
                    key={id}
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      setSwitcherOpen(false);
                      onSelectTab(id);
                    }}
                    className={`w-full flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-lg text-left transition ${
                      active
                        ? 'bg-zinc-100 dark:bg-zinc-800 text-zinc-900 dark:text-zinc-100 font-medium'
                        : 'text-zinc-600 dark:text-zinc-300 hover:bg-zinc-100/70 dark:hover:bg-zinc-800/60'
                    }`}
                  >
                    <span className="inline-flex items-center gap-2 min-w-0">
                      <Icon className="w-3.5 h-3.5 text-zinc-500 shrink-0" />
                      <span className="truncate">{label}</span>
                    </span>
                    {active && <Check className="w-3.5 h-3.5 text-zinc-900 dark:text-zinc-100 shrink-0" />}
                  </button>
                );
              })}

              {drawerPanels.length > 0 && (
                <>
                  <div className="border-t border-zinc-100 dark:border-zinc-800 my-1" />
                  <div className="px-2.5 py-0.5 text-[10px] font-medium text-zinc-400">扩展面板</div>
                  {drawerPanels.map((panel) => {
                    const tabKey: RightDrawerTab = `plugin:${panel.pluginId}:${panel.panelId}`;
                    const Icon = resolvePluginIcon(panel.icon);
                    const active = activeTab === tabKey;
                    return (
                      <button
                        key={tabKey}
                        type="button"
                        role="menuitem"
                        onClick={() => {
                          setSwitcherOpen(false);
                          onSelectTab(tabKey);
                        }}
                        className={`w-full flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-lg text-left transition ${
                          active
                            ? 'bg-zinc-100 dark:bg-zinc-800 text-zinc-900 dark:text-zinc-100 font-medium'
                            : 'text-zinc-600 dark:text-zinc-300 hover:bg-zinc-100/70 dark:hover:bg-zinc-800/60'
                        }`}
                        title={`${panel.pluginName} (${panel.pluginId} v${panel.version})`}
                      >
                        <span className="inline-flex items-center gap-2 min-w-0">
                          <Icon className="w-3.5 h-3.5 text-zinc-500 shrink-0" />
                          <span className="truncate">{panel.title}</span>
                        </span>
                        {active && <Check className="w-3.5 h-3.5 text-zinc-900 dark:text-zinc-100 shrink-0" />}
                      </button>
                    );
                  })}
                </>
              )}
            </div>
          )}
        </div>

        <button data-oa-tip=""
          type="button"
          onClick={onClose}
          aria-label="收起右侧工作台"
          className="p-1.5 rounded-lg text-zinc-400 hover:text-zinc-900 dark:hover:text-zinc-100 hover:bg-zinc-100 dark:hover:bg-zinc-800 transition shrink-0"
        >
          <X className="w-4 h-4" />
        </button>
      </div>

      {/* Active Tab Content */}
      {activeTab === 'changes' && (
        <DiffReviewPane
          session={session}
          fileToOpen={fileToOpen}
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
