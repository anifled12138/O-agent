import { useCallback, useEffect, useRef, useState, type DragEvent } from 'react';
import {
  Plus,
  MessageSquare,
  Wrench,
  BookOpen,
  Settings,
  PanelLeft,
  PanelRight,
  Trash2,
  Sun,
  Moon,
  FolderOpen,
  CloudUpload,
  Laptop,
  Cloud,
  KeyRound,
  Sparkles,
  Upload,
  LogOut,
  GitBranch,
  AlertTriangle,
  Play,
  History,
} from 'lucide-react';
import {
  apiFetch,
  buildOrderedEnabledModels,
  getAuthToken,
  setAuthToken,
  streamChatTurn,
  streamStepRewrite,
  subscribeSessionStream,
  type ChatMessageItem,
  type ChatSession,
  type ChatStreamEvent,
  type CloudLinkStatus,
  type ContextRecoveryReport,
  type ContextStats,
  type ExperienceNote,
  type HealthInfo,
  type McpServerStatusView,
  type MessageAttachment,
  type PendingApproval,
  type PendingQuestion,
  type PermissionProfile,
  type ProviderItem,
  type RuntimeNodeInfo,
  type SubstratePluginInfo,
  type ToolItem,
} from './api';
import { ChatMessageCard } from './components/ChatMessageCard';
import { ChatComposer } from './components/ChatComposer';
import { ApprovalCard } from './components/ApprovalCard';
import { AskUserCard } from './components/AskUserCard';
import { RightPanel, type RightPanelTab } from './components/RightPanel';
import { TrajectoryTimeline } from './components/TrajectoryTimeline';
import { AuthGate } from './components/AuthGate';
import { RemoteNodeSessionsSection } from './components/RemoteNodeSessionsSection';
import { ToolsPage } from './views/ToolsPage';
import { NotesPage } from './views/NotesPage';
import { SettingsPage } from './views/SettingsPage';

type PageKey = 'chat' | 'tools' | 'notes' | 'settings';

const STARTER_PROMPTS = [
  '查看当前工作区有哪些文件，帮我整理一个项目说明文档',
  '写一个统计 CSV 数据均值和异常值的工具并挂载，然后帮我测试它',
  '制定一个 4 步任务计划，在工作区里创建一个小型的 Node.js 工具脚本并跑通测试',
];

const SESSION_STATUS_BADGE: Partial<
  Record<ChatSession['status'], { label: string; className: string }>
> = {
  running: { label: '执行中', className: 'bg-indigo-500/15 text-indigo-600 dark:text-indigo-300' },
  verifying: { label: '验证中', className: 'bg-violet-500/15 text-violet-600 dark:text-violet-300' },
  waiting_approval: { label: '待审批', className: 'bg-amber-500/15 text-amber-700 dark:text-amber-300' },
  waiting_user: { label: '待回复', className: 'bg-sky-500/15 text-sky-700 dark:text-sky-300' },
  waiting_async: { label: '等待后台任务', className: 'bg-sky-500/15 text-sky-600 dark:text-sky-300 animate-pulse' },
  budget_exhausted: { label: '预算已耗尽', className: 'bg-amber-500/20 text-amber-800 dark:text-amber-200' },
  needs_reconciliation: { label: '待核实外部操作', className: 'bg-amber-500/20 text-amber-800 dark:text-amber-200' },
  interrupted: { label: '中断待恢复', className: 'bg-amber-500/20 text-amber-800 dark:text-amber-200' },
  error: { label: '异常', className: 'bg-rose-500/15 text-rose-700 dark:text-rose-300' },
};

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

type PendingEffect = { id: string; toolName: string; startedAt: string; argsDigest: string };

export default function App() {
  const [effects, setEffects] = useState<{ session: string; rows: PendingEffect[] }>();
  const [resolving, setResolving] = useState(false);
  const [dark, setDark] = useState<boolean>(() => localStorage.getItem('o_agent_theme') === 'dark');
  const [page, setPage] = useState<PageKey>('chat');
  const [sidebarOpen, setSidebarOpen] = useState<boolean>(() =>
    typeof window !== 'undefined' ? window.innerWidth >= 768 : true,
  );
  const [rightOpen, setRightOpen] = useState(false);
  const [initialLoaded, setInitialLoaded] = useState(false);

  const [health, setHealth] = useState<HealthInfo | null>(null);
  const [authLocked, setAuthLocked] = useState(false);
  const [nodes, setNodes] = useState<RuntimeNodeInfo[]>([]);
  const [cloudLink, setCloudLink] = useState<CloudLinkStatus | null>(null);
  const [providers, setProviders] = useState<ProviderItem[]>([]);
  const [modelOrder, setModelOrder] = useState<string[]>([]);
  const [sessions, setSessions] = useState<ChatSession[]>([]);
  const [activeSessionId, setActiveSessionId] = useState<string | null>(null);
  const [messages, setMessages] = useState<ChatMessageItem[]>([]);
  const [contextStats, setContextStats] = useState<ContextStats | null>(null);
  const [pendingApprovals, setPendingApprovals] = useState<PendingApproval[]>([]);
  const [pendingQuestions, setPendingQuestions] = useState<PendingQuestion[]>([]);
  const [plugins, setPlugins] = useState<SubstratePluginInfo[]>([]);
  const [mcpServers, setMcpServers] = useState<McpServerStatusView[]>([]);
  const [tools, setTools] = useState<ToolItem[]>([]);
  const [notes, setNotes] = useState<ExperienceNote[]>([]);

  const [input, setInput] = useState('');
  const [attachments, setAttachments] = useState<MessageAttachment[]>([]);
  const [uploadingFiles, setUploadingFiles] = useState(false);
  const [draggingOver, setDraggingOver] = useState(false);
  const [compacting, setCompacting] = useState(false);
  const [selectedProviderId, setSelectedProviderId] = useState<string>('');
  const [turnEffort, setTurnEffort] = useState('');
  const [selectedModel, setSelectedModel] = useState<string>('');
  const [defaultPermission, setDefaultPermission] = useState<PermissionProfile>('workspace_auto');
  const [streaming, setStreaming] = useState(false);
  const [streamingMsg, setStreamingMsg] = useState<ChatMessageItem | null>(null);
  const [pendingSteerCount, setPendingSteerCount] = useState(0);
  const [lastRecoveryReport, setLastRecoveryReport] = useState<ContextRecoveryReport | null>(null);
  const [rightPreferredTab, setRightPreferredTab] = useState<RightPanelTab | null>(null);
  const [rightFileToOpen, setRightFileToOpen] = useState<string | null>(null);
  const [timelineOpen, setTimelineOpen] = useState(false);
  const [editingWs, setEditingWs] = useState(false);
  const [wsInput, setWsInput] = useState('');
  const [toast, setToast] = useState<{ msg: string; err: boolean } | null>(null);

  const abortRef = useRef<AbortController | null>(null);
  const reconnectAbortRef = useRef<AbortController | null>(null);
  const activeSessionIdRef = useRef<string | null>(null);
  const loadSeqRef = useRef(0);
  useEffect(() => setTurnEffort(''), [activeSessionId, selectedProviderId, selectedModel]);
  const selectedModelRef = useRef<{ providerId: string; model: string }>({ providerId: '', model: '' });
  const toastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const chatScrollRef = useRef<HTMLDivElement | null>(null);
  const stickToBottomRef = useRef(true);
  const bottomRef = useRef<HTMLDivElement | null>(null);
  const creatingSessionRef = useRef<Promise<ChatSession> | null>(null);

  activeSessionIdRef.current = activeSessionId;
  selectedModelRef.current = { providerId: selectedProviderId, model: selectedModel };

  useEffect(() => {
    document.documentElement.classList.toggle('dark', dark);
    localStorage.setItem('o_agent_theme', dark ? 'dark' : 'light');
  }, [dark]);

  const showToast = useCallback((msg: string, err = false) => {
    if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
    setToast({ msg, err });
    toastTimerRef.current = setTimeout(() => {
      toastTimerRef.current = null;
      setToast(null);
    }, 3800);
  }, []);

  const refreshGlobal = useCallback(async () => {
    try {
      const h = await apiFetch<HealthInfo>('/api/v2/health');
      setHealth(h);
      if (h.authRequired && !getAuthToken()) {
        setAuthLocked(true);
        setInitialLoaded(true);
        return;
      }

      const [n, cl, p, s, pl, mcps, t, no] = await Promise.all([
        apiFetch<{ nodes: RuntimeNodeInfo[] }>('/api/v2/nodes'),
        apiFetch<{ status: CloudLinkStatus }>('/api/v2/cloud-link').catch(() => ({ status: null })),
        apiFetch<{ providers: ProviderItem[]; modelOrder?: string[] }>('/api/v2/providers'),
        apiFetch<{ sessions: ChatSession[] }>('/api/v2/sessions'),
        apiFetch<{ plugins: SubstratePluginInfo[] }>('/api/v2/plugins').catch(() => ({ plugins: [] })),
        apiFetch<{ servers: McpServerStatusView[] }>('/api/v2/mcp/servers').catch(() => ({ servers: [] })),
        apiFetch<{ tools: ToolItem[] }>('/api/v2/tools'),
        apiFetch<{ notes: ExperienceNote[] }>('/api/v2/notes'),
      ]);
      setAuthLocked(false);
      const nextOrder = p.modelOrder ?? [];
      setNodes(n.nodes);
      setCloudLink(cl.status);
      setProviders(p.providers);
      setModelOrder(nextOrder);
      setSessions(s.sessions);
      setPlugins(pl.plugins);
      setMcpServers(mcps.servers);
      setTools(t.tools);
      setNotes(no.notes);
      const ordered = buildOrderedEnabledModels(p.providers, nextOrder);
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
    } catch (err) {
      const msg = err instanceof Error ? err.message : '';
      if (msg.includes('Unauthorized') || msg.includes('401')) {
        setAuthToken('');
        setAuthLocked(true);
      }
    } finally {
      setInitialLoaded(true);
    }
  }, []);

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
          showToast(`已自动压缩早期对话上下文（${ev.beforeTokens} → ${ev.afterTokens} tokens）`);
        } else if (ev.type === 'run_status') {
          const nextStatus = mapRunStatusToSessionStatus(ev.status);
          setSessions((prev) =>
            prev.map((s) => (s.id === sessionId ? { ...s, status: nextStatus } : s)),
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
          showToast(`长输出已溢写至产物：${ev.artifact.relPath}`);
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
          if (ev.decision === 'allow_auto') {
            setSessions((prev) =>
              prev.map((s) => (s.id === sessionId ? { ...s, permissionProfile: 'workspace_auto' } : s)),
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
          setRightOpen(true);
        } else if (ev.type === 'capability_created') {
          showToast(`助手现场创建并挂载了新工具：${ev.capability.name}`);
          void refreshGlobal();
        } else if (ev.type === 'done') {
          setStreamingMsg(null);
          setPendingSteerCount(0);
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
        } else if (ev.type === 'error') {
          showToast(ev.error, true);
        }
      };
    },
    [refreshGlobal, showToast],
  );

  const loadSessionDetail = useCallback(
    async (id: string) => {
      const seq = ++loadSeqRef.current;
      try {
        const res = await apiFetch<{
          session: ChatSession;
          messages: ChatMessageItem[];
          isRunning?: boolean;
          pendingApprovals?: PendingApproval[];
          pendingEffects?: PendingEffect[];
          pendingQuestions?: PendingQuestion[];
          contextStats?: ContextStats;
        }>(`/api/v2/sessions/${id}`);
        if (seq !== loadSeqRef.current || activeSessionIdRef.current !== id) return;
        setMessages(res.messages);
        setPendingApprovals(res.pendingApprovals ?? []);
        setEffects({ session: id, rows: res.pendingEffects ?? [] });
        setPendingQuestions(res.pendingQuestions ?? []);
        setContextStats(res.contextStats ?? null);
        setSessions((prev) => prev.map((s) => (s.id === id ? res.session : s)));
        if (res.session.providerId) setSelectedProviderId(res.session.providerId);
        if (res.session.model) setSelectedModel(res.session.model);

        // Auto-reconnect to an in-flight detached background run!
        if (res.isRunning && !abortRef.current && !reconnectAbortRef.current) {
          const ctrl = new AbortController();
          reconnectAbortRef.current = ctrl;
          setStreaming(true);
          const onEvent = createStreamDispatcher(id, { isReconnect: true });
          void subscribeSessionStream(id, onEvent, ctrl.signal, 0)
            .catch(() => {})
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
      } catch {
        // ignore
      }
    },
    [createStreamDispatcher],
  );
  loadSessionDetailRef.current = loadSessionDetail;

  useEffect(() => {
    void refreshGlobal();
  }, [refreshGlobal]);

  useEffect(() => {
    // Detach any prior session's client SSE reader (server-side runs stay alive & auto-reconnect when switching back!)
    abortRef.current?.abort();
    abortRef.current = null;
    reconnectAbortRef.current?.abort();
    reconnectAbortRef.current = null;
    setStreaming(false);
    setStreamingMsg(null);
    setPendingSteerCount(0);
    setLastRecoveryReport(null);
    setAttachments([]);
    stickToBottomRef.current = true;
    if (activeSessionId) {
      void loadSessionDetail(activeSessionId);
    } else {
      setMessages([]);
      setPendingApprovals([]);
      setPendingQuestions([]);
      setContextStats(null);
    }
  }, [activeSessionId, loadSessionDetail]);

  useEffect(() => {
    if (!stickToBottomRef.current) return;
    bottomRef.current?.scrollIntoView({ behavior: streaming ? 'auto' : 'smooth' });
  }, [
    messages.length,
    streamingMsg?.content,
    streamingMsg?.reasoning,
    streamingMsg?.toolCalls.length,
    pendingApprovals.length,
    pendingQuestions.length,
    streaming,
  ]);

  const activeSession = sessions.find((s) => s.id === activeSessionId) ?? null;

  // Auto-attach when an idle/waiting_async session is reactively woken up by a background task
  useEffect(() => {
    if (!activeSession || streaming || activeSession.status !== 'waiting_async') return;
    const timer = setInterval(() => {
      void loadSessionDetail(activeSession.id);
    }, 3500);
    return () => clearInterval(timer);
  }, [activeSession?.id, activeSession?.status, streaming, loadSessionDetail]);

  /**
   * Enter the single clean "New Chat" view without creating empty duplicate sessions.
   * Reuses an existing 0-message empty draft if present; otherwise shows the blank welcome view
   * and lazily creates the DB session only when the user sends a message or attaches a file.
   */
  function handleNewChat() {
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
  }

  async function createNewSession(initialTitle?: string): Promise<ChatSession> {
    if (creatingSessionRef.current) {
      return creatingSessionRef.current;
    }
    const task = (async () => {
      const cleanTitle = initialTitle?.replace(/\s+/g, ' ').trim().slice(0, 32) || undefined;
      const res = await apiFetch<{ session: ChatSession }>('/api/v2/sessions', {
        method: 'POST',
        body: JSON.stringify({
          title: cleanTitle,
          providerId: selectedProviderId || undefined,
          model: selectedModel || undefined,
        }),
      });
      let created = res.session;
      if (defaultPermission !== 'workspace_auto') {
        const patched = await apiFetch<{ session: ChatSession }>(`/api/v2/sessions/${created.id}`, {
          method: 'PATCH',
          body: JSON.stringify({ permissionProfile: defaultPermission }),
        });
        created = patched.session;
      }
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
  }

  async function handleAddFiles(files: File[]) {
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
  }

  async function handleSend(overrideText?: string, overrideSession?: ChatSession) {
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
    stickToBottomRef.current = true;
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

      setTurnEffort('');
      await streamChatTurn(
        session.id,
        {
          content: text,
          effort: turnEffort || undefined,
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
  }

  async function handleRewriteStep(stepId: string, instruction: string, restoreCheckpoint: boolean) {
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
  }

  async function handleRollbackStep(stepId: string) {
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
  }

  async function resolveEffect(id: string, invocation: string, outcome: string, note: string) {
    if (!note.trim() || !outcome) return;
    setResolving(true);
    try {
      await apiFetch(`/api/v2/sessions/${id}/effects/${invocation}/resolve`, {
        method: 'POST', body: JSON.stringify({ outcome, note }),
      });
      if (activeSessionIdRef.current === id) await loadSessionDetail(id);
      showToast('已记录核实结果，未自动重试');
    } catch (error) {
      showToast(String(error), true);
    } finally {
      setResolving(false);
    }
  }

  async function handleResolveApproval(approvalId: string, decision: 'allow' | 'allow_auto' | 'deny') {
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
  }

  async function handleAnswerQuestion(questionId: string, answer: string) {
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
  }

  async function handleStop() {
    const id = activeSessionId;
    if (!id) return;
    // Stay subscribed until the server publishes the actual terminal state.
    try {
      const result = await apiFetch<{status:'idle'|'stop_requested'}>('/api/v2/sessions/'+id+'/stop', { method:'POST' });
      if (activeSessionIdRef.current !== id) return;
      if (result.status === 'idle') await loadSessionDetail(id);
      else showToast('已请求停止，正在等待任务退出');
    } catch (error) {
      showToast('停止请求未确认：'+String(error), true);
      if (activeSessionIdRef.current === id) await loadSessionDetail(id);
    }
  }

  async function handleSteer(content: string, mode: 'steer' | 'follow_up') {
    if (!activeSessionId || !content.trim()) return;
    try {
      const res = await apiFetch<{ ok: boolean; pending: unknown[] }>(
        `/api/v2/sessions/${activeSessionId}/steer`,
        {
          method: 'POST',
          body: JSON.stringify({ content: content.trim(), mode }),
        },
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
  }

  async function handleFork(messageId: string) {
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
  }

  async function handleRewind(messageId: string) {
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
  }

  async function handleEditResend(messageId: string, newContent: string) {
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
  }

  async function handleCompact() {
    if (!activeSessionId || compacting) return;
    setCompacting(true);
    try {
      const res = await apiFetch<{ compacted: boolean; beforeTokens: number; afterTokens: number }>(
        `/api/v2/sessions/${activeSessionId}/compact`,
        { method: 'POST' },
      );
      await loadSessionDetail(activeSessionId);
      if (res.compacted) {
        showToast(`已压缩早期对话（${res.beforeTokens} → ${res.afterTokens} tokens）`);
      } else {
        showToast('当前对话较短，暂无需压缩');
      }
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), true);
    } finally {
      setCompacting(false);
    }
  }

  async function handleChangePermission(profile: PermissionProfile) {
    setDefaultPermission(profile);
    if (!activeSession) return;
    try {
      const res = await apiFetch<{ session: ChatSession }>(`/api/v2/sessions/${activeSession.id}`, {
        method: 'PATCH',
        body: JSON.stringify({ permissionProfile: profile }),
      });
      setSessions((prev) => prev.map((s) => (s.id === res.session.id ? res.session : s)));
      const labels: Record<PermissionProfile, string> = {
        workspace_auto: '工作区自动（高危命令弹窗确认）',
        readonly: '只读安全（写文件与命令均需确认）',
        ask_every_time: '每次确认',
      };
      showToast(`已切换权限策略：${labels[profile]}`);
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), true);
    }
  }

  async function handleSummarizeNote() {
    if (!activeSessionId) return;
    try {
      await apiFetch(`/api/v2/sessions/${activeSessionId}/summarize-note`, { method: 'POST' });
      await refreshGlobal();
      showToast('已保存候选笔记，请在「领域知识」中核对后启用');
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), true);
    }
  }

  async function handleSwitchNode(targetNodeId: string) {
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
  }

  async function handleHandoff() {
    if (!activeSession) return;
    try {
      const pushCloud =
        health?.runtime.kind === 'local' && cloudLink?.state === 'connected';
      const target = nodes.find((n) => n.nodeId !== activeSession.executionNodeId) ?? nodes[0];
      const res = await apiFetch<{
        mode?: 'push_to_cloud' | 'local_clone';
        session: ChatSession;
        remoteUrl?: string;
        fileCount: number;
        messageCount?: number;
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
  }

  async function handleSaveWorkspace(overrideDir?: string) {
    const dir = (overrideDir ?? wsInput).trim();
    if (!activeSession || !dir) return;
    try {
      const res = await apiFetch<{ session: ChatSession }>(`/api/v2/sessions/${activeSession.id}`, {
        method: 'PATCH',
        body: JSON.stringify({ workspaceDir: dir }),
      });
      setSessions((prev) => prev.map((s) => (s.id === res.session.id ? res.session : s)));
      setEditingWs(false);
      showToast(`工作区已切换至 ${res.session.workspaceDir}`);
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), true);
    }
  }

  async function handlePickWorkspace() {
    if (!activeSession) return;
    if (window.oDesktop?.isDesktop) {
      const picked = await window.oDesktop.pickDirectory();
      if (picked) await handleSaveWorkspace(picked);
      return;
    }
    setWsInput(activeSession.workspaceDir);
    setEditingWs(true);
  }

  async function handleDeleteSession(id: string) {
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
  }

  function handleDragOver(e: DragEvent<HTMLDivElement>) {
    if (page !== 'chat') return;
    e.preventDefault();
    if (!draggingOver) setDraggingOver(true);
  }

  function handleDrop(e: DragEvent<HTMLDivElement>) {
    if (page !== 'chat') return;
    e.preventDefault();
    setDraggingOver(false);
    const dropped = Array.from(e.dataTransfer?.files ?? []);
    if (dropped.length > 0) void handleAddFiles(dropped);
  }

  const activeNode = nodes.find((n) => n.nodeId === (activeSession?.executionNodeId ?? health?.runtime.nodeId));
  const currentPermission: PermissionProfile = activeSession?.permissionProfile ?? defaultPermission;

  if (authLocked) {
    return (
      <AuthGate
        runtimeName={health?.runtime.name}
        onUnlocked={async () => {
          setAuthLocked(false);
          await refreshGlobal();
        }}
      />
    );
  }

  return (
    <div className="h-screen w-screen overflow-hidden flex bg-white dark:bg-[#141417] text-zinc-900 dark:text-zinc-100">
      {/* Left Minimal Sidebar (overlay drawer on narrow mobile screens, fixed rail on desktop) */}
      {sidebarOpen && (
        <>
          <div
            onClick={() => setSidebarOpen(false)}
            className="fixed inset-0 z-30 bg-black/30 md:hidden"
          />
          <aside className="fixed md:static inset-y-0 left-0 z-40 w-64 shrink-0 border-r border-zinc-200 dark:border-zinc-800 bg-[#f7f7f8] dark:bg-[#0e0e11] flex flex-col">
          <div className="h-13 px-3 flex items-center justify-between">
            <button
              type="button"
              onClick={() => setPage('chat')}
              className="flex items-center gap-2 px-1.5 py-1 rounded-lg font-semibold text-sm tracking-tight"
            >
              <span className="w-6 h-6 rounded-lg bg-zinc-900 dark:bg-zinc-100 text-white dark:text-zinc-900 flex items-center justify-center text-xs font-bold">
                O
              </span>
              O-Agent
            </button>
            <button
              type="button"
              onClick={handleNewChat}
              className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 text-xs font-medium hover:bg-zinc-100 dark:hover:bg-zinc-800 transition shadow-2xs"
            >
              <Plus className="w-3.5 h-3.5" />
              新对话
            </button>
          </div>

          <div className="flex-1 overflow-y-auto px-2 py-2 space-y-0.5">
            {sessions.length === 0 ? (
              <div className="px-3 py-6 text-xs text-zinc-400">暂无历史对话</div>
            ) : (
              sessions.map((s) => {
                const isSelected = page === 'chat' && activeSessionId === s.id;
                return (
                  <div
                    key={s.id}
                    onClick={() => {
                      setActiveSessionId(s.id);
                      setPage('chat');
                    }}
                    className={`group flex items-center justify-between gap-2 px-3 py-2 rounded-xl text-xs cursor-pointer transition ${
                      isSelected
                        ? 'bg-zinc-200/80 dark:bg-zinc-800/90 text-zinc-950 dark:text-white font-medium'
                        : 'text-zinc-600 dark:text-zinc-400 hover:bg-zinc-200/40 dark:hover:bg-zinc-800/40'
                    }`}
                  >
                    <span className="inline-flex items-center gap-2 min-w-0 truncate">
                      <MessageSquare className="w-3.5 h-3.5 shrink-0 opacity-60" />
                      <span className="truncate">{s.title}</span>
                    </span>
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        void handleDeleteSession(s.id);
                      }}
                      className="sm:opacity-0 sm:group-hover:opacity-100 p-1 rounded hover:text-rose-500 transition"
                    >
                      <Trash2 className="w-3 h-3" />
                    </button>
                  </div>
                );
              })
            )}

            {/* Online Remote Local Desktop Nodes: inspect & pull existing PC sessions directly from Cloud */}
            {nodes
              .filter((n) => n.sessionTransfer && n.nodeId !== health?.runtime.nodeId && n.status !== 'offline')
              .map((rn) => (
                <RemoteNodeSessionsSection
                  key={rn.nodeId}
                  remoteNode={rn}
                  onImported={(sid) => {
                    void refreshGlobal();
                    setActiveSessionId(sid);
                    setPage('chat');
                  }}
                  onToast={showToast}
                />
              ))}
          </div>

          <div className="p-2 border-t border-zinc-200 dark:border-zinc-800 space-y-0.5 text-xs">
            <button
              type="button"
              onClick={() => setPage('tools')}
              className={`w-full flex items-center justify-between px-3 py-2 rounded-xl transition ${
                page === 'tools'
                  ? 'bg-zinc-200/80 dark:bg-zinc-800 font-medium text-zinc-950 dark:text-white'
                  : 'text-zinc-600 dark:text-zinc-400 hover:bg-zinc-200/40 dark:hover:bg-zinc-800/40'
              }`}
            >
              <span className="inline-flex items-center gap-2.5">
                <Wrench className="w-4 h-4" />
                工具与扩展
              </span>
              <span className="text-[11px] text-zinc-400">{tools.length}</span>
            </button>
            <button
              type="button"
              onClick={() => setPage('notes')}
              className={`w-full flex items-center justify-between px-3 py-2 rounded-xl transition ${
                page === 'notes'
                  ? 'bg-zinc-200/80 dark:bg-zinc-800 font-medium text-zinc-950 dark:text-white'
                  : 'text-zinc-600 dark:text-zinc-400 hover:bg-zinc-200/40 dark:hover:bg-zinc-800/40'
              }`}
            >
              <span className="inline-flex items-center gap-2.5">
                <BookOpen className="w-4 h-4" />
                领域知识
              </span>
              <span className="text-[11px] text-zinc-400">{notes.length}</span>
            </button>
            <div className="flex items-center gap-1 pt-0.5">
              <button
                type="button"
                onClick={() => setPage('settings')}
                className={`flex-1 flex items-center gap-2.5 px-3 py-2 rounded-xl transition ${
                  page === 'settings'
                    ? 'bg-zinc-200/80 dark:bg-zinc-800 font-medium text-zinc-950 dark:text-white'
                    : 'text-zinc-600 dark:text-zinc-400 hover:bg-zinc-200/40 dark:hover:bg-zinc-800/40'
                }`}
              >
                <Settings className="w-4 h-4" />
                设置与设备
              </button>
              <button
                type="button"
                onClick={() => setDark((d) => !d)}
                className="p-2 rounded-xl text-zinc-500 hover:bg-zinc-200/50 dark:hover:bg-zinc-800 transition"
                title="切换浅色/深色主题"
              >
                {dark ? <Sun className="w-4 h-4" /> : <Moon className="w-4 h-4" />}
              </button>
              {Boolean(getAuthToken()) && (
                <button
                  type="button"
                  onClick={() => {
                    setAuthToken('');
                    setAuthLocked(true);
                  }}
                  className="p-2 rounded-xl text-zinc-500 hover:text-rose-500 hover:bg-zinc-200/50 dark:hover:bg-zinc-800 transition"
                  title="锁定并退出访问口令"
                >
                  <LogOut className="w-4 h-4" />
                </button>
              )}
            </div>
          </div>
        </aside>
        </>
      )}

      {/* Main Content */}
      <div className="flex-1 flex flex-col min-w-0">
        <header className="h-13 px-4 border-b border-zinc-200 dark:border-zinc-800 flex items-center justify-between gap-3 shrink-0">
          <div className="flex items-center gap-2 min-w-0">
            <button
              type="button"
              onClick={() => setSidebarOpen((v) => !v)}
              className="p-1.5 rounded-lg text-zinc-500 hover:bg-zinc-100 dark:hover:bg-zinc-800 transition"
            >
              <PanelLeft className="w-4 h-4" />
            </button>
            {page === 'chat' && (
              <>
                <span className="text-sm font-medium truncate">
                  {activeSession?.title ?? '新对话'}
                </span>
                {activeSession && SESSION_STATUS_BADGE[activeSession.status] && (
                  <span
                    className={`shrink-0 text-[10px] px-2 py-0.5 rounded-full font-medium ${
                      SESSION_STATUS_BADGE[activeSession.status]!.className
                    }`}
                  >
                    {SESSION_STATUS_BADGE[activeSession.status]!.label}
                  </span>
                )}
                {activeSession?.activeBranchId && (
                  <button
                    type="button"
                    onClick={() => {
                      setRightPreferredTab('runtime');
                      setRightOpen(true);
                    }}
                    className="shrink-0 inline-flex items-center gap-1 text-[10px] px-2 py-0.5 rounded-full font-medium bg-indigo-500/15 text-indigo-600 dark:text-indigo-300 hover:bg-indigo-500/25 transition"
                    title="当前处于 MVCC 探索分支隔离状态，点击管理合并或回滚"
                  >
                    <GitBranch className="w-3 h-3" />
                    分支隔离中
                  </button>
                )}
                {activeSession && (
                  editingWs ? (
                    <div className="flex items-center gap-1">
                      <input
                        value={wsInput}
                        onChange={(e) => setWsInput(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                          if (e.key === 'Enter') void handleSaveWorkspace();
                        }}
                        className="text-xs font-mono px-2 py-1 rounded-lg border border-zinc-300 dark:border-zinc-700 bg-zinc-50 dark:bg-zinc-900 w-60"
                        autoFocus
                      />
                      <button type="button" onClick={() => void handleSaveWorkspace()} className="text-xs text-indigo-600 px-1.5">保存</button>
                      <button type="button" onClick={() => setEditingWs(false)} className="text-xs text-zinc-400">取消</button>
                    </div>
                  ) : (
                    <button
                      type="button"
                      onClick={() => void handlePickWorkspace()}
                      className="hidden sm:inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-zinc-100 dark:bg-zinc-900 text-[11px] font-mono text-zinc-500 hover:text-zinc-900 dark:hover:text-zinc-200 max-w-xs truncate transition"
                      title={window.oDesktop?.isDesktop ? '点击弹出系统文件夹选择框切换工作区' : '点击修改当前会话的工作区文件夹路径'}
                    >
                      <FolderOpen className="w-3 h-3 shrink-0" />
                      <span className="truncate">{activeSession.workspaceDir}</span>
                    </button>
                  )
                )}
              </>
            )}
          </div>

          <div className="flex items-center gap-2 shrink-0">
            {activeSession && nodes.length > 1 ? (
              <div className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-zinc-100 dark:bg-zinc-900 text-xs text-zinc-700 dark:text-zinc-200 border border-zinc-200/80 dark:border-zinc-800">
                {activeNode?.kind === 'cloud' ? (
                  <Cloud className="w-3.5 h-3.5 text-sky-500 shrink-0" />
                ) : (
                  <Laptop className="w-3.5 h-3.5 text-emerald-500 shrink-0" />
                )}
                <select
                  value={activeSession.executionNodeId}
                  onChange={(e) => void handleSwitchNode(e.target.value)}
                  className="bg-transparent text-xs focus:outline-none cursor-pointer pr-1"
                  title="切换当前会话的工具执行设备（云端或已连接的远程本地电脑）"
                >
                  {nodes.map((n) => (
                    <option key={n.nodeId} value={n.nodeId} disabled={n.status === 'offline'}>
                      {n.name}
                      {n.status === 'offline' ? ' (离线)' : ''}
                    </option>
                  ))}
                </select>
              </div>
            ) : (
              <div className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-zinc-100 dark:bg-zinc-900 text-xs text-zinc-600 dark:text-zinc-300">
                {activeNode?.kind === 'cloud' ? (
                  <Cloud className="w-3.5 h-3.5 text-sky-500" />
                ) : (
                  <Laptop className="w-3.5 h-3.5 text-emerald-500" />
                )}
                <span>{activeNode?.name ?? '本地运行'}</span>
                {health?.runtime.kind === 'local' && cloudLink?.state === 'connected' && (
                  <span className="w-1.5 h-1.5 rounded-full bg-sky-500" title="已连接云端服务器" />
                )}
              </div>
            )}

            {page === 'chat' && activeSession && (
              <>
                <button
                  type="button"
                  onClick={handleHandoff}
                  className="hidden sm:inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg border border-zinc-200 dark:border-zinc-800 text-xs text-zinc-600 dark:text-zinc-300 hover:bg-zinc-100 dark:hover:bg-zinc-800 transition"
                  title={
                    health?.runtime.kind === 'local' && cloudLink?.state === 'connected'
                      ? '复制对话和工作区到云端，不含历史检查点与执行记录'
                      : '复制对话和工作区，不含历史检查点与执行记录'
                  }
                >
                  <CloudUpload className="w-3.5 h-3.5" />
                  {health?.runtime.kind === 'local' && cloudLink?.state === 'connected'
                    ? '推送到云端'
                    : '复制会话'}
                </button>
                <button
                  type="button"
                  onClick={() => setTimelineOpen(true)}
                  className={`inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-xs transition ${
                    timelineOpen
                      ? 'bg-zinc-900 text-white dark:bg-zinc-100 dark:text-zinc-900'
                      : 'border border-zinc-200 dark:border-zinc-800 text-zinc-600 dark:text-zinc-300 hover:bg-zinc-100 dark:hover:bg-zinc-800'
                  }`}
                  title="打开可视化执行轨迹时间轴（支持搜索、筛选、证据下钻与任意节点 Fork）"
                >
                  <History className="w-3.5 h-3.5" />
                  <span className="hidden sm:inline">轨迹</span>
                </button>
                <button
                  type="button"
                  onClick={() => setRightOpen((v) => !v)}
                  className={`inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-xs transition ${
                    rightOpen
                      ? 'bg-zinc-900 text-white dark:bg-zinc-100 dark:text-zinc-900'
                      : 'border border-zinc-200 dark:border-zinc-800 text-zinc-600 dark:text-zinc-300 hover:bg-zinc-100 dark:hover:bg-zinc-800'
                  }`}
                >
                  <PanelRight className="w-3.5 h-3.5" />
                  <span className="hidden sm:inline">工作台</span>
                </button>
              </>
            )}
          </div>
        </header>

        <div className="flex-1 flex min-h-0">
          <div
            className="relative flex-1 overflow-y-auto flex flex-col min-w-0"
            onDragOver={handleDragOver}
            onDragLeave={(e) => {
              if (e.currentTarget === e.target) setDraggingOver(false);
            }}
            onDrop={handleDrop}
          >
            {draggingOver && page === 'chat' && (
              <div className="absolute inset-3 z-40 rounded-2xl border-2 border-dashed border-indigo-500 bg-indigo-50/90 dark:bg-indigo-950/85 backdrop-blur-xs flex flex-col items-center justify-center gap-2 pointer-events-none">
                <Upload className="w-8 h-8 text-indigo-500" />
                <div className="text-sm font-medium text-indigo-700 dark:text-indigo-200">
                  释放文件或图片以添加到本次对话
                </div>
              </div>
            )}

            {page === 'tools' && (
              <ToolsPage
                tools={tools}
                plugins={plugins}
                mcpServers={mcpServers}
                onRefresh={refreshGlobal}
                onToast={showToast}
              />
            )}
            {page === 'notes' && <NotesPage notes={notes} onRefresh={refreshGlobal} onToast={showToast} />}
            {page === 'settings' && (
              <SettingsPage
                providers={providers}
                modelOrder={modelOrder}
                nodes={nodes}
                runtimeKind={health?.runtime.kind ?? 'local'}
                cloudLink={cloudLink}
                onOrderChanged={setModelOrder}
                onPulledSession={(sid) => {
                  setActiveSessionId(sid);
                  setPage('chat');
                }}
                onRefresh={refreshGlobal}
                onToast={showToast}
              />
            )}

            {page === 'chat' && (
              <div className="flex-1 flex flex-col min-h-0">
                <div
                  ref={chatScrollRef}
                  onScroll={(e) => {
                    const el = e.currentTarget;
                    const distFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
                    stickToBottomRef.current = distFromBottom < 80;
                  }}
                  className="flex-1 overflow-y-auto px-4 py-6"
                >
                  <div className="max-w-3xl mx-auto space-y-6">
                    {activeSession?.compactedSummary && (
                      <div className="rounded-xl border border-zinc-200 dark:border-zinc-800 bg-zinc-50 dark:bg-zinc-900/60 px-3.5 py-2.5 text-xs text-zinc-500 dark:text-zinc-400">
                        <span className="font-medium text-zinc-700 dark:text-zinc-300">早期对话已自动摘要压缩：</span>
                        <span className="ml-1">{activeSession.compactedSummary.slice(0, 140)}…</span>
                      </div>
                    )}

                    {messages.length === 0 && !streamingMsg ? (
                      <div className="pt-12 pb-6 space-y-8 text-center">
                        <div className="space-y-2">
                          <div className="w-11 h-11 rounded-2xl bg-zinc-900 dark:bg-zinc-100 text-white dark:text-zinc-900 flex items-center justify-center mx-auto shadow-sm">
                            <Sparkles className="w-5 h-5" />
                          </div>
                          <h1 className="text-2xl font-semibold tracking-tight text-zinc-900 dark:text-zinc-100">
                            你好，今天想一起完成什么？
                          </h1>
                          <p className="text-sm text-zinc-500 dark:text-zinc-400">
                            支持读写工作区文件、受控终端审批、截图粘贴识别、现场编写工具与随时撤回文件。
                          </p>
                        </div>

                        {initialLoaded && providers.length === 0 ? (
                          <div className="max-w-md mx-auto rounded-2xl border border-amber-200 dark:border-amber-500/30 bg-amber-50/70 dark:bg-amber-950/20 p-5 text-left space-y-3">
                            <div className="flex items-center gap-2 text-sm font-medium text-amber-900 dark:text-amber-200">
                              <KeyRound className="w-4 h-4" />
                              先连接一个大模型即可开始使用
                            </div>
                            <p className="text-xs text-amber-800/80 dark:text-amber-300/80 leading-relaxed">
                              目前尚未配置 DeepSeek / OpenAI / Claude API Key。点击下方按钮填入密钥即可开启真实对话。
                            </p>
                            <button
                              type="button"
                              onClick={() => setPage('settings')}
                              className="px-3.5 py-1.5 rounded-xl bg-zinc-900 dark:bg-zinc-100 text-white dark:text-zinc-900 text-xs font-medium"
                            >
                              前往配置模型 API
                            </button>
                          </div>
                        ) : (
                          <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5 text-left">
                            {STARTER_PROMPTS.map((prompt) => (
                              <button
                                key={prompt}
                                type="button"
                                onClick={() => void handleSend(prompt)}
                                className="rounded-2xl border border-zinc-200 dark:border-zinc-800 bg-zinc-50/60 dark:bg-zinc-900/50 hover:bg-zinc-100 dark:hover:bg-zinc-900 p-3.5 text-xs text-zinc-600 dark:text-zinc-300 leading-relaxed transition"
                              >
                                {prompt}
                              </button>
                            ))}
                          </div>
                        )}
                      </div>
                    ) : (
                      <>
                        {messages.map((m) => (
                          <ChatMessageCard
                            key={m.id}
                            message={m}
                            onEditResend={handleEditResend}
                            onRewind={handleRewind}
                            onFork={handleFork}
                            onSaveNote={handleSummarizeNote}
                          />
                        ))}
                        {streamingMsg && <ChatMessageCard message={streamingMsg} isStreaming />}
                        {pendingApprovals.map((appr) => (
                          <ApprovalCard
                            key={appr.id}
                            approval={appr}
                            onResolve={handleResolveApproval}
                          />
                        ))}
                        {pendingQuestions.map((q) => (
                          <AskUserCard key={q.id} question={q} onAnswer={handleAnswerQuestion} />
                        ))}
                      </>
                    )}
                    <div ref={bottomRef} />
                  </div>
                </div>

                {activeSession &&
                  !streaming &&
                  (activeSession.status === 'budget_exhausted' || activeSession.status === 'interrupted') && (
                    <div className="px-4 pt-2 shrink-0">
                      <div className="max-w-3xl mx-auto rounded-xl border border-amber-200 dark:border-amber-800/70 bg-amber-50/80 dark:bg-amber-950/30 px-3.5 py-2.5 flex items-center justify-between gap-3 text-xs">
                        <div className="flex items-center gap-2 text-amber-900 dark:text-amber-200 min-w-0">
                          <AlertTriangle className="w-4 h-4 text-amber-600 dark:text-amber-400 shrink-0" />
                          <span className="truncate">
                            {activeSession.status === 'budget_exhausted'
                              ? '本轮执行已触达步数或预算上限并安全挂起（未标记完成），进度与检查点均已持久保存。'
                              : '检测到上次执行在进程退出时中断，已自动识别未完成状态并保留工作区检查点。'}
                          </span>
                        </div>
                        <button
                          type="button"
                          onClick={() =>
                            void handleSend('请基于已有执行轨迹、工作区现状和检查点，从中断处继续完成剩余任务。')
                          }
                          className="shrink-0 inline-flex items-center gap-1 px-3 py-1.5 rounded-lg bg-amber-600 hover:bg-amber-500 text-white font-medium transition"
                        >
                          <Play className="w-3 h-3 fill-current" />
                          继续恢复
                        </button>
                      </div>
                    </div>
                  )}

                {activeSession?.status === 'needs_reconciliation' && effects?.session === activeSession.id &&
                  effects.rows.slice(0, 1).map(item => (
                    <form key={item.id} className="mx-auto w-full max-w-3xl p-4 text-sm space-y-2" onSubmit={e => {
                      e.preventDefault();
                      const data = new FormData(e.currentTarget);
                      void resolveEffect(activeSession.id, item.id, String(data.get('outcome')), String(data.get('note')));
                    }}>
                      <strong>请先核实外部操作 · {item.toolName}</strong>
                      <p>请在目标系统查询执行结果。未核实前请勿重试。确认已生效后，本会话将阻止相同参数的重复调用。</p>
                      <p className="text-xs break-all">{new Date(item.startedAt).toLocaleString()} · {item.id} · {item.argsDigest}</p>
                      <input name="note" aria-label="核实依据" className="w-full rounded border p-2 bg-transparent" required maxLength={1000} pattern=".*\S.*" placeholder="填写核实依据，例如外部系统记录编号" />
                      <div className="flex gap-3">
                        <select required name="outcome" aria-label="操作结果" defaultValue="" className="rounded border bg-transparent p-2">
                          <option value="" disabled>选择核实结果</option>
                          <option value="confirmed_success">已生效，禁止重复</option>
                          <option value="confirmed_failure">未生效，允许重试</option>
                        </select>
                        <button type="submit" disabled={resolving} className="rounded bg-amber-700 text-white px-3">保存核实结果</button>
                      </div>
                    </form>
                  ))}
                {activeSession?.status !== 'needs_reconciliation' && <ChatComposer
                  input={input}
                  onInputChange={setInput}
                  attachments={attachments}
                  uploading={uploadingFiles}
                  onAddFiles={(fs) => void handleAddFiles(fs)}
                  onRemoveAttachment={(id) => setAttachments((prev) => prev.filter((a) => a.id !== id))}
                  providers={providers}
                  modelOrder={modelOrder}
                  selectedProviderId={selectedProviderId}
                  selectedModel={selectedModel}
                  effort={turnEffort}
                  onEffort={setTurnEffort}
                  onSelectModel={(provId, modelId) => {
                    setSelectedProviderId(provId);
                    setSelectedModel(modelId);
                    if (activeSession) {
                      void apiFetch(`/api/v2/sessions/${activeSession.id}`, {
                        method: 'PATCH',
                        body: JSON.stringify({ providerId: provId, model: modelId }),
                      });
                    }
                  }}
                  permissionProfile={currentPermission}
                  onChangePermission={(prof) => void handleChangePermission(prof)}
                  contextStats={contextStats}
                  canCompact={messages.length >= 6}
                  compacting={compacting}
                  onCompact={() => void handleCompact()}
                  streaming={streaming}
                  onSend={() => void handleSend()}
                  onStop={() => void handleStop()}
                  onSteer={handleSteer}
                  pendingSteerCount={pendingSteerCount}
                />}
              </div>
            )}
          </div>

          {page === 'chat' && rightOpen && activeSession && (
            <RightPanel
              session={activeSession}
              streaming={streaming}
              preferredTab={rightPreferredTab}
              fileToOpen={rightFileToOpen}
              lastRecoveryReport={lastRecoveryReport}
              onRewriteStep={handleRewriteStep}
              onRollbackStep={handleRollbackStep}
              onSessionMutated={async () => {
                await refreshGlobal();
                await loadSessionDetail(activeSession.id);
              }}
              onToast={showToast}
              onClose={() => {
                setRightOpen(false);
                setRightPreferredTab(null);
                setRightFileToOpen(null);
              }}
            />
          )}
        </div>
      </div>

      {page === 'chat' && timelineOpen && activeSession && (
        <TrajectoryTimeline
          session={activeSession}
          messages={messages}
          onForkMessage={handleFork}
          onOpenArtifactFile={(relPath) => {
            setRightPreferredTab('files');
            setRightFileToOpen(relPath);
            setRightOpen(true);
          }}
          onClose={() => setTimelineOpen(false)}
        />
      )}

      {toast && (
        <div
          className={`fixed bottom-5 right-5 z-50 rounded-xl px-4 py-2.5 text-xs font-medium shadow-lg border ${
            toast.err
              ? 'bg-rose-50 dark:bg-rose-950 border-rose-200 dark:border-rose-800 text-rose-700 dark:text-rose-200'
              : 'bg-zinc-900 dark:bg-zinc-100 border-zinc-800 dark:border-zinc-200 text-white dark:text-zinc-900'
          }`}
        >
          {toast.msg}
        </div>
      )}
    </div>
  );
}
