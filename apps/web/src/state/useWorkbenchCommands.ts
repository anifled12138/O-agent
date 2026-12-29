import { useCallback, useMemo, useState, type DragEvent } from 'react';
import type { useWorkbenchUI, RightDrawerTab } from './useWorkbenchUI';
import type { useActiveSession } from './useActiveSession';
import type { useMountedUiPanels } from './useMountedUiPanels';

export function useWorkbenchCommands(
  ui: ReturnType<typeof useWorkbenchUI>,
  sess: ReturnType<typeof useActiveSession>,
  uiPanels: ReturnType<typeof useMountedUiPanels>,
) {
  const [draggingOver, setDraggingOver] = useState(false);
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

  const activeWorkspaceName = sess.activeSession?.workspaceDir
    ? sess.activeSession.workspaceDir.split(/[\\/]/).filter(Boolean).pop() ?? sess.activeSession.workspaceDir
    : null;

  const { setPage, showToast, dark, openWorkspaceFile } = ui;
  const { setInput, activeSession } = sess;
  const { matchToolCards, reportPanelCrash, resetPanelQuarantine } = uiPanels;
  const handlePluginRequestChatPrompt = useCallback((prompt: string) => {
    setPage('chat');
    setInput(prompt);
    showToast('插件已为你预填对话指令，请确认后发送');
  }, [setPage, setInput, showToast]);

  const pluginCtx = useMemo(() => ({
    matchToolCards, dark,
    sessionId: activeSession?.id ?? null,
    sessionTitle: activeSession?.title ?? null,
    workspaceName: activeWorkspaceName,
    onToast: showToast,
    onOpenWorkspaceFile: openWorkspaceFile,
    onRequestChatPrompt: handlePluginRequestChatPrompt,
    onReportPanelCrash: reportPanelCrash,
    onResetPanelQuarantine: resetPanelQuarantine,
  }), [
    matchToolCards, dark, activeSession?.id, activeSession?.title, activeWorkspaceName, showToast,
    openWorkspaceFile, handlePluginRequestChatPrompt, reportPanelCrash, resetPanelQuarantine,
  ]);

  return {
    ensureSessionAndOpenDrawer, handleRunSlashCommand, handlePluginRequestChatPrompt, pluginCtx,
    activeWorkspaceName, draggingOver, setDraggingOver, handleDragOver, handleDrop,
  };
}
