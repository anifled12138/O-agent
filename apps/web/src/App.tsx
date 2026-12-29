import { lazy, Suspense, useState, type DragEvent } from 'react';
import { AuthGate } from './components/AuthGate';
import { WorkbenchShell } from './layouts/WorkbenchShell';
import { LeftSidebar } from './components/workbench/LeftSidebar';
import { TopBar } from './components/workbench/TopBar';
import { ChatStage } from './components/workbench/ChatStage';
import { CommandPalette } from './components/workbench/CommandPalette';
import { OnboardingModal } from './components/workbench/OnboardingModal';
import { useWorkbenchUI, type RightDrawerTab } from './state/useWorkbenchUI';
import { useGlobalData } from './state/useGlobalData';
import { useActiveSession } from './state/useActiveSession';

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
  const [draggingOver, setDraggingOver] = useState(false);

  const ui = useWorkbenchUI();
  const data = useGlobalData(ui.maybePromptOnboarding);
  const sess = useActiveSession({
    health: data.health,
    nodes: data.nodes,
    cloudLink: data.cloudLink,
    providers: data.providers,
    modelOrder: data.modelOrder,
    sessions: data.sessions,
    setSessions: data.setSessions,
    refreshGlobal: data.refreshGlobal,
    setPage: ui.setPage,
    setRightOpen: ui.setRightOpen,
    forceOpenDrawerTab: ui.forceOpenDrawerTab,
    showToast: ui.showToast,
  });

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

  async function ensureSessionAndOpenDrawer(tab: RightDrawerTab) {
    if (!sess.activeSession) {
      try {
        await sess.createNewSession();
      } catch (err) {
        ui.showToast(err instanceof Error ? err.message : '创建会话失败', true);
        return;
      }
    }
    ui.forceOpenDrawerTab(tab);
  }

  function handleRunSlashCommand(commandId: string) {
    switch (commandId) {
      case 'diff':
        void ensureSessionAndOpenDrawer('changes');
        break;
      case 'browser':
        void ensureSessionAndOpenDrawer('browser');
        break;
      case 'tasks':
        void ensureSessionAndOpenDrawer('tasks');
        break;
      case 'insights':
        void ensureSessionAndOpenDrawer('insights');
        break;
      case 'compact':
        void sess.handleCompact();
        break;
      case 'new':
        sess.handleNewChat();
        break;
      case 'mock':
        ui.toggleContractMock();
        break;
      case 'onboarding':
        ui.setOnboardingOpen(true);
        break;
    }
  }

  function handleDragOver(e: DragEvent<HTMLDivElement>) {
    if (ui.page !== 'chat') return;
    e.preventDefault();
    if (!draggingOver) setDraggingOver(true);
  }

  function handleDrop(e: DragEvent<HTMLDivElement>) {
    if (ui.page !== 'chat') return;
    e.preventDefault();
    setDraggingOver(false);
    const dropped = Array.from(e.dataTransfer?.files ?? []);
    if (dropped.length > 0) void sess.handleAddFiles(dropped);
  }

  const runtimeKind = data.health?.runtime.kind ?? 'local';
  const currentPermission = sess.activeSession?.permissionProfile ?? sess.defaultPermission;

  return (
    <>
      <WorkbenchShell
        sidebarOpen={ui.sidebarOpen}
        onCloseSidebar={() => ui.setSidebarOpen(false)}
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
            onSelectPage={ui.setPage}
            onSelectSession={(sid) => {
              sess.setActiveSessionId(sid);
              ui.setPage('chat');
            }}
            onNewChat={sess.handleNewChat}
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
            activeSession={sess.activeSession}
            nodes={data.nodes}
            health={data.health}
            cloudLink={data.cloudLink}
            rightOpen={ui.rightOpen}
            rightTab={ui.rightTab}
            timelineOpen={ui.timelineOpen}
            contractMock={ui.contractMock}
            onToggleSidebar={() => ui.setSidebarOpen((v) => !v)}
            onOpenDrawerTab={ui.openDrawerTab}
            onOpenTimeline={() => ui.setTimelineOpen(true)}
            onSaveWorkspace={sess.handleSaveWorkspace}
            onSwitchNode={sess.handleSwitchNode}
            onHandoff={sess.handleHandoff}
            onToggleContractMock={() => ui.toggleContractMock()}
          />
        }
        main={
          <Suspense fallback={LazyFallback}>
            {ui.page === 'tools' && (
              <ToolsPage
                tools={data.tools}
                plugins={data.plugins}
                mcpServers={data.mcpServers}
                contractMock={ui.contractMock}
                onToggleContractMock={() => ui.toggleContractMock()}
                onRefresh={data.refreshGlobal}
                onToast={ui.showToast}
              />
            )}
            {ui.page === 'notes' && (
              <NotesPage
                notes={data.notes}
                activeWorkspaceDir={sess.activeSession?.workspaceDir}
                contractMock={ui.contractMock}
                onToggleContractMock={() => ui.toggleContractMock()}
                onRefresh={data.refreshGlobal}
                onToast={ui.showToast}
              />
            )}
            {ui.page === 'settings' && (
              <SettingsPage
                providers={data.providers}
                modelOrder={data.modelOrder}
                nodes={data.nodes}
                runtimeKind={runtimeKind}
                cloudLink={data.cloudLink}
                contractMock={ui.contractMock}
                onToggleContractMock={() => ui.toggleContractMock()}
                onOrderChanged={data.setModelOrder}
                onPulledSession={(sid) => {
                  sess.setActiveSessionId(sid);
                  ui.setPage('chat');
                }}
                onRefresh={data.refreshGlobal}
                onToast={ui.showToast}
              />
            )}
            {ui.page === 'chat' && (
              <ChatStage
                initialLoaded={data.initialLoaded}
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
                onAddFiles={(fs) => void sess.handleAddFiles(fs)}
                onRemoveAttachment={(id) =>
                  sess.setAttachments((prev) => prev.filter((a) => a.id !== id))
                }
                selectedProviderId={sess.selectedProviderId}
                selectedModel={sess.selectedModel}
                turnEffort={sess.turnEffort}
                onTurnEffort={sess.setTurnEffort}
                onSelectModel={sess.handleSelectModel}
                permissionProfile={currentPermission}
                onChangePermission={(prof) => void sess.handleChangePermission(prof)}
                contextStats={sess.contextStats}
                compacting={sess.compacting}
                onCompact={() => void sess.handleCompact()}
                onSend={(override) => void sess.handleSend(override)}
                onStop={() => void sess.handleStop()}
                onSteer={sess.handleSteer}
                pendingSteerCount={sess.pendingSteerCount}
                onEditResend={(mid, txt) => void sess.handleEditResend(mid, txt)}
                onRewind={(mid) => void sess.handleRewind(mid)}
                onFork={(mid) => void sess.handleFork(mid)}
                onSaveNote={() => void sess.handleSummarizeNote()}
                onResolveApproval={(id, d) => sess.handleResolveApproval(id, d)}
                onAnswerQuestion={(id, ans) => sess.handleAnswerQuestion(id, ans)}
                onResolveEffect={sess.resolveEffect}
                workspaceFiles={sess.workspaceFiles}
                workspaceContext={sess.workspaceContext}
                notes={data.notes}
                runtimeKind={runtimeKind}
                contractMock={ui.contractMock}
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
                onSelectTab={ui.setRightTab}
                streaming={sess.streaming}
                fileToOpen={ui.fileToOpen}
                lastRecoveryReport={sess.lastRecoveryReport}
                contractMock={ui.contractMock}
                onToggleContractMock={() => ui.toggleContractMock()}
                onRewriteStep={sess.handleRewriteStep}
                onRollbackStep={sess.handleRollbackStep}
                onOpenArtifactFile={ui.openWorkspaceFile}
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
        contractMock={ui.contractMock}
        onClose={() => ui.setCommandPaletteOpen(false)}
        onNewChat={sess.handleNewChat}
        onSelectSession={(sid) => {
          sess.setActiveSessionId(sid);
          ui.setPage('chat');
        }}
        onSelectPage={ui.setPage}
        onOpenDrawerTab={(tab) => void ensureSessionAndOpenDrawer(tab)}
        onToggleDark={() => ui.setDark((d) => !d)}
        onToggleContractMock={() => ui.toggleContractMock()}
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

      {ui.toast && (
        <div
          className={`fixed bottom-5 right-5 z-50 rounded-xl px-4 py-2.5 text-xs font-medium shadow-lg border ${
            ui.toast.err
              ? 'bg-rose-50 dark:bg-rose-950 border-rose-200 dark:border-rose-800 text-rose-700 dark:text-rose-200'
              : 'bg-zinc-900 dark:bg-zinc-100 border-zinc-800 dark:border-zinc-200 text-white dark:text-zinc-900'
          }`}
        >
          {ui.toast.msg}
        </div>
      )}
    </>
  );
}
