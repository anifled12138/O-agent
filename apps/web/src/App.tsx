import { useWorkbenchCommands } from './state/useWorkbenchCommands';
import { LoadStatus } from './components/LoadStatus';
import { lazy, Suspense, useEffect, useState } from 'react';
import { AuthGate } from './components/AuthGate';
import { WorkbenchShell } from './layouts/WorkbenchShell';
import { LeftSidebar } from './components/workbench/LeftSidebar';
import { TopBar } from './components/workbench/TopBar';
import { ChatStage } from './components/workbench/ChatStage';
import { WallpaperLayer } from './components/workbench/WallpaperLayer';
import { CommandPalette } from './components/workbench/CommandPalette';
import { OnboardingModal } from './components/workbench/OnboardingModal';
import { ErrorBanner } from './components/ErrorBanner';
import { PluginSlotHost } from './components/plugins/PluginSlotHost';
import { useWorkbenchUI } from './state/useWorkbenchUI';
import { useGlobalData } from './state/useGlobalData';
import { useActiveSession } from './state/useActiveSession';
import { useMountedUiPanels } from './state/useMountedUiPanels';
import { useAppearance } from './state/useAppearance';
import { loadNotificationSettings } from './utils/notifications';
import { extensionRuntime } from './extensions/runtime';
import { useExtensionRegistry } from './extensions/useExtensionRegistry';
import { ImperativeExtensionView } from './extensions/ExtensionOutlet';
import type { MountedUiPanelView } from '@harness/api-contracts';

const ToolsPage = lazy(() => import('./views/ToolsPage').then((m) => ({ default: m.ToolsPage })));
const NotesPage = lazy(() => import('./views/NotesPage').then((m) => ({ default: m.NotesPage })));
const SettingsPage = lazy(() => import('./views/SettingsPage').then((m) => ({ default: m.SettingsPage })));
const RightDrawer = lazy(() =>
  import('./components/workbench/RightDrawer').then((m) => ({ default: m.RightDrawer })),
);
const TrajectoryTimeline = lazy(() =>
  import('./components/TrajectoryTimeline').then((m) => ({ default: m.TrajectoryTimeline })),
);

const LazyFallback = (
  <div className="flex-1 flex items-center justify-center text-xs text-zinc-400">加载中...</div>
);

/**
 * Minimalist Task Workbench Composition Root (Track 1).
 * Global data, active session SSE lifecycle, and UI drawer state live in modular hooks under `src/state/*`.
 */
export default function App() {
  const [branchFocus, setBranchFocus] = useState<string | null>(null);
  const [openTopbarWidgetKey, setOpenTopbarWidgetKey] = useState<string | null>(null);
  const [settingsInitialSection, setSettingsInitialSection] = useState<'models' | 'devices' | undefined>(undefined);

  const ui = useWorkbenchUI();
  const data = useGlobalData(ui.maybePromptOnboarding);
  const uiPanels = useMountedUiPanels(data.initialLoaded && !data.authLocked);
  const appear = useAppearance(data.initialLoaded && !data.authLocked);
  const extSnapshot = useExtensionRegistry();
  const sess = useActiveSession({
    health: data.health,
    nodes: data.nodes,
    cloudLink: data.cloudLink,
    providers: data.providers,
    modelOrder: data.modelOrder,
    sessions: data.sessions,
    sessionsLoaded: data.sessionsLoaded,
    setSessions: data.setSessions,
    refreshGlobal: data.refreshGlobal,
    setPage: ui.setPage,
    setRightOpen: ui.setRightOpen,
    forceOpenDrawerTab: ui.forceOpenDrawerTab,
    showToast: ui.showToast,
  });
  const {
    ensureSessionAndOpenDrawer, handleRunSlashCommand, handlePluginRequestChatPrompt, pluginCtx,
    activeWorkspaceName, draggingOver, setDraggingOver, handleDragOver, handleDrop,
  } = useWorkbenchCommands(ui, sess, uiPanels);

  useEffect(() => {
    if (data.initialLoaded && !data.authLocked) {
      void loadNotificationSettings();
      extensionRuntime.start();
    }
  }, [data.initialLoaded, data.authLocked]);

  useEffect(() => {
    extensionRuntime.setHostAdapters({
      getDark: () => ui.dark,
      toggleDark: () => ui.setDark((d) => !d),
      getActiveSession: () => sess.activeSession,
      sessionUpdated: (id,title) => data.setSessions(rows => rows.map(s => s.id === id ? { ...s,title } : s)),
      getRuntimeKind: () => data.health?.runtime.kind ?? 'local',
      toast: ui.showToast,
      openWorkspaceFile: ui.openWorkspaceFile,
      requestChatPrompt: handlePluginRequestChatPrompt,
    });
  }, [
    ui.dark,
    ui.setDark,
    sess.activeSession,
    data.health?.runtime.kind,
    ui.showToast,
    ui.openWorkspaceFile,
    handlePluginRequestChatPrompt,
  ]);

  useEffect(() => {
    extensionRuntime.emitWorkbenchEvent('theme:change', { dark: ui.dark });
    void window.oDesktop?.setTitleBarTheme?.({ dark: ui.dark });
  }, [ui.dark]);

  useEffect(() => {
    extensionRuntime.emitWorkbenchEvent('session:change', { session: sess.activeSession });
  }, [sess.activeSession]);

  useEffect(() => {
    extensionRuntime.emitWorkbenchEvent('page:change', { page: ui.page });
  }, [ui.page]);

  useEffect(() => {
    if (!sess.activeSession?.id) return;
    extensionRuntime.emitWorkbenchEvent(sess.streaming ? 'stream:start' : 'stream:end', {
      sessionId: sess.activeSession.id,
    });
  }, [sess.streaming, sess.activeSession?.id]);

  useEffect(() => {
    const onFocusSession = (event: Event) => {
      const sid = (event as CustomEvent<{ sessionId?: string }>).detail?.sessionId;
      if (sid) {
        sess.setActiveSessionId(sid);
        ui.setPage('chat');
      }
    };
    window.addEventListener('desktop:focus-session', onFocusSession);
    return () => window.removeEventListener('desktop:focus-session', onFocusSession);
  }, [sess.setActiveSessionId, ui.setPage]);

  if (data.authLocked) {
    return (
      <AuthGate
        runtimeName={data.health?.runtime.name}
        onUnlocked={async () => {
          data.setAuthLocked(false);
          await data.refreshGlobal();
        }}
      />
    );
  }

  const runtimeKind = data.health?.runtime.kind ?? 'local';
  const currentPermission = sess.activeSession?.permissionProfile ?? sess.defaultPermission;

  const sidebarPanels = uiPanels.bySlot('sidebar_nav');
  const drawerPanels = uiPanels.bySlot('right_drawer_tab');
  const settingsPanels = uiPanels.bySlot('settings_tab');
  const topbarWidgets = uiPanels.bySlot('topbar_widget');
  const activeTopbarWidget = openTopbarWidgetKey
    ? topbarWidgets.find((w) => `${w.pluginId}:${w.panelId}` === openTopbarWidgetKey) ?? null
    : null;

  const activeSidebarPlugin =
    ui.page === 'plugin' && ui.activePluginPage
      ? sidebarPanels.find(
          (p) =>
            p.pluginId === ui.activePluginPage!.pluginId &&
            p.panelId === ui.activePluginPage!.panelId,
        ) ?? null
      : null;

  const activeClientExtSidebarPage =
    ui.page === 'plugin' && ui.activePluginPage?.pluginId.startsWith('ext:')
      ? extSnapshot.sidebarPages.find(
          (ep) =>
            `ext:${ep.extensionId}` === ui.activePluginPage!.pluginId &&
            ep.id === ui.activePluginPage!.panelId,
        ) ?? null
      : null;

  const hasWallpaperExtensionMount = extSnapshot.mounts.some(
    (m) => m.region === 'background' && m.extensionId === 'oa.wallpaper',
  );

  function handleClickTopbarWidget(widget: MountedUiPanelView) {
    const key = `${widget.pluginId}:${widget.panelId}`;
    setOpenTopbarWidgetKey((prev) => (prev === key ? null : key));
  }

  return (
    <>
      <WorkbenchShell
        sidebarOpen={ui.sidebarOpen}
        onCloseSidebar={() => ui.setSidebarOpen(false)}
        dark={ui.dark}
        backgroundLayer={
          !hasWallpaperExtensionMount && !extSnapshot.safeMode ? (
            <WallpaperLayer appearance={appear.appearance} dark={ui.dark} />
          ) : undefined
        }
        banner={
          extSnapshot.safeMode ? (
            <div className="px-4 py-2 bg-amber-50 dark:bg-amber-950/60 border-b border-amber-200 dark:border-amber-800 flex flex-wrap items-center justify-between gap-2 text-xs text-amber-800 dark:text-amber-200 shrink-0">
              <span>
                安全模式已启用：{extSnapshot.safeModeReason || '用户前端扩展与自定义样式已暂停'}
              </span>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => ui.setPage('settings')}
                  className="px-2.5 py-1 rounded-lg border border-amber-300 dark:border-amber-700 hover:bg-amber-100 dark:hover:bg-amber-900/50 transition"
                >
                  管理扩展
                </button>
                <button
                  type="button"
                  onClick={() => {
                    const url = new URL(window.location.href);
                    url.searchParams.delete('safe-mode');
                    url.searchParams.delete('safeMode');
                    window.location.href = url.toString();
                  }}
                  className="px-2.5 py-1 rounded-lg bg-zinc-900 dark:bg-zinc-100 text-white dark:text-zinc-900 font-medium hover:opacity-90 transition"
                >
                  退出安全模式
                </button>
              </div>
            </div>
          ) : undefined
        }
        draggingOver={draggingOver && ui.page === 'chat'}
        onDragOver={handleDragOver}
        onDragLeave={(e) => {
          if (e.currentTarget === e.target) setDraggingOver(false);
        }}
        onDrop={handleDrop}
        sidebar={
          <LeftSidebar
            page={ui.page}
            sessions={data.sessions}
            activeSessionId={sess.activeSessionId}
            nodes={data.nodes}
            health={data.health}
            toolsCount={data.tools.length}
            notesCount={data.notes.length}
            dark={ui.dark}
            sidebarPanels={sidebarPanels}
            activePluginPage={ui.activePluginPage}
            onSelectPage={(nextPage) => {
              if (nextPage === 'settings') setSettingsInitialSection('models');
              ui.setPage(nextPage);
            }}
            onSelectPluginPage={ui.openPluginPage}
            onSelectSession={(sid) => {
              sess.setActiveSessionId(sid);
              ui.setPage('chat');
            }}
            onNewChat={sess.handleNewChat}
            onRenameSession={sess.handleRenameSession}
            onDeleteSession={(sid) => void sess.handleDeleteSession(sid)}
            onOpenCommandPalette={() => ui.setCommandPaletteOpen(true)}
            onOpenOnboarding={() => ui.setOnboardingOpen(true)}
            onToggleDark={() => ui.setDark((d) => !d)}
            onLockAuth={() => data.setAuthLocked(true)}
            onImportedRemoteSession={(sid) => {
              void data.refreshGlobal();
              sess.setActiveSessionId(sid);
              ui.setPage('chat');
            }}
            onToast={ui.showToast}
          />
        }
        header={
          <TopBar
            page={ui.page}
            sidebarOpen={ui.sidebarOpen}
            activeSession={sess.activeSession}
            nodes={data.nodes}
            health={data.health}
            cloudLink={data.cloudLink}
            rightOpen={ui.rightOpen}
            rightTab={ui.rightTab}
            timelineOpen={ui.timelineOpen}
            topbarWidgets={topbarWidgets}
            activeTopbarWidgetKey={activeTopbarWidget ? openTopbarWidgetKey : null}
            activePluginTitle={activeSidebarPlugin?.title ?? activeClientExtSidebarPage?.title ?? null}
            onToggleSidebar={() => ui.setSidebarOpen((v) => !v)}
            onSelectPage={ui.setPage}
            onOpenCloudSettings={() => {
              setSettingsInitialSection('devices');
              ui.setPage('settings');
            }}
            onOpenDrawerTab={ui.openDrawerTab}
            onManageBranch={() => {
              setBranchFocus(sess.activeSession?.activeBranchId ?? null);
              ui.forceOpenDrawerTab('insights');
            }}
            onOpenTimeline={() => ui.setTimelineOpen(true)}
            onSaveWorkspace={sess.handleSaveWorkspace}
            onSwitchNode={sess.handleSwitchNode}
            onHandoff={sess.handleHandoff}
            onClickTopbarWidget={handleClickTopbarWidget}
          />
        }
        main={
          <Suspense fallback={LazyFallback}>
            {data.failure && <LoadStatus label="工作台数据" state={data.failure} retry={data.refreshGlobal} />}
            {uiPanels.failure && <LoadStatus label="插件面板同步" state={uiPanels.failure} retry={uiPanels.retry} />}
            {ui.page === 'chat' && sess.sessionFailure && sess.activeSessionId && (
              <LoadStatus label="会话数据" state={sess.sessionFailure} retry={() => {
                if (sess.activeSessionId) void sess.loadSessionDetail(sess.activeSessionId);
              }} />
            )}
            {ui.page === 'tools' && (
              <ToolsPage
                tools={data.tools}
                plugins={data.plugins}
                mcpServers={data.mcpServers}
                mountedPanels={uiPanels.panels}
                onRefresh={async () => {
                  await data.refreshGlobal();
                  await uiPanels.refreshPanels();
                }}
                onToast={ui.showToast}
              />
            )}
            {ui.page === 'plugin' && (
              activeClientExtSidebarPage ? (
                <div className="flex-1 flex flex-col min-h-0 p-4 overflow-y-auto">
                  <ImperativeExtensionView
                    renderKey={activeClientExtSidebarPage.key}
                    render={activeClientExtSidebarPage.render}
                  />
                </div>
              ) : activeSidebarPlugin ? (
                <div className="flex-1 flex flex-col min-h-0">
                  <PluginSlotHost
                    panel={activeSidebarPlugin}
                    dark={ui.dark}
                    sessionId={sess.activeSession?.id ?? null}
                    sessionTitle={sess.activeSession?.title ?? null}
                    workspaceName={activeWorkspaceName}
                    onToast={ui.showToast}
                    onOpenWorkspaceFile={ui.openWorkspaceFile}
                    onRequestChatPrompt={handlePluginRequestChatPrompt}
                    onReportCrash={uiPanels.reportPanelCrash}
                    onResetQuarantine={uiPanels.resetPanelQuarantine}
                  />
                </div>
              ) : (
                <div className="flex-1 flex flex-col items-center justify-center gap-3 text-xs text-zinc-400">
                  <div>该动态扩展面板已卸载或停用</div>
                  <button
                    type="button"
                    onClick={() => ui.setPage('chat')}
                    className="px-3 py-1.5 rounded-lg bg-zinc-900 dark:bg-zinc-100 text-white dark:text-zinc-900 font-medium"
                  >
                    返回任务工作台
                  </button>
                </div>
              )
            )}
            {ui.page === 'notes' && (
              <NotesPage
                notes={data.notes}
                activeWorkspaceDir={sess.activeSession?.workspaceDir}
                onRefresh={data.refreshGlobal}
                onToast={ui.showToast}
              />
            )}
            {ui.page === 'settings' && (
              <SettingsPage
                initialSection={settingsInitialSection}
                providers={data.providers}
                modelOrder={data.modelOrder}
                nodes={data.nodes}
                runtimeKind={runtimeKind}
                cloudLink={data.cloudLink}
                dark={ui.dark}
                onToggleDark={() => ui.setDark((d) => !d)}
                appearance={appear.appearance}
                appearanceSaving={appear.saving}
                onUpdateAppearance={appear.updateAppearance}
                onRefreshAppearance={appear.refreshAppearance}
                onUploadWallpaper={appear.uploadWallpaperFile}
                onLoadWallpaperLibrary={appear.loadLibrary}
                settingsPanels={settingsPanels}
                onOrderChanged={data.setModelOrder}
                onPulledSession={(sid) => {
                  sess.setActiveSessionId(sid);
                  ui.setPage('chat');
                }}
                onReportPanelCrash={uiPanels.reportPanelCrash}
                onResetPanelQuarantine={uiPanels.resetPanelQuarantine}
                onRefresh={data.refreshGlobal}
                onToast={ui.showToast}
              />
            )}
            {ui.page === 'chat' && (
              <ChatStage
                showWelcome={data.sessionsLoaded && data.sessions.length === 0}
                providers={data.providers}
                modelOrder={data.modelOrder}
                activeSession={sess.activeSession}
                messages={sess.messages}
                streaming={sess.streaming}
                streamingMsg={sess.streamingMsg}
                pendingApprovals={sess.pendingApprovals}
                pendingQuestions={sess.pendingQuestions}
                effects={sess.effects}
                resolvingEffect={sess.resolvingEffect}
                input={sess.input}
                onInputChange={sess.setInput}
                attachments={sess.attachments}
                uploadingFiles={sess.uploadingFiles}
                onAddFiles={sess.handleAddFiles}
                onRemoveAttachment={(id) =>
                  sess.setAttachments((prev) => prev.filter((a) => a.id !== id))
                }
                selectedProviderId={sess.selectedProviderId}
                selectedModel={sess.selectedModel}
                turnEffort={sess.turnEffort}
                effortByModel={sess.effortByModel}
                onTurnEffort={sess.setTurnEffort}
                onSelectModel={sess.handleSelectModel}
                permissionProfile={currentPermission}
                onChangePermission={(prof) => void sess.handleChangePermission(prof)}
                contextStats={sess.contextStats}
                lastCompactSavings={sess.lastCompactSavings}
                compacting={sess.compacting}
                onCompact={sess.handleCompact}
                onCompressAt={sess.handleCompressAt}
                savingCompressAt={sess.savingCompressAt}
                onSend={(override, opts) => void sess.handleSend(override, undefined, opts)}
                onStop={() => void sess.handleStop()}
                onSteer={sess.handleSteer}
                onUpdateSteer={sess.handleUpdateSteer}
                onDeleteSteer={sess.handleDeleteSteer}
                onPromoteInterruptSteer={sess.handlePromoteInterruptSteer}
                pendingSteering={sess.pendingSteering}
                onEditResend={sess.handleEditResend}
                onRewind={sess.handleRewind}
                onFork={sess.handleFork}
                onSaveNote={sess.handleSummarizeNote}
                onResolveApproval={(id, d) => sess.handleResolveApproval(id, d)}
                onAnswerQuestion={(id, ans) => sess.handleAnswerQuestion(id, ans)}
                onResolveEffect={sess.resolveEffect}
                workspaceFiles={sess.workspaceFiles}
                workspaceContext={sess.workspaceContext}
                notes={data.notes}
                runtimeKind={runtimeKind}
                pluginCtx={pluginCtx}
                onGoSettings={() => ui.setPage('settings')}
                onOpenOnboarding={() => ui.setOnboardingOpen(true)}
                onRunSlashCommand={handleRunSlashCommand}
              />
            )}
          </Suspense>
        }
        rightDrawer={
          ui.page === 'chat' && ui.rightOpen && sess.activeSession ? (
            <Suspense fallback={<aside className="w-[380px] border-l border-zinc-200 dark:border-zinc-800 flex items-center justify-center text-xs text-zinc-400">加载面板...</aside>}>
              <RightDrawer
                session={sess.activeSession}
                activeTab={ui.rightTab}
                branchRef={branchFocus && branchFocus === sess.activeSession.activeBranchId ? (section) => {
                  if (!section) return;
                  section.focus({ preventScroll: true });
                  section.scrollIntoView({ block: 'start' });
                  setBranchFocus(null);
                } : undefined}
                onSelectTab={ui.setRightTab}
                streaming={sess.streaming}
                fileToOpen={ui.fileToOpen}
                lastRecoveryReport={sess.lastRecoveryReport}
                dark={ui.dark}
                drawerPanels={drawerPanels}
                onRewriteStep={sess.handleRewriteStep}
                onRollbackStep={sess.handleRollbackStep}
                onOpenArtifactFile={ui.openWorkspaceFile}
                onRequestChatPrompt={handlePluginRequestChatPrompt}
                onReportPanelCrash={uiPanels.reportPanelCrash}
                onResetPanelQuarantine={uiPanels.resetPanelQuarantine}
                onSessionMutated={async () => {
                  await data.refreshGlobal();
                  if (sess.activeSession) await sess.loadSessionDetail(sess.activeSession.id);
                }}
                onToast={ui.showToast}
                onClose={() => {
                  ui.setRightOpen(false);
                  ui.setFileToOpen(null);
                }}
              />
            </Suspense>
          ) : undefined
        }
      />

      {ui.page === 'chat' && ui.timelineOpen && sess.activeSession && (
        <Suspense fallback={null}>
          <TrajectoryTimeline
            session={sess.activeSession}
            messages={sess.messages}
            onForkMessage={(mid) => sess.handleFork(mid)}
            onOpenArtifactFile={ui.openWorkspaceFile}
            onClose={() => ui.setTimelineOpen(false)}
          />
        </Suspense>
      )}

      <CommandPalette
        open={ui.commandPaletteOpen}
        sessions={data.sessions}
        dark={ui.dark}
        onClose={() => ui.setCommandPaletteOpen(false)}
        onNewChat={sess.handleNewChat}
        onSelectSession={(sid) => {
          sess.setActiveSessionId(sid);
          ui.setPage('chat');
        }}
        onSelectPage={ui.setPage}
        onOpenDrawerTab={(tab) => void ensureSessionAndOpenDrawer(tab)}
        onToggleDark={() => ui.setDark((d) => !d)}
        onOpenOnboarding={() => ui.setOnboardingOpen(true)}
      />

      <OnboardingModal
        open={ui.onboardingOpen}
        hasProviders={data.providers.length > 0}
        defaultPermission={currentPermission}
        onChangePermission={(prof) => void sess.handleChangePermission(prof)}
        onGoSettings={() => ui.setPage('settings')}
        onClose={ui.dismissOnboarding}
      />

      {activeTopbarWidget && (
        <div
          data-oa-overlay-surface="topbar-widget"
          className="oa-overlay-surface fixed inset-x-0 bottom-0 z-40"
          onClick={() => setOpenTopbarWidgetKey(null)}
        >
          <div
            className="fixed top-14 right-4 z-50 w-[380px] max-w-[calc(100vw-2rem)] max-h-[70vh] rounded-2xl border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-[#141418] shadow-2xl overflow-hidden flex flex-col"
            onClick={(e) => e.stopPropagation()}
          >
            <PluginSlotHost
              panel={activeTopbarWidget}
              dark={ui.dark}
              sessionId={sess.activeSession?.id ?? null}
              sessionTitle={sess.activeSession?.title ?? null}
              workspaceName={activeWorkspaceName}
              inlineAutoHeight
              onToast={ui.showToast}
              onOpenWorkspaceFile={(rel) => {
                setOpenTopbarWidgetKey(null);
                ui.openWorkspaceFile(rel);
              }}
              onRequestChatPrompt={(prompt) => {
                setOpenTopbarWidgetKey(null);
                handlePluginRequestChatPrompt(prompt);
              }}
              onReportCrash={uiPanels.reportPanelCrash}
              onResetQuarantine={uiPanels.resetPanelQuarantine}
            />
          </div>
        </div>
      )}

      <ErrorBanner error={ui.errorBanner} onDismiss={ui.dismissErrorBanner} />

      {ui.toast && (
        <div
          className="fixed bottom-5 right-5 z-50 rounded-xl px-4 py-2.5 text-xs font-medium shadow-lg border bg-zinc-900 dark:bg-zinc-100 border-zinc-800 dark:border-zinc-200 text-white dark:text-zinc-900"
        >
          {ui.toast.msg}
        </div>
      )}
    </>
  );
}
