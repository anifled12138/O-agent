import { useCallback } from 'react';
import {
  apiFetch, streamChatTurn, streamStepRewrite, type ChatMessageItem, type ChatSession, type ChatStreamEvent, type MessageAttachment, type SteeringMessageView,
} from '../api';
import { type SessionState, type SessionParams } from './sessionState';
import { type SessionStream } from './sessionStream';

function fileToBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result ?? ''));
    reader.onerror = () => reject(new Error(`无法读取文件 ${file.name}`));
    reader.readAsDataURL(file);
  });
}

export type SessionTurns = ReturnType<typeof useSessionTurns>;

export function useSessionTurns(params: SessionParams, state: SessionState, { createStreamDispatcher, loadSessionDetail }: SessionStream) {
  const {
    providers, sessions, setSessions, setPage, setRightOpen, showToast,
  } = params;
  const {
    activeSessionId, setActiveSessionId, setMessages, setContextStats, pendingApprovals,
    setPendingApprovals, pendingQuestions, setPendingQuestions, setResolvingEffect, input,
    setInput, attachments, setAttachments, uploadingFiles, drafts, updateDraft, adoptDraft, selectedProviderId, selectedModel,
    setSelectedProviderId, setSelectedModel, turnEffort, setTurnEffort, composerDefaultsRef,
    resolveEffortForModel, defaultPermission, streaming, setStreaming, setStreamingMsg,
    activeRunId, setPendingSteering, abortRef, activeSessionIdRef, skipResetForSessionRef, creatingSessionRef, activeSession,
  } = state;

  const handleNewChat = useCallback(() => {
    // Never block starting a new task while another session is running in the background;
    // switching activeSessionId detaches the old SSE viewer without stopping the backend run.
    const pref = composerDefaultsRef.current;
    if (pref.providerId && pref.model) {
      setSelectedProviderId(pref.providerId);
      setSelectedModel(pref.model);
      setTurnEffort(resolveEffortForModel(pref.providerId, pref.model, pref));
    }
    const existingEmpty = sessions.find(
      (s) =>
        s.id !== activeSessionId && !drafts.has(s.id) &&
        s.status === 'idle' &&
        (s.messageCount ?? 0) === 0 &&
        s.planSteps.length === 0 &&
        s.title === '新对话',
    );
    if (existingEmpty) {
      setActiveSessionId(existingEmpty.id);
      setPage('chat');
      return;
    }
    if (activeSessionId === null) {
      abortRef.current?.abort();
      abortRef.current = null;
      setStreaming(false);
      setStreamingMsg(null);
    }
    setActiveSessionId(null);
    setMessages([]);
    setPendingApprovals([]);
    setPendingQuestions([]);
    setContextStats(null);
    setRightOpen(false);
    setPage('chat');
  }, [
    activeSessionId,
    sessions,
    setPage,
    setRightOpen,
    composerDefaultsRef,
    resolveEffortForModel,
    setSelectedProviderId,
    setSelectedModel,
    setTurnEffort,
    setActiveSessionId,
    setMessages,
    drafts,
    setPendingApprovals,
    setPendingQuestions,
    setContextStats,
    abortRef,
    setStreaming,
    setStreamingMsg,
  ]);

  const createNewSession = useCallback(
    async (initialTitle?: string, options?: { skipResetEffect?: boolean }): Promise<ChatSession> => {
      if (creatingSessionRef.current) return creatingSessionRef.current;
      const task = (async () => {
        const cleanTitle = initialTitle?.replace(/\s+/g, ' ').trim().slice(0, 32) || undefined;
        const res = await apiFetch<{ session: ChatSession }>('/api/v2/sessions', {
          method: 'POST',
          body: JSON.stringify({
            title: cleanTitle,
            lazyWorkspace: true,
            permissionProfile: defaultPermission,
            providerId: selectedProviderId || undefined,
            model: selectedModel || undefined,
          }),
        });
        const created = res.session;
        if (created.permissionProfile !== defaultPermission) throw new Error('新会话权限与所选档位不一致');
        adoptDraft(created.id);
        setSessions((prev) => [created, ...prev.filter(s => s.id !== created.id)]);
        if (activeSessionIdRef.current !== null) return created;
        if (options?.skipResetEffect) {
          skipResetForSessionRef.current = created.id;
        }
        setActiveSessionId(created.id);
        setMessages([]);
        setPendingApprovals([]);
        setPage('chat');
        return created;
      })();
      creatingSessionRef.current = task;
      try {
        return await task;
      } finally {
        creatingSessionRef.current = null;
      }
    },
    [selectedProviderId, selectedModel, defaultPermission, setSessions, setPage],
  );

  const handleAddFiles = useCallback(
    async (files: File[], replaceId?: string) => {
      if (!files.length) return false;
      let owner = activeSession?.id ?? null;
      updateDraft(owner, d => ({ ...d, uploads: d.uploads + 1 }));
      try {
        const session = activeSession ?? (await createNewSession());
        owner = session.id;
        const uploaded: MessageAttachment[] = [];
        for (const f of files) {
          const dataUrl = await fileToBase64(f);
          const res = await apiFetch<{ attachment: MessageAttachment }>(
            `/api/v2/sessions/${session.id}/attachments`,
            {
              method: 'POST',
              body: JSON.stringify({
                name: f.name || `paste-${Date.now()}.png`,
                mimeType: f.type || 'application/octet-stream',
                base64: dataUrl,
              }),
            },
          );
          uploaded.push(res.attachment);
        }
        updateDraft(owner, d => ({ ...d, attachments: replaceId
          ? d.attachments.map(a => a.id === replaceId ? uploaded[0] : a)
          : [...d.attachments, ...uploaded] }));
        if (!replaceId && activeSessionIdRef.current === owner) showToast(`已附加 ${uploaded.length} 个文件`);
        return true;
      } catch (err) {
        showToast(err instanceof Error ? err.message : String(err), true);
        return false;
      } finally {
        updateDraft(owner, d => ({ ...d, uploads: d.uploads - 1 }));
      }
    },
    [activeSession, createNewSession, showToast, updateDraft],
  );

  const handleSend = useCallback(
    async (
      overrideText?: string,
      overrideSession?: ChatSession,
      options?: { taskMode?: 'continue' | 'new' },
    ) => {
      const text = (overrideText ?? input).trim();
      const sendAttachments = overrideText ? [] : attachments;
      if ((!text && sendAttachments.length === 0) || streaming || uploadingFiles) return;

      if (providers.length === 0) {
        showToast('请先配置一个大模型 API Key', true);
        setPage('settings');
        return;
      }

      const prevInput = input;
      const prevAttachments = attachments;
      if (!overrideText) {
        setInput('');
        setAttachments([]);
      }
      setStreaming(true);
      let receivedAnyEvent = false;
      let ctrl: AbortController | null = null;
      let targetSessionId = overrideSession?.id ?? activeSession?.id ?? '';

      try {
        const session =
          overrideSession ?? activeSession ?? (await createNewSession(text, { skipResetEffect: true }));
        targetSessionId = session.id;
        if (activeSessionIdRef.current && activeSessionIdRef.current !== session.id) {
          throw new Error('会话已切换，消息已保留在原草稿');
        }
        activeSessionIdRef.current = session.id;
        ctrl = new AbortController();
        abortRef.current = ctrl;
        const baseDispatch = createStreamDispatcher(session.id);
        const onEvent = (ev: ChatStreamEvent) => {
          receivedAnyEvent = true;
          baseDispatch(ev);
        };

        const effortToSend = turnEffort && turnEffort !== 'auto' ? turnEffort : undefined;
        await streamChatTurn(
          session.id,
          {
            content: text,
            effort: effortToSend,
            attachments: sendAttachments.length > 0 ? sendAttachments : undefined,
            providerId: selectedProviderId || undefined,
            model: selectedModel || undefined,
            taskMode: options?.taskMode,
          },
          onEvent,
          ctrl.signal,
        );
      } catch (err) {
        if (!(err instanceof Error && err.name === 'AbortError')) {
          if (!receivedAnyEvent && !overrideText) {
            updateDraft(targetSessionId || null, d => ({ ...d,
              input: [prevInput, d.input].filter(Boolean).join('\n'),
              attachments: [...prevAttachments, ...d.attachments],
            }));
          }
          showToast(err instanceof Error ? err.message : String(err), true);
        }
      } finally {
        if (abortRef.current === ctrl) {
          abortRef.current = null;
          if (!targetSessionId || activeSessionIdRef.current === targetSessionId) {
            setStreaming(false);
            setStreamingMsg(null);
            setPendingApprovals([]);
            setPendingQuestions([]);
          }
        }
      }
    },
    [
      input,
      attachments,
      uploadingFiles, updateDraft, setInput, setAttachments,
      streaming,
      providers.length,
      activeSession,
      createNewSession,
      createStreamDispatcher,
      turnEffort,
      selectedProviderId,
      selectedModel,
      setPage,
      showToast,
    ],
  );

  const handleRewriteStep = useCallback(
    async (stepId: string, instruction: string, restoreCheckpoint: boolean) => {
      if (!activeSession || streaming) return;
      if (providers.length === 0) {
        showToast('请先配置一个大模型 API Key', true);
        setPage('settings');
        return;
      }
      const targetSessionId = activeSession.id;
      const ctrl = new AbortController();
      setStreaming(true);
      abortRef.current = ctrl;
      try {
        const onEvent = createStreamDispatcher(targetSessionId);
        await streamStepRewrite(
          targetSessionId,
          stepId,
          { instruction, restoreCheckpoint },
          onEvent,
          ctrl.signal,
        );
      } catch (err) {
        if (!(err instanceof Error && err.name === 'AbortError')) {
          showToast(err instanceof Error ? err.message : String(err), true);
        }
      } finally {
        if (abortRef.current === ctrl) {
          abortRef.current = null;
          if (activeSessionIdRef.current === targetSessionId) {
            setStreaming(false);
            setStreamingMsg(null);
            setPendingApprovals([]);
            setPendingQuestions([]);
          }
        }
      }
    },
    [activeSession, streaming, providers.length, createStreamDispatcher, setPage, showToast],
  );

  const handleRollbackStep = useCallback(
    async (stepId: string) => {
      if (!activeSession || streaming) return;
      try {
        const res = await apiFetch<{
          ok: boolean;
          verified: boolean;
          invalidatedDownstreamIds: string[];
          preservedDoneIds: string[];
          session: ChatSession;
        }>(`/api/v2/sessions/${activeSession.id}/steps/${encodeURIComponent(stepId)}/rollback`, {
          method: 'POST',
        });
        setSessions((prev) => prev.map((s) => (s.id === res.session.id ? res.session : s)));
        await loadSessionDetail(activeSession.id);
        showToast(
          `已恢复工作区至该步骤检查点（保留 ${res.preservedDoneIds.length} 个已完成步骤，重置 ${res.invalidatedDownstreamIds.length} 个下游步骤）`,
        );
      } catch (err) {
        showToast(err instanceof Error ? err.message : String(err), true);
      }
    },
    [activeSession, streaming, setSessions, loadSessionDetail, showToast],
  );

  const resolveEffect = useCallback(
    async (id: string, invocation: string, outcome: string, note: string) => {
      if (!note.trim() || !outcome) return;
      setResolvingEffect(true);
      try {
        await apiFetch(`/api/v2/sessions/${id}/effects/${invocation}/resolve`, {
          method: 'POST',
          body: JSON.stringify({ outcome, note }),
        });
        if (activeSessionIdRef.current === id) await loadSessionDetail(id);
        showToast('已记录核实结果，未自动重试');
      } catch (error) {
        showToast(String(error), true);
      } finally {
        setResolvingEffect(false);
      }
    },
    [loadSessionDetail, showToast],
  );

  const handleResolveApproval = useCallback(
    async (approvalId: string, decision: 'allow' | 'allow_auto' | 'allow_tool' | 'deny') => {
      const targetSessionId =
        pendingApprovals.find((a) => a.id === approvalId)?.sessionId ?? activeSessionId;
      if (!targetSessionId) return;
      try {
        await apiFetch(`/api/v2/sessions/${targetSessionId}/approvals/${approvalId}`, {
          method: 'POST',
          body: JSON.stringify({ decision }),
        });
        setPendingApprovals((prev) => prev.filter((a) => a.id !== approvalId));
      } catch (err) {
        showToast(err instanceof Error ? err.message : String(err), true);
      }
    },
    [pendingApprovals, activeSessionId, showToast],
  );

  const handleAnswerQuestion = useCallback(
    async (questionId: string, answer: string) => {
      const targetSessionId =
        pendingQuestions.find((q) => q.id === questionId)?.sessionId ?? activeSessionId;
      if (!targetSessionId) return;
      try {
        await apiFetch(`/api/v2/sessions/${targetSessionId}/questions/${questionId}`, {
          method: 'POST',
          body: JSON.stringify({ answer }),
        });
        setPendingQuestions((prev) => prev.filter((q) => q.id !== questionId));
      } catch (err) {
        showToast(err instanceof Error ? err.message : String(err), true);
      }
    },
    [pendingQuestions, activeSessionId, showToast],
  );

  const handleStop = useCallback(async () => {
    const id = activeSessionId;
    if (!id) return;
    try {
      const result = await apiFetch<{ status: 'idle' | 'stop_requested' }>(`/api/v2/sessions/${id}/stop`, {
        method: 'POST',
      });
      if (activeSessionIdRef.current !== id) return;
      if (result.status === 'idle') await loadSessionDetail(id);
      else showToast('已请求停止，正在等待任务退出');
    } catch (error) {
      showToast('停止请求未确认：' + String(error), true);
      if (activeSessionIdRef.current === id) await loadSessionDetail(id);
    }
  }, [activeSessionId, loadSessionDetail, showToast]);

  const scheduleReplacementAttach = useCallback(
    (sessionId: string) => {
      for (const delayMs of [180, 550, 1100]) {
        setTimeout(() => {
          if (activeSessionIdRef.current === sessionId && !abortRef.current) {
            void loadSessionDetail(sessionId);
          }
        }, delayMs);
      }
    },
    [activeSessionIdRef, abortRef, loadSessionDetail],
  );

  const handleSteer = useCallback(
    async (content: string, mode: 'steer' | 'follow_up' | 'interrupt'): Promise<boolean> => {
      const clean = content.trim();
      if (!activeSessionId || !clean) return false;
      const targetSessionId = activeSessionId;
      try {
        const res = await apiFetch<{ ok: boolean; pending?: SteeringMessageView[]; delivery?: string }>(
          `/api/v2/sessions/${targetSessionId}/steer`,
          {
            method: 'POST',
            body: JSON.stringify({
              content: clean,
              mode,
              ...(mode === 'interrupt' && activeRunId ? { expectedRunId: activeRunId } : {}),
            }),
          },
        );
        if (activeSessionIdRef.current === targetSessionId) {
          setPendingSteering((res.pending ?? []).filter((item) => item.source !== 'async'));
        }
        if (mode === 'interrupt') {
          showToast('已请求立即打断当前生成，马上切入你的新提问');
          scheduleReplacementAttach(targetSessionId);
        } else {
          showToast(
            mode === 'steer'
              ? '已加入插话队列，将在下一步安全边界注入'
              : '已加入续跑队列，当前任务完成后自动执行',
          );
        }
        return true;
      } catch (err) {
        showToast(err instanceof Error ? err.message : String(err), true);
        if (activeSessionIdRef.current === targetSessionId) {
          void loadSessionDetail(targetSessionId);
        }
        return false;
      }
    },
    [activeSessionId, activeRunId, activeSessionIdRef, setPendingSteering, showToast, loadSessionDetail, scheduleReplacementAttach],
  );

  const handleUpdateSteer = useCallback(
    async (
      steerId: string,
      patch: { content?: string; mode?: 'steer' | 'follow_up'; expectedRevision?: number },
    ): Promise<boolean> => {
      if (!activeSessionId) return false;
      const targetSessionId = activeSessionId;
      try {
        const res = await apiFetch<{ ok: boolean; pending?: SteeringMessageView[] }>(
          `/api/v2/sessions/${targetSessionId}/steer/${encodeURIComponent(steerId)}`,
          { method: 'PATCH', body: JSON.stringify(patch) },
        );
        if (activeSessionIdRef.current === targetSessionId) {
          setPendingSteering((res.pending ?? []).filter((item) => item.source !== 'async'));
        }
        return true;
      } catch (err) {
        showToast(err instanceof Error ? err.message : String(err), true);
        if (activeSessionIdRef.current === targetSessionId) {
          void loadSessionDetail(targetSessionId);
        }
        return false;
      }
    },
    [activeSessionId, activeSessionIdRef, setPendingSteering, showToast, loadSessionDetail],
  );

  const handleDeleteSteer = useCallback(
    async (steerId: string): Promise<boolean> => {
      if (!activeSessionId) return false;
      const targetSessionId = activeSessionId;
      try {
        const res = await apiFetch<{ ok: boolean; pending?: SteeringMessageView[] }>(
          `/api/v2/sessions/${targetSessionId}/steer/${encodeURIComponent(steerId)}`,
          { method: 'DELETE' },
        );
        if (activeSessionIdRef.current === targetSessionId) {
          setPendingSteering((res.pending ?? []).filter((item) => item.source !== 'async'));
        }
        showToast('已撤回该条待执行消息');
        return true;
      } catch (err) {
        showToast(err instanceof Error ? err.message : String(err), true);
        if (activeSessionIdRef.current === targetSessionId) {
          void loadSessionDetail(targetSessionId);
        }
        return false;
      }
    },
    [activeSessionId, activeSessionIdRef, setPendingSteering, showToast, loadSessionDetail],
  );

  const handlePromoteInterruptSteer = useCallback(
    async (steerId: string, expectedRevision?: number): Promise<boolean> => {
      if (!activeSessionId) return false;
      const targetSessionId = activeSessionId;
      try {
        const res = await apiFetch<{ ok: boolean; pending?: SteeringMessageView[] }>(
          `/api/v2/sessions/${targetSessionId}/steer/${encodeURIComponent(steerId)}/interrupt`,
          {
            method: 'POST',
            body: JSON.stringify({
              ...(activeRunId ? { expectedRunId: activeRunId } : {}),
              ...(expectedRevision !== undefined ? { expectedRevision } : {}),
            }),
          },
        );
        if (activeSessionIdRef.current === targetSessionId) {
          setPendingSteering((res.pending ?? []).filter((item) => item.source !== 'async'));
        }
        showToast('已请求立即打断当前生成，马上执行该条提问');
        scheduleReplacementAttach(targetSessionId);
        return true;
      } catch (err) {
        showToast(err instanceof Error ? err.message : String(err), true);
        if (activeSessionIdRef.current === targetSessionId) {
          void loadSessionDetail(targetSessionId);
        }
        return false;
      }
    },
    [activeSessionId, activeRunId, activeSessionIdRef, setPendingSteering, showToast, loadSessionDetail, scheduleReplacementAttach],
  );

  const handleEditResend = useCallback(
    async (messageId: string, newContent: string) => {
      if (!activeSession || streaming) return;
      if (providers.length === 0) {
        showToast('请先配置一个大模型 API Key', true);
        setPage('settings');
        return;
      }
      try {
        const res = await apiFetch<{ messages: ChatMessageItem[] }>(
          `/api/v2/sessions/${activeSession.id}/rewind`,
          { method: 'POST', body: JSON.stringify({ messageId }) },
        );
        setMessages(res.messages);
        await handleSend(newContent, activeSession);
      } catch (err) {
        showToast(err instanceof Error ? err.message : String(err), true);
      }
    },
    [activeSession, streaming, providers.length, handleSend, setPage, showToast],
  );


  return {
    handleNewChat, createNewSession, handleAddFiles, handleSend, handleRewriteStep,
    handleRollbackStep, resolveEffect, handleResolveApproval, handleAnswerQuestion, handleStop,
    handleSteer, handleUpdateSteer, handleDeleteSteer, handlePromoteInterruptSteer, handleEditResend,
  };
}
