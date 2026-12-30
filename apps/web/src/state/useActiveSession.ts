import { useEffect } from 'react';
import { useSessionState, type SessionParams } from './sessionState';
import { useSessionStream } from './sessionStream';
import { useSessionTurns } from './sessionTurns';
import { useSessionActions } from './sessionActions';

export type { PendingEffect, CompactSavingsView } from './sessionState';

export function useActiveSession(params: SessionParams) {
  const state = useSessionState(params);
  const stream = useSessionStream(params, state);
  const turns = useSessionTurns(params, state, stream);
  const actions = useSessionActions(params, state, stream, turns);
  const { activeSession, streaming, activeSessionIdRef } = state;
  const { showToast, setPage } = params;
  const { handleSaveWorkspace } = actions;

  useEffect(() => {
    const desktop = window.oDesktop;
    if (!desktop?.isDesktop) return;
    const chooseWorkspace = async () => {
      setPage('chat');
      if (!activeSession) return showToast('请先选择会话，再切换工作区目录');
      if (streaming) return showToast('请等待当前任务结束后再切换工作区');
      try {
        const dir = await desktop.pickDirectory();
        if (!dir) return;
        if (activeSessionIdRef.current !== activeSession.id) return showToast('会话已更改，请重新选择目录');
        await handleSaveWorkspace(dir);
      } catch (error) {
        showToast(String(error), true);
      }
    };
    window.addEventListener('desktop:choose-workspace', chooseWorkspace);
    return () => window.removeEventListener('desktop:choose-workspace', chooseWorkspace);
  }, [activeSession, activeSessionIdRef, streaming, handleSaveWorkspace, showToast, setPage]);

  return {
    activeSession: state.activeSession,
    activeSessionId: state.activeSessionId,
    setActiveSessionId: state.setActiveSessionId,
    messages: state.messages,
    contextStats: state.contextStats,
    pendingApprovals: state.pendingApprovals,
    pendingQuestions: state.pendingQuestions,
    effects: state.effects,
    resolvingEffect: state.resolvingEffect,
    input: state.input,
    setInput: state.setInput,
    attachments: state.attachments,
    setAttachments: state.setAttachments,
    uploadingFiles: state.uploadingFiles,
    compacting: state.compacting,
    selectedProviderId: state.selectedProviderId,
    selectedModel: state.selectedModel,
    turnEffort: state.turnEffort,
    effortByModel: state.composerDefaults.effortByModel,
    setTurnEffort: actions.handleSelectEffort,
    defaultPermission: state.defaultPermission,
    streaming: state.streaming,
    streamingMsg: state.streamingMsg,
    pendingSteerCount: state.pendingSteerCount,
    lastRecoveryReport: state.lastRecoveryReport,
    lastCompactSavings: state.lastCompactSavings,
    workspaceFiles: state.workspaceFiles,
    workspaceContext: state.workspaceContext,
    sessionFailure: state.sessionFailure,
    loadSessionDetail: stream.loadSessionDetail,
    ...turns,
    ...actions,
  };
}
