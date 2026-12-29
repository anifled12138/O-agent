import { useCallback, useEffect, useRef, useState, type Dispatch, type SetStateAction } from 'react';
import {
  apiFetch,
  DEFAULT_PERMISSION_PROFILE,
  permissionLabels,
  buildOrderedEnabledModels,
  streamChatTurn,
  streamStepRewrite,
  subscribeSessionStream,
  type ChatMessageItem,
  type ChatSession,
  type ChatStreamEvent,
  type CloudLinkStatus,
  type ContextRecoveryReport,
  type ContextStats,
  type HealthInfo,
  type MessageAttachment,
  type PendingApproval,
  type PendingQuestion,
  type PermissionProfile,
  type ProviderItem,
  type RuntimeNodeInfo,
  type SteeringMessageView,
  type WorkspaceFile,
} from '../api';
import { domainFailure, getDomain, type DomainState } from '../services/httpClient';
import { workspaceContextApi, type WorkspaceProjectContextView } from '../services/workbenchApi';
import type { PageKey, RightDrawerTab } from './useWorkbenchUI';

export type PendingEffect = { id: string; toolName: string; startedAt: string; argsDigest: string };
export interface CompactSavingsView {
  beforeTokens: number;
  afterTokens: number;
  savedTokens: number;
  savedPercent: number;
}

function mapRunStatusToSessionStatus(status: string): ChatSession['status'] {
  if (
    status === 'running' ||
    status === 'waiting_approval' ||
    status === 'waiting_user' ||
    status === 'verifying' ||
    status === 'budget_exhausted' ||
    status === 'needs_reconciliation' ||
    status === 'interrupted'
  ) {
    return status;
  }
  if (status === 'failed') return 'error';
  return 'idle';
}

function fileToBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result ?? ''));
    reader.onerror = () => reject(new Error(`无法读取文件 ${file.name}`));
    reader.readAsDataURL(file);
  });
}

export function useActiveSession(params: {
  health: HealthInfo | null;
  nodes: RuntimeNodeInfo[];
  cloudLink: CloudLinkStatus | null;
  providers: ProviderItem[];
  modelOrder: string[];
  sessions: ChatSession[];
  setSessions: Dispatch<SetStateAction<ChatSession[]>>;
  refreshGlobal: () => Promise<void>;
  setPage: (page: PageKey) => void;
  setRightOpen: (open: boolean) => void;
  forceOpenDrawerTab: (tab: RightDrawerTab) => void;
  showToast: (msg: string, err?: boolean) => void;
}) {
  const {
    health,
    nodes,
    cloudLink,
    providers,
    modelOrder,
    sessions,
    setSessions,
    refreshGlobal,
    setPage,
    setRightOpen,
    forceOpenDrawerTab,
    showToast,
  } = params;

  const [activeSessionId, setActiveSessionId] = useState<string | null>(null);
  const [messages, setMessages] = useState<ChatMessageItem[]>([]);
  const [contextStats, setContextStats] = useState<ContextStats | null>(null);
  const [pendingApprovals, setPendingApprovals] = useState<PendingApproval[]>([]);
  const [pendingQuestions, setPendingQuestions] = useState<PendingQuestion[]>([]);
  const [effects, setEffects] = useState<{ session: string; rows: PendingEffect[] }>();
  const [resolvingEffect, setResolvingEffect] = useState(false);

  const [input, setInput] = useState('');
  const [attachments, setAttachments] = useState<MessageAttachment[]>([]);
  const [uploadingFiles, setUploadingFiles] = useState(false);
  const [compacting, setCompacting] = useState(false);
  const [selectedProviderId, setSelectedProviderId] = useState<string>('');
  const [selectedModel, setSelectedModel] = useState<string>('');
  const [turnEffort, setTurnEffort] = useState('');
  const [defaultPermission, setDefaultPermission] = useState<PermissionProfile>(DEFAULT_PERMISSION_PROFILE);

  const [streaming, setStreaming] = useState(false);
  const [streamingMsg, setStreamingMsg] = useState<ChatMessageItem | null>(null);
  const [pendingSteerCount, setPendingSteerCount] = useState(0);
  const [lastRecoveryReport, setLastRecoveryReport] = useState<ContextRecoveryReport | null>(null);
  const [lastCompactSavings, setLastCompactSavings] = useState<CompactSavingsView | null>(null);

  // Live workspace context & files for @ mentions in MinimalComposer
  const [sessionFailure, setSessionFailure] = useState<DomainState>();
  const [workspaceFiles, setWorkspaceFiles] = useState<WorkspaceFile[]>([]);
  const [workspaceContext, setWorkspaceContext] = useState<WorkspaceProjectContextView>({
    rulesFile: null,
    skills: [],
  });

  const abortRef = useRef<AbortController | null>(null);
  const reconnectAbortRef = useRef<AbortController | null>(null);
  const activeSessionIdRef = useRef<string | null>(null);
  const loadSeqRef = useRef(0);
  const creatingSessionRef = useRef<Promise<ChatSession> | null>(null);
  const selectedModelRef = useRef<{ providerId: string; model: string }>({ providerId: '', model: '' });

  activeSessionIdRef.current = activeSessionId;
  selectedModelRef.current = { providerId: selectedProviderId, model: selectedModel };

  useEffect(() => {
    setTurnEffort('');
  }, [activeSessionId, selectedProviderId, selectedModel]);

  // Keep selected model synced with ordered enabled providers
  useEffect(() => {
    const ordered = buildOrderedEnabledModels(providers, modelOrder);
    if (ordered.length > 0) {
      const currentKey = `${selectedModelRef.current.providerId}::${selectedModelRef.current.model}`;
      if (!ordered.some((e) => e.key === currentKey)) {
        setSelectedProviderId(ordered[0].providerId);
        setSelectedModel(ordered[0].model.id);
      }
    } else {
      setSelectedProviderId('');
      setSelectedModel('');
    }
  }, [providers, modelOrder]);

  const loadSessionDetailRef = useRef<(id: string) => Promise<void>>(async () => {});

  const createStreamDispatcher = useCallback(
    (sessionId: string, options?: { isReconnect?: boolean }) => {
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

      return (ev: ChatStreamEvent) => {
        if (activeSessionIdRef.current !== sessionId) return;
        if (ev.type === 'user_message') {
          if (!options?.isReconnect) {
            setMessages((prev) =>
              prev.some((m) => m.id === ev.message.id) ? prev : [...prev, ev.message],
            );
          }
        } else if (ev.type === 'context_compacted') {
          const savedTokens = Math.max(0, ev.beforeTokens - ev.afterTokens);
          const savedPercent = ev.beforeTokens > 0 ? Math.round((savedTokens / ev.beforeTokens) * 100) : 0;
          setLastCompactSavings({
            beforeTokens: ev.beforeTokens,
            afterTokens: ev.afterTokens,
            savedTokens,
            savedPercent,
          });
          showToast(`已自动压缩早期对话上下文（${ev.beforeTokens} -> ${ev.afterTokens} tokens，节省 ${savedPercent}%）`);
        } else if (ev.type === 'run_status') {
          const nextStatus = mapRunStatusToSessionStatus(ev.status);
          const pauseReason =
            ev.status === 'budget_exhausted' || ev.status === 'interrupted'
              ? ev.reason ?? null
              : null;
          setSessions((prev) =>
            prev.map((s) =>
              s.id === sessionId ? { ...s, status: nextStatus, lastPauseReason: pauseReason } : s,
            ),
          );
          if (ev.status === 'budget_exhausted' || ev.status === 'interrupted') {
            showToast(ev.reason || '任务已按预算或中断边界暂停，可随时一键恢复');
          }
        } else if (ev.type === 'steering_injected') {
          setPendingSteerCount((c) => Math.max(0, c - ev.messages.length));
          showToast(`已实时注入 ${ev.messages.length} 条插话引导约束`);
        } else if (ev.type === 'verification_completed') {
          if (ev.report.status === 'passed') {
            showToast(`交付验证通过：${ev.report.summary}`);
          } else if (ev.report.status === 'failed') {
            showToast(`交付验证未通过：${ev.report.summary}`, true);
          } else {
            showToast(`验证状态：${ev.report.summary}`);
          }
        } else if (ev.type === 'recovery_applied') {
          setLastRecoveryReport(ev.report);
          showToast(
            `局部联合恢复完成：保留 ${ev.report.preservedFiles.length} 个独立文件，节省 ${ev.report.savedTokens} tokens`,
          );
        } else if (ev.type === 'artifact_created') {
          // Silent internal spill to .o-artifacts/ — AI already receives the pointer in tool output
        } else if (ev.type === 'async_task_started') {
          showToast(`后台异步任务已启动：${ev.task.title}`);
        } else if (ev.type === 'async_task_completed') {
          showToast(
            `后台任务「${ev.task.title}」已${ev.task.status === 'completed' ? '完成' : ev.task.status}`,
            ev.task.status === 'failed',
          );
        } else if (ev.type === 'wakeup_triggered') {
          showToast('后台任务完成，已自动唤醒主 Agent 接续执行');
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
          draft = {
            ...draft,
            toolCalls: draft.toolCalls.map((t) => {
              if (t.id !== ev.toolCallId) return t;
              const combined = `${t.streamOutput ?? ''}${ev.chunk}`;
              const trimmed =
                combined.length > MAX_LIVE_STREAM_CHARS
                  ? combined.slice(-MAX_LIVE_STREAM_CHARS)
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
            prev.some((m) => m.id === ev.message.id) ? prev : [...prev, ev.message],
          );
          void refreshGlobal();
          void loadSessionDetailRef.current(sessionId);
          // Re-check shortly in case a queued follow-up turn auto-started right after this run closed
          setTimeout(() => {
            if (activeSessionIdRef.current === sessionId && !abortRef.current && !reconnectAbortRef.current) {
              void loadSessionDetailRef.current(sessionId);
            }
          }, 350);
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
        if (Array.isArray(res.pendingSteering)) {
          setPendingSteerCount(res.pendingSteering.length);
        } else if (!res.isRunning) {
          setPendingSteerCount(0);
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

        if (res.isRunning && !abortRef.current && !reconnectAbortRef.current) {
          const ctrl = new AbortController();
          reconnectAbortRef.current = ctrl;
          setStreaming(true);
          const onEvent = createStreamDispatcher(id, { isReconnect: true });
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
    [createStreamDispatcher, setSessions],
  );
  loadSessionDetailRef.current = loadSessionDetail;

  useEffect(() => {
    abortRef.current?.abort();
    abortRef.current = null;
    reconnectAbortRef.current?.abort();
    reconnectAbortRef.current = null;
    setStreaming(false);
    setStreamingMsg(null);
    setPendingSteerCount(0);
    setLastRecoveryReport(null);
    setLastCompactSavings(null);
    setAttachments([]);
    setSessionFailure(undefined);
    if (activeSessionId) {
      void loadSessionDetail(activeSessionId);
    } else {
      setMessages([]);
      setPendingApprovals([]);
      setPendingQuestions([]);
      setContextStats(null);
      setWorkspaceFiles([]);
      setWorkspaceContext({ rulesFile: null, skills: [] });
    }
  }, [activeSessionId, loadSessionDetail]);

  const activeSession = sessions.find((s) => s.id === activeSessionId) ?? null;

  useEffect(() => {
    if (!activeSession || streaming || activeSession.status !== 'waiting_async') return;
    const timer = setInterval(() => {
      void loadSessionDetail(activeSession.id);
    }, 3500);
    return () => clearInterval(timer);
  }, [activeSession?.id, activeSession?.status, streaming, loadSessionDetail]);

  const handleNewChat = useCallback(() => {
    if (streaming) {
      showToast('当前回复正在生成中，请先停止或等待完成');
      return;
    }
    const existingEmpty = sessions.find(
      (s) => (s.messageCount ?? 0) === 0 && s.planSteps.length === 0 && s.title === '新对话',
    );
    if (existingEmpty) {
      setActiveSessionId(existingEmpty.id);
      setPage('chat');
      return;
    }
    setActiveSessionId(null);
    setMessages([]);
    setAttachments([]);
    setPendingApprovals([]);
    setContextStats(null);
    setRightOpen(false);
    setPage('chat');
  }, [streaming, sessions, setPage, setRightOpen, showToast]);

  const createNewSession = useCallback(
    async (initialTitle?: string): Promise<ChatSession> => {
      if (creatingSessionRef.current) return creatingSessionRef.current;
      const task = (async () => {
        const cleanTitle = initialTitle?.replace(/\s+/g, ' ').trim().slice(0, 32) || undefined;
        const res = await apiFetch<{ session: ChatSession }>('/api/v2/sessions', {
          method: 'POST',
          body: JSON.stringify({
            title: cleanTitle,
            permissionProfile: defaultPermission,
            providerId: selectedProviderId || undefined,
            model: selectedModel || undefined,
          }),
        });
        const created = res.session;
        if (created.permissionProfile !== defaultPermission) throw new Error('新会话权限与所选档位不一致');
        setSessions((prev) => [created, ...prev]);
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
    async (files: File[]) => {
      if (files.length === 0) return;
      setUploadingFiles(true);
      try {
        const session = activeSession ?? (await createNewSession());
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
        setAttachments((prev) => [...prev, ...uploaded]);
        showToast(`已附加 ${uploaded.length} 个文件`);
      } catch (err) {
        showToast(err instanceof Error ? err.message : String(err), true);
      } finally {
        setUploadingFiles(false);
      }
    },
    [activeSession, createNewSession, showToast],
  );

  const handleSend = useCallback(
    async (overrideText?: string, overrideSession?: ChatSession) => {
      const text = (overrideText ?? input).trim();
      const sendAttachments = overrideText ? [] : attachments;
      if ((!text && sendAttachments.length === 0) || streaming) return;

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
        const session = overrideSession ?? activeSession ?? (await createNewSession(text));
        targetSessionId = session.id;
        activeSessionIdRef.current = session.id;
        ctrl = new AbortController();
        abortRef.current = ctrl;
        const baseDispatch = createStreamDispatcher(session.id);
        const onEvent = (ev: ChatStreamEvent) => {
          receivedAnyEvent = true;
          baseDispatch(ev);
        };

        const effortToSend = turnEffort || undefined;
        setTurnEffort('');
        await streamChatTurn(
          session.id,
          {
            content: text,
            effort: effortToSend,
            attachments: sendAttachments.length > 0 ? sendAttachments : undefined,
            providerId: selectedProviderId || undefined,
            model: selectedModel || undefined,
          },
          onEvent,
          ctrl.signal,
        );
      } catch (err) {
        if (!(err instanceof Error && err.name === 'AbortError')) {
          if (!receivedAnyEvent && !overrideText) {
            setInput(prevInput);
            setAttachments(prevAttachments);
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
      setStreaming(true);
      try {
        const ctrl = new AbortController();
        abortRef.current = ctrl;
        const onEvent = createStreamDispatcher(activeSession.id);
        await streamStepRewrite(
          activeSession.id,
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
        setStreaming(false);
        setStreamingMsg(null);
        setPendingApprovals([]);
        setPendingQuestions([]);
        abortRef.current = null;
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
    async (approvalId: string, decision: 'allow' | 'allow_auto' | 'deny') => {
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

  const handleSteer = useCallback(
    async (content: string, mode: 'steer' | 'follow_up') => {
      if (!activeSessionId || !content.trim()) return;
      try {
        const res = await apiFetch<{ ok: boolean; pending: unknown[] }>(
          `/api/v2/sessions/${activeSessionId}/steer`,
          { method: 'POST', body: JSON.stringify({ content: content.trim(), mode }) },
        );
        setPendingSteerCount(res.pending?.length ?? 0);
        showToast(
          mode === 'steer'
            ? '已发送插话引导，将在下一步安全边界立即生效'
            : '已加入续跑队列，当前任务完成后自动接续执行',
        );
      } catch (err) {
        showToast(err instanceof Error ? err.message : String(err), true);
      }
    },
    [activeSessionId, showToast],
  );

  const handleFork = useCallback(
    async (messageId: string) => {
      if (!activeSessionId || streaming) return;
      try {
        const res = await apiFetch<{
          session: ChatSession;
          messageCount: number;
          restoredFromCheckpoint: boolean;
        }>(`/api/v2/sessions/${activeSessionId}/fork`, {
          method: 'POST',
          body: JSON.stringify({ messageId }),
        });
        await refreshGlobal();
        setActiveSessionId(res.session.id);
        showToast(
          `已创建独立分支会话（保留 ${res.messageCount} 条消息${
            res.restoredFromCheckpoint ? '与该步工作区快照' : ''
          }，原会话不受影响）`,
        );
      } catch (err) {
        showToast(err instanceof Error ? err.message : String(err), true);
      }
    },
    [activeSessionId, streaming, refreshGlobal, showToast],
  );

  const handleRewind = useCallback(
    async (messageId: string) => {
      if (!activeSessionId || streaming) return;
      try {
        const res = await apiFetch<{ messages: ChatMessageItem[]; restoredFiles: boolean }>(
          `/api/v2/sessions/${activeSessionId}/rewind`,
          { method: 'POST', body: JSON.stringify({ messageId }) },
        );
        setMessages(res.messages);
        void loadSessionDetail(activeSessionId);
        showToast(res.restoredFiles ? '已撤回该轮对话并还原工作区文件快照' : '已撤回该轮对话');
      } catch (err) {
        showToast(err instanceof Error ? err.message : String(err), true);
      }
    },
    [activeSessionId, streaming, loadSessionDetail, showToast],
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

  const [savingCompressAt, setSavingCompressAt] = useState(false);
  const handleCompressAt = useCallback(async (compressAt: number | null) => {
    if (!activeSessionId || savingCompressAt) return;
    setSavingCompressAt(true);
    try {
      const { session } = await apiFetch<{ session: ChatSession }>(`/api/v2/sessions/${activeSessionId}`, {
        method: 'PATCH', body: JSON.stringify({ compressAt }),
      });
      if (session.compressAt !== compressAt) throw new Error('压缩阈值未生效');
      setSessions(prev => prev.map(s => s.id === session.id ? { ...s, compressAt: session.compressAt } : s));
      if (activeSessionIdRef.current === session.id) {
        showToast(compressAt === null ? '已恢复跟随模型' : `当前会话将在 ${compressAt}% 时自动压缩`);
      }
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), true);
    } finally {
      setSavingCompressAt(false);
    }
  }, [activeSessionId, savingCompressAt, setSessions, showToast]);

  const handleCompact = useCallback(async (focus?: string) => {
    if (compacting) return;
    if (!activeSessionId || streaming) {
      showToast(streaming ? '请等待本轮结束后再压缩' : '请先打开有历史消息的会话');
      return;
    }
    setCompacting(true);
    try {
      const res = await apiFetch<{
        compacted: boolean;
        beforeTokens: number;
        afterTokens: number;
        savedTokens?: number;
        savedPercent?: number;
        method?: string;
      }>(
        `/api/v2/sessions/${activeSessionId}/compact`,
        { method: 'POST', body: JSON.stringify({ focus }) },
      );
      if (activeSessionIdRef.current !== activeSessionId) return;
      await loadSessionDetail(activeSessionId);
      if (res.compacted) {
        const savedTokens = res.savedTokens ?? Math.max(0, res.beforeTokens - res.afterTokens);
        const savedPercent =
          res.savedPercent ?? (res.beforeTokens > 0 ? Math.round((savedTokens / res.beforeTokens) * 100) : 0);
        setLastCompactSavings({
          beforeTokens: res.beforeTokens,
          afterTokens: res.afterTokens,
          savedTokens,
          savedPercent,
        });
        const label = res.method === 'model' ? '已压缩早期对话' : '已使用本地摘要';
        showToast(`${label}（${res.beforeTokens} -> ${res.afterTokens} tokens，节省 ${savedPercent}%）`);
      } else {
        showToast('暂无可压缩的早期对话，默认保留最近 4 条消息');
      }
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), true);
    } finally {
      setCompacting(false);
    }
  }, [activeSessionId, streaming, compacting, loadSessionDetail, showToast]);

  const handleChangePermission = useCallback(
    async (profile: PermissionProfile) => {
      if (!activeSession) {
        setDefaultPermission(profile);
        return;
      }
      try {
        const res = await apiFetch<{ session: ChatSession }>(`/api/v2/sessions/${activeSession.id}`, {
          method: 'PATCH',
          body: JSON.stringify({ permissionProfile: profile }),
        });
        setSessions((prev) => prev.map((s) => (s.id === res.session.id ? res.session : s)));
        if (res.session.permissionProfile !== profile) throw new Error('权限更新未生效');
        setDefaultPermission(res.session.permissionProfile);
        showToast(`已切换至${permissionLabels[res.session.permissionProfile]}`);
      } catch (err) {
        showToast(err instanceof Error ? err.message : String(err), true);
      }
    },
    [activeSession, setSessions, showToast],
  );

  const handleSummarizeNote = useCallback(async () => {
    if (!activeSessionId) return;
    try {
      await apiFetch(`/api/v2/sessions/${activeSessionId}/summarize-note`, { method: 'POST' });
      await refreshGlobal();
      showToast('已保存候选笔记，请在「记忆与知识」中核对后启用');
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), true);
    }
  }, [activeSessionId, refreshGlobal, showToast]);

  const handleSwitchNode = useCallback(
    async (targetNodeId: string) => {
      if (!activeSession || targetNodeId === activeSession.executionNodeId) return;
      try {
        const res = await apiFetch<{ session: ChatSession }>(`/api/v2/sessions/${activeSession.id}`, {
          method: 'PATCH',
          body: JSON.stringify({ executionNodeId: targetNodeId }),
        });
        setSessions((prev) => prev.map((s) => (s.id === res.session.id ? res.session : s)));
        const targetName = nodes.find((n) => n.nodeId === targetNodeId)?.name ?? targetNodeId;
        showToast(`已切换执行设备为：${targetName}`);
      } catch (err) {
        showToast(err instanceof Error ? err.message : String(err), true);
      }
    },
    [activeSession, nodes, setSessions, showToast],
  );

  const handleHandoff = useCallback(async () => {
    if (!activeSession) return;
    try {
      const pushCloud = health?.runtime.kind === 'local' && cloudLink?.state === 'connected';
      const target = nodes.find((n) => n.nodeId !== activeSession.executionNodeId) ?? nodes[0];
      const res = await apiFetch<{
        mode?: 'push_to_cloud' | 'local_clone';
        session: ChatSession;
        remoteUrl?: string;
        fileCount: number;
        importedToolCount?: number;
      }>(`/api/v2/sessions/${activeSession.id}/handoff`, {
        method: 'POST',
        body: JSON.stringify(
          pushCloud ? { mode: 'push_to_cloud' } : { mode: 'local_clone', targetNodeId: target?.nodeId },
        ),
      });
      if (res.mode === 'push_to_cloud') {
        showToast(
          `已将对话、${res.fileCount} 个工作区文件${
            res.importedToolCount ? `与 ${res.importedToolCount} 个自定义工具` : ''
          }同步到云端，打开 ${res.remoteUrl} 即可继续！`,
        );
      } else {
        await refreshGlobal();
        setActiveSessionId(res.session.id);
        showToast(`已将对话与 ${res.fileCount} 个工作区文件复制到新会话，历史检查点不随迁移复制`);
      }
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), true);
    }
  }, [activeSession, health?.runtime.kind, cloudLink?.state, nodes, refreshGlobal, showToast]);

  const handleSaveWorkspace = useCallback(
    async (dir: string) => {
      const clean = dir.trim();
      if (!activeSession || !clean) return;
      try {
        const res = await apiFetch<{ session: ChatSession }>(`/api/v2/sessions/${activeSession.id}`, {
          method: 'PATCH',
          body: JSON.stringify({ workspaceDir: clean }),
        });
        setSessions((prev) => prev.map((s) => (s.id === res.session.id ? res.session : s)));
        await loadSessionDetail(activeSession.id);
        showToast(`工作区已切换至 ${res.session.workspaceDir}`);
      } catch (err) {
        showToast(err instanceof Error ? err.message : String(err), true);
      }
    },
    [activeSession, setSessions, loadSessionDetail, showToast],
  );

  const handleSelectModel = useCallback(
    (provId: string, modelId: string) => {
      setSelectedProviderId(provId);
      setSelectedModel(modelId);
      if (activeSession) {
        void apiFetch(`/api/v2/sessions/${activeSession.id}`, {
          method: 'PATCH',
          body: JSON.stringify({ providerId: provId, model: modelId }),
        });
      }
    },
    [activeSession],
  );

  const handleDeleteSession = useCallback(
    async (id: string) => {
      try {
        if (activeSessionId === id && streaming) {
          await handleStop();
        }
        await apiFetch(`/api/v2/sessions/${id}`, { method: 'DELETE' });
        setSessions((prev) => prev.filter((s) => s.id !== id));
        if (activeSessionId === id) {
          setActiveSessionId(null);
          setMessages([]);
        }
      } catch (err) {
        showToast(err instanceof Error ? err.message : String(err), true);
      }
    },
    [activeSessionId, streaming, handleStop, setSessions, showToast],
  );

  const handleOpenBranchDrawer = useCallback(() => {
    forceOpenDrawerTab('insights');
  }, [forceOpenDrawerTab]);

  return {
    activeSession,
    activeSessionId,
    setActiveSessionId,
    messages,
    contextStats,
    pendingApprovals,
    pendingQuestions,
    effects,
    resolvingEffect,
    input,
    setInput,
    attachments,
    setAttachments,
    uploadingFiles,
    compacting,
    selectedProviderId,
    selectedModel,
    turnEffort,
    setTurnEffort,
    defaultPermission,
    streaming,
    streamingMsg,
    pendingSteerCount,
    lastRecoveryReport,
    lastCompactSavings,
    workspaceFiles,
    workspaceContext,
    sessionFailure,
    loadSessionDetail,
    createNewSession,
    handleNewChat,
    handleAddFiles,
    handleSend,
    handleRewriteStep,
    handleRollbackStep,
    resolveEffect,
    handleResolveApproval,
    handleAnswerQuestion,
    handleStop,
    handleSteer,
    handleFork,
    handleRewind,
    handleEditResend,
    handleCompact,
    handleCompressAt,
    savingCompressAt,
    handleChangePermission,
    handleSummarizeNote,
    handleSwitchNode,
    handleHandoff,
    handleSaveWorkspace,
    handleSelectModel,
    handleDeleteSession,
    handleOpenBranchDrawer,
  };
}
