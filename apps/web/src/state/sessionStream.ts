import { useCallback, useEffect, useRef } from 'react';
import {
  apiFetch, subscribeSessionStream, type ChatMessageItem, type ChatSession, type ChatStreamEvent, type ContextStats, type PendingApproval, type PendingQuestion, type SteeringMessageView, type WorkspaceFile,
} from '../api';
import { domainFailure, getDomain } from '../services/httpClient';
import { workspaceContextApi } from '../services/workbenchApi';
import { dispatchDesktopNotification } from '../utils/notifications';
import { type PendingEffect, type SessionState, type SessionParams } from './sessionState';
import { mapRunStatusToSessionStatus, appendMessage } from './sessionTimeline';

export type SessionStream = ReturnType<typeof useSessionStream>;

export function useSessionStream(params: SessionParams, state: SessionState) {
  const {
    setSessions, refreshGlobal, showToast,
  } = params;
  const {
    activeSessionId, setMessages, setContextStats,
    setPendingApprovals, setPendingQuestions, setEffects,
    setSelectedProviderId, setSelectedModel, setTurnEffort, resolveEffortForModel,
    streaming, setStreaming, setStreamingMsg,
    setActiveRunId, setPendingSteering, setLastRecoveryReport, setLastCompactSavings, setSessionFailure,
    setWorkspaceFiles, setWorkspaceContext, abortRef, reconnectAbortRef, activeSessionIdRef,
    skipResetForSessionRef, loadSeqRef, activeSession,
  } = state;

  const loadSessionDetailRef = useRef<(id: string) => Promise<void>>(async () => {});

  const createStreamDispatcher = useCallback(
    (sessionId: string) => {
      let draft: ChatMessageItem = {
        id: 'streaming_draft',
        sessionId,
        role: 'assistant',
        content: '',
        reasoning: '',
        toolCalls: [],
        createdAt: new Date().toISOString(),
      };
      if (activeSessionIdRef.current === sessionId) {
        setStreamingMsg(draft);
      }

      const notifiedIds = new Set<string>();
      return (ev: ChatStreamEvent) => {
        if (activeSessionIdRef.current !== sessionId) return;
        if (ev.type === 'user_message') {
          // appendMessage deduplicates strictly by message ID, so newly injected mid-turn
          // steering bubbles also appear immediately on reconnected SSE streams.
          if (ev.steering && !draft.steeringCuts?.some(c => c.id === ev.message.id)) {
            draft = { ...draft, steeringCuts: [...(draft.steeringCuts ?? []), {
              id: ev.message.id, text: draft.content.length, reasoning: draft.reasoning?.length ?? 0,
              tools: draft.toolCalls.length,
            }] };
            setStreamingMsg(draft);
          }
          setMessages((prev) => appendMessage(prev, ev.message));
        } else if (ev.type === 'context_compacted') {
          const savedTokens = Math.max(0, ev.beforeTokens - ev.afterTokens);
          const savedPercent = ev.beforeTokens > 0 ? Math.round((savedTokens / ev.beforeTokens) * 100) : 0;
          setLastCompactSavings({
            beforeTokens: ev.beforeTokens,
            afterTokens: ev.afterTokens,
            savedTokens,
            savedPercent,
          });
          setContextStats((prev) =>
            prev ? { ...prev, estimatedTokens: ev.afterTokens, compacted: true } : prev,
          );
          showToast(`已自动压缩早期对话上下文（${ev.beforeTokens} -> ${ev.afterTokens} tokens，节省 ${savedPercent}%）`);
        } else if (ev.type === 'context_usage') {
          setContextStats((prev) =>
            prev
              ? {
                  ...prev,
                  estimatedTokens: ev.promptTokens,
                  contextWindow: ev.contextWindow || prev.contextWindow,
                }
              : prev,
          );
        } else if (ev.type === 'run_status') {
          setActiveRunId(ev.runId);
          const nextStatus = mapRunStatusToSessionStatus(ev.status);
          const pauseReason =
            ev.status === 'budget_exhausted' || ev.status === 'interrupted' || ev.status === 'failed'
              ? ev.reason ?? null
              : null;
          setSessions((prev) =>
            prev.map((s) =>
              s.id === sessionId ? { ...s, status: nextStatus, lastPauseReason: pauseReason } : s,
            ),
          );

        } else if (ev.type === 'run_guidance') {
          // Only show genuinely user-facing operational notices as toasts;
          // internal LLM coaching prompts ('plugin', 'repetition', 'cycle', etc.) stay for the model only.
          if (
            ev.message?.trim() &&
            (ev.reason === 'transient_retry' || ev.reason === 'workspace_degraded')
          ) {
            showToast(ev.message.trim());
          }
        } else if (ev.type === 'steering_injected') {
          const consumedIds = new Set(ev.messages.map((m) => m.id));
          setPendingSteering((prev) => prev.filter((item) => !consumedIds.has(item.id)));
          const userCount = ev.messages.filter((m) => m.source !== 'async').length;
          if (userCount > 0) {
            showToast(`已实时注入 ${userCount} 条插话引导`);
          }
        } else if (ev.type === 'steering_queue_updated') {
          setPendingSteering(Array.isArray(ev.pending) ? ev.pending : []);
        } else if (ev.type === 'verification_completed') {
          if (ev.report.status === 'passed') {
            showToast(`交付验证通过：${ev.report.summary}`);
          }
          // Intermediate verification failures are fed back to the Agent automatically for self-repair;
          // avoid spamming user error toasts mid-run.
        } else if (ev.type === 'recovery_applied') {
          setLastRecoveryReport(ev.report);
          showToast(
            `局部联合恢复完成：保留 ${ev.report.preservedFiles.length} 个独立文件，节省 ${ev.report.savedTokens} tokens`,
          );
        } else if (ev.type === 'artifact_created') {
          // Silent internal spill to .o-artifacts/ — AI already receives the pointer in tool output
        } else if (ev.type === 'async_task_started') {
          window.dispatchEvent(new CustomEvent('oagent:async-task-changed', { detail: { sessionId, task: ev.task } }));
          showToast(`后台异步任务已启动：${ev.task.title}`);
        } else if (ev.type === 'async_task_completed') {
          window.dispatchEvent(new CustomEvent('oagent:async-task-changed', { detail: { sessionId, task: ev.task } }));
          showToast(
            `后台任务「${ev.task.title}」已${ev.task.status === 'completed' ? '完成' : ev.task.status}`,
            ev.task.status === 'failed',
          );
        } else if (ev.type === 'wakeup_triggered') {
          showToast('后台任务完成，已自动唤醒主 Agent 接续执行');
        } else if (ev.type === 'stream_rewind') {
          const thought = draft.reasoning ?? '';
          draft = { ...draft, content: draft.content.slice(0, Math.max(0, draft.content.length - ev.text)),
            reasoning: thought.slice(0, Math.max(0, thought.length - ev.reasoning)) };
          setStreamingMsg(draft);
        } else if (ev.type === 'reasoning_delta') {
          draft = { ...draft, reasoning: (draft.reasoning ?? '') + ev.delta };
          setStreamingMsg(draft);
        } else if (ev.type === 'text_delta') {
          draft = { ...draft, content: draft.content + ev.delta };
          setStreamingMsg(draft);
        } else if (ev.type === 'approval_required') {
          setPendingApprovals((prev) =>
            prev.some((a) => a.id === ev.approval.id) ? prev : [...prev, ev.approval],
          );
          if (!notifiedIds.has(ev.approval.id)) {
            notifiedIds.add(ev.approval.id);
            void dispatchDesktopNotification({
              kind: 'ask_user',
              title: 'O-Agent 需要确认操作',
              body: `${ev.approval.toolName}: ${ev.approval.reason}`,
              sessionId,
            });
          }
        } else if (ev.type === 'approval_resolved') {
          setPendingApprovals((prev) => prev.filter((a) => a.id !== ev.approvalId));
          if (ev.decision === 'allow_auto' && ev.permissionProfile) {
            const permissionProfile = ev.permissionProfile;
            setSessions((prev) =>
              prev.map((s) => (s.id === sessionId ? { ...s, permissionProfile } : s)),
            );
          }
        } else if (ev.type === 'question_required') {
          setPendingQuestions((prev) =>
            prev.some((q) => q.id === ev.question.id) ? prev : [...prev, ev.question],
          );
          if (!notifiedIds.has(ev.question.id)) {
            notifiedIds.add(ev.question.id);
            void dispatchDesktopNotification({
              kind: 'ask_user',
              title: 'O-Agent 等待你的回复',
              body: ev.question.question.slice(0, 120),
              sessionId,
            });
          }
        } else if (ev.type === 'question_resolved') {
          setPendingQuestions((prev) => prev.filter((q) => q.id !== ev.questionId));
        } else if (ev.type === 'tool_start') {
          draft = {
            ...draft,
            toolCalls: draft.toolCalls.some((t) => t.id === ev.tool.id)
              ? draft.toolCalls
              : [...draft.toolCalls, ev.tool],
          };
          setStreamingMsg(draft);
        } else if (ev.type === 'tool_output_delta') {
          const MAX_LIVE_STREAM_CHARS = 12_000;
          const trimBanner = '…[较早实时输出已折叠，工具结束后可查看完整输出]\n';
          draft = {
            ...draft,
            toolCalls: draft.toolCalls.map((t) => {
              if (t.id !== ev.toolCallId) return t;
              const base = (t.streamOutput ?? '').startsWith(trimBanner)
                ? (t.streamOutput ?? '').slice(trimBanner.length)
                : (t.streamOutput ?? '');
              const combined = `${base}${ev.chunk}`;
              const trimmed =
                combined.length > MAX_LIVE_STREAM_CHARS
                  ? `${trimBanner}${combined.slice(-MAX_LIVE_STREAM_CHARS)}`
                  : combined;
              return { ...t, streamOutput: trimmed };
            }),
          };
          setStreamingMsg(draft);
        } else if (ev.type === 'tool_result') {
          draft = {
            ...draft,
            toolCalls: draft.toolCalls.map((t) => (t.id === ev.tool.id ? ev.tool : t)),
          };
          setStreamingMsg(draft);
        } else if (ev.type === 'plan_update') {
          setSessions((prev) =>
            prev.map((s) => (s.id === sessionId ? { ...s, planSteps: ev.steps } : s)),
          );
        } else if (ev.type === 'capability_created') {
          showToast(`助手现场创建并挂载了新工具：${ev.capability.name}`);
          void refreshGlobal();
        } else if (ev.type === 'done') {
          setStreamingMsg(null);
          if (ev.runStatus) {
            const nextStatus = mapRunStatusToSessionStatus(ev.runStatus);
            setSessions((prev) =>
              prev.map((s) => (s.id === sessionId ? { ...s, status: nextStatus } : s)),
            );
          }
          setMessages((prev) =>
            appendMessage(prev, { ...ev.message, runStatus: ev.runStatus }),
          );
          if (ev.runStatus !== 'cancelled') {
            const summaryTitle =
              ev.runStatus === 'failed'
                ? 'O-Agent 任务执行失败'
                : ev.runStatus === 'budget_exhausted' || ev.runStatus === 'interrupted'
                  ? 'O-Agent 任务已暂停'
                  : 'O-Agent 任务已完成';
            const snippet = ev.runStatus === 'completed' ? (ev.message.content || '').replace(/\s+/g, ' ').trim().slice(0, 100) : '';
            void dispatchDesktopNotification({
              kind: 'task_complete',
              title: summaryTitle,
              body: snippet || '可返回工作台查看结果。',
              sessionId,
            });
          }
          void refreshGlobal();
          void loadSessionDetailRef.current(sessionId);
          // Re-check shortly so queued follow-ups or immediate interrupt replacement runs auto-attach cleanly
          for (const delayMs of [160, 500]) {
            setTimeout(() => {
              if (activeSessionIdRef.current === sessionId && !abortRef.current && !reconnectAbortRef.current) {
                void loadSessionDetailRef.current(sessionId);
              }
            }, delayMs);
          }
        } else if (ev.type === 'error') {
          showToast(ev.error, true);
        }
      };
    },
    [refreshGlobal, setSessions, showToast],
  );

  const loadSessionDetail = useCallback(
    async (id: string) => {
      const seq = ++loadSeqRef.current;
      try {
        const [res, filesRes, wsCtx] = await Promise.all([
          apiFetch<{
            session: ChatSession;
            messages: ChatMessageItem[];
            isRunning?: boolean;
            activeRunId?: string | null;
            lastPauseReason?: string;
            pendingApprovals?: PendingApproval[];
            pendingEffects?: PendingEffect[];
            pendingQuestions?: PendingQuestion[];
            pendingSteering?: SteeringMessageView[];
            contextStats?: ContextStats;
          }>(`/api/v2/sessions/${id}`),
          getDomain<{ files: WorkspaceFile[] }>(`/api/v2/sessions/${id}/files`),
          workspaceContextApi.getContext(id),
        ]);
        if (seq !== loadSeqRef.current || activeSessionIdRef.current !== id) return;
        setMessages(res.messages);
        setPendingApprovals(res.pendingApprovals ?? []);
        setEffects({ session: id, rows: res.pendingEffects ?? [] });
        setPendingQuestions(res.pendingQuestions ?? []);
        setActiveRunId(res.activeRunId ?? null);
        if (Array.isArray(res.pendingSteering)) {
          setPendingSteering(res.pendingSteering.filter((item) => item.source !== 'async'));
        } else if (!res.isRunning) {
          setPendingSteering([]);
        }
        setContextStats(res.contextStats ?? null);
        setSessionFailure([filesRes, wsCtx].find(result => result.source !== 'live'));
        setWorkspaceFiles(filesRes.data?.files ?? []);
        setWorkspaceContext(wsCtx.data ?? { rulesFile: null, skills: [] });
        setSessions((prev) =>
          prev.map((s) =>
            s.id === id ? { ...res.session, lastPauseReason: res.lastPauseReason ?? null } : s,
          ),
        );
        if (res.session.providerId) setSelectedProviderId(res.session.providerId);
        if (res.session.model) setSelectedModel(res.session.model);
        if (res.session.providerId && res.session.model) {
          setTurnEffort(resolveEffortForModel(res.session.providerId, res.session.model));
        }

        if (res.isRunning && !abortRef.current && !reconnectAbortRef.current) {
          const ctrl = new AbortController();
          reconnectAbortRef.current = ctrl;
          setStreaming(true);
          const onEvent = createStreamDispatcher(id);
          void subscribeSessionStream(id, onEvent, ctrl.signal, 0)
            .catch((err) => {
              if (!ctrl.signal.aborted && activeSessionIdRef.current === id) setSessionFailure(domainFailure(err));
            })
            .finally(() => {
              if (reconnectAbortRef.current === ctrl) {
                reconnectAbortRef.current = null;
                if (activeSessionIdRef.current === id) {
                  setStreaming(false);
                  setStreamingMsg(null);
                }
              }
            });
        }
      } catch (err) {
        if (seq === loadSeqRef.current && activeSessionIdRef.current === id) setSessionFailure(domainFailure(err));
      }
    },
    [createStreamDispatcher, setSessions, resolveEffortForModel, setSelectedProviderId, setSelectedModel, setTurnEffort],
  );
  loadSessionDetailRef.current = loadSessionDetail;

  useEffect(() => {
    if (activeSessionId && skipResetForSessionRef.current === activeSessionId) {
      skipResetForSessionRef.current = null;
      return;
    }
    abortRef.current?.abort();
    abortRef.current = null;
    reconnectAbortRef.current?.abort();
    reconnectAbortRef.current = null;
    setStreaming(false);
    setStreamingMsg(null);
    setActiveRunId(null);
    setPendingSteering([]);
    setLastRecoveryReport(null);
    setLastCompactSavings(null);
    setSessionFailure(undefined);
    setMessages([]);
    if (activeSessionId) {
      void loadSessionDetail(activeSessionId);
    } else {
      setPendingApprovals([]);
      setPendingQuestions([]);
      setContextStats(null);
      setWorkspaceFiles([]);
      setWorkspaceContext({ rulesFile: null, skills: [] });
    }
  }, [activeSessionId, loadSessionDetail]);

  useEffect(() => {
    if (!activeSession || streaming || activeSession.status !== 'waiting_async') return;
    const timer = setInterval(() => {
      void loadSessionDetail(activeSession.id);
    }, 3500);
    return () => clearInterval(timer);
  }, [activeSession?.id, activeSession?.status, streaming, loadSessionDetail]);


  return {
    loadSessionDetail, createStreamDispatcher,
  };
}
