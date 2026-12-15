'use client';

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { CSSProperties, KeyboardEvent as ReactKeyboardEvent, PointerEvent, RefObject, ReactNode } from 'react';
import { Plus, Layers, Settings as SettingsIcon, Activity, ArrowUp, Square, Pause, Sparkles, KeyRound, AlertCircle, Info, ChevronDown, Check, X, Pencil, Folder, FolderPlus, MoreHorizontal, LogOut, ChevronRight, GitFork, Shield, Copy, PanelLeftClose, PanelLeftOpen, Trash2, Paperclip, SlidersHorizontal } from 'lucide-react';
import UnifiedPluginCenter from './UnifiedPluginCenter';
import ObservabilityModal from './ObservabilityModal';
import { Settings } from './SettingsModal';
import ProjectModal from './ProjectModal';
import { copyToClipboard, MarkdownView } from './MarkdownView';
import WebAppControls from './WebAppControls';
import AuthenticationGate from './AuthenticationGate';
import DeviceAccount,{DeviceApproval} from './DeviceAccount';
import CloudTaskCenter from './CloudTaskCenter';
import ExecutionNodesModal from './ExecutionNodesModal';
import ExecutionLocation from './ExecutionLocation';
import ShareConversationDialog from './ShareConversationDialog';
import { useSharedConversations, sharedStateLabel, sharedStateShortLabel } from './sharedConversations';
import { archiveFolder } from './folderArchive';
import { conversationTaskBarrier, requireExecutionNode, readExecutionTasks, type ExecutionTarget, type RoutedExecutionTask } from './executionRouting';
import { API, API_V2, request, UnifiedPlugin, getUnifiedPlugins, updateConversationTitle, generateConversationTitle, deleteConversation as deleteConversationRequest, getDeletedConversations, restoreConversation as restoreConversationRequest, DeletedConversation, Project, getProjects, updateConversationProject, updateConversationPermissionProfile, ConversationPermissionProfile, ApprovalRequest, getConversationApprovals, resolveAgentApproval, ExecutionNode, getExecutionNodes, submitLocalAgentTask, uploadArtifactFile, UserArtifact } from './api';

export type Provider = { id: string; name: string; kind: string; baseUrl: string; model: string; contextWindow: number; supportsVision?: boolean | null; hasApiKey: boolean };
type Conversation = { id: string; title: string; providerId: string; agentGenerationId?: string; agentDefinitionDigest?: string; projectId?: string; permissionProfile: ConversationPermissionProfile; parentConversationId?: string; branchFromMessageId?: string; executionPaused: boolean; updatedAt: string };
type Message = { id: string; role: 'user' | 'assistant'; content: string; createdAt: string };
type ConversationDetail = Conversation & { messages: Message[]; lifecycleEvents?: { id: string; kind: string; createdAt: string }[] };
type TraceEvent = { id: string; turnId: string; sequence: number; kind: string; details: Record<string, unknown>; createdAt: string };
type RunMetrics = { modelCalls: number; toolCalls: number; totalTokens: number; durationMillis: number };
type RunStateFact = { id: string; kind: string; statement?: string; status: string; sourceKind: string; verification: string; sourceRef: string };
type RunStateAction = { sequence: number; toolCallId: string; toolName: string; effect?: string; status: string; sourceRef?: string; sourceHash?: string; sourceAvailability: 'available' | 'missing' | 'not_applicable' };
type AgentRunState = { version: number; completeness: 'complete' | 'degraded'; completenessNote?: string; currentRequest?: RunStateFact; actions?: RunStateAction[]; pendingActions?: RunStateAction[]; assistantResponse?: RunStateFact };
type CompletionAssessment = { status: 'unassessed' | 'unverified' | 'verified_completed'; assistantSourceRef?: string; evidenceRefs?: string[] };
type AgentTurn = { archived?: boolean; id: string; conversationId: string; inputMessageId: string; retryOfTurnId?: string; continuedFromTurnId?: string; continuationChainId?: string; cumulativeMetrics?: RunMetrics; continuationAvailable?: boolean; continuationUnavailableReason?: string; runState: AgentRunState; completionAssessment: CompletionAssessment; resultMessageId?: string; providerId: string; permissionProfile?: ConversationPermissionProfile; status: string; stopReason?: string; recoveryClass?: string; reconciliationNote?: string; cancelRequested: boolean; lastSequence: number; startedAt: string; completedAt?: string };
type TurnReceipt = { turnId: string; conversationId: string; inputMessageId: string; status: string; continuedFromTurnId?: string; continuationChainId?: string };
type InboxInput = { id: string; conversationId: string; content: string; status: string; turnId?: string; createdAt: string };
type CloudExecutionTask = { id: string; nodeId: string; status: string; cancelRequested: boolean; error?: string; result?: Record<string, string> };

const SIDEBAR_MIN_WIDTH = 128;
const SIDEBAR_COLLAPSE_THRESHOLD = 116;
const SIDEBAR_MAX_WIDTH = 420;
const WORKSPACE_MIN_WIDTH = 320;
const SIDEBAR_RESIZE_GUTTER = 8;
const CONVERSATION_DELETE_CONFIRMATION_KEY = 'axiom_skip_conversation_delete_confirmation_until';
const MOBILE_NAVIGATION_QUERY = '(max-width: 720px), (max-height: 500px) and (pointer: coarse)';

function localCalendarDayKey(date = new Date()) {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

export default function OApp() {
 const [deviceLogin,setDeviceLogin]=useState(false);
 useEffect(()=>{const timer=setTimeout(()=>setDeviceLogin(new URLSearchParams(window.location.search).has('device_login')),0);return()=>clearTimeout(timer)},[]);
 return <AuthenticationGate>{({onLogout,remoteAuthenticated}) => deviceLogin ? <DeviceApproval/> : <WorkspaceApp onLogout={remoteAuthenticated ? onLogout : undefined} />}</AuthenticationGate>;
}

function skipConversationDeleteConfirmationToday() {
  try {
    return localStorage.getItem(CONVERSATION_DELETE_CONFIRMATION_KEY) === localCalendarDayKey();
  } catch {
    return false;
  }
}

function getSidebarMaxWidth() {
  if (typeof window === 'undefined') return SIDEBAR_MAX_WIDTH;
  if (window.matchMedia(MOBILE_NAVIGATION_QUERY).matches) return Math.min(320, window.innerWidth - 48);
  return Math.max(0, Math.min(SIDEBAR_MAX_WIDTH, window.innerWidth - WORKSPACE_MIN_WIDTH - SIDEBAR_RESIZE_GUTTER));
}

export function cleanTitleString(rawTitle?: string): string {
  if (!rawTitle) return '';
  let trimmed = rawTitle.trim();
  const chineseMatch = trimmed.match(/^【(.*?)】\s*(.*)$/);
  if (chineseMatch) {
    trimmed = chineseMatch[2].trim() || chineseMatch[1].trim();
  } else {
    const englishMatch = trimmed.match(/^\[(.*?)\]\s*(.*)$/);
    if (englishMatch) {
      trimmed = englishMatch[2].trim() || englishMatch[1].trim();
    }
  }
  trimmed = trimmed.replace(/^(?:会话标题|标题|Title|title)[:：]\s*/, '');
  return trimmed.trim();
}

export function shouldAutoTitle(title?: string): boolean {
  if (!title) return true;
  const t = title.trim();
  if (t === '新对话' || t === 'New mission' || t === '新的工作区' || t === '新任务') return true;
  if (t.startsWith('【') || t.startsWith('[')) return true;
  return false;
}

function WorkspaceApp({onLogout}: {onLogout?: () => Promise<void>}) {
 const [logoutBusy,setLogoutBusy]=useState(false);
 async function logout(){
  if(!onLogout || logoutBusy)return;
  setLogoutBusy(true);
  try{await onLogout();}
  catch(cause){setNotice(cause instanceof Error ? cause.message : '退出登录失败','error');setLogoutBusy(false);}
 }

  const [loading, setLoading] = useState(true);
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  const [mobileViewport, setMobileViewport] = useState(false);
  const [sidebarWidth, setSidebarWidth] = useState(240);
  const [sidebarResizing, setSidebarResizing] = useState(false);
  const sidebarResizeRef = useRef<{ pointerId: number; startX: number; startWidth: number } | null>(null);
  const [providers, setProviders] = useState<Provider[]>([]);
  const shared = useSharedConversations<ConversationDetail, AgentTurn, TraceEvent>();
  const [storedConversations, setConversations] = useState<Conversation[]>([]);
  const conversations = useMemo(() => {
    const known = new Map(storedConversations.map(item => [item.id, item]));
    for (const record of Object.values(shared.records)) {
      const snapshot = shared.snapshots[record.conversationId];
      if (snapshot) known.set(record.conversationId, snapshot.conversation);
      else if (!known.has(record.conversationId)) known.set(record.conversationId, record.conversation);
    }
    return [...known.values()];
  }, [storedConversations, shared.records, shared.snapshots]);
  const [recoverableConversations, setRecoverableConversations] = useState<DeletedConversation[]>([]);
  const hasRecoverableConversations = useMemo(
    () => recoverableConversations.some((item) => Date.parse(item.recoverUntil) > Date.now()),
    [recoverableConversations]
  );
  const [storedActive, setActive] = useState<ConversationDetail | null>(null);
  const activeSharedSnapshot = storedActive ? shared.snapshots[storedActive.id] : undefined;
  const active = activeSharedSnapshot?.conversation ?? storedActive;
  const [selectedProviderId, setSelectedProviderId] = useState<string>('');
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [observabilityOpen, setObservabilityOpen] = useState(false);
  const [cloudTasksOpen, setCloudTasksOpen] = useState(false);
  const [executionNodesOpen, setExecutionNodesOpen] = useState(false);
  const [pluginsOpen, setPluginsOpen] = useState<false | 'all' | 'mcp' | 'skill' | 'core' | 'release'>(false);
  const [unifiedPlugins, setUnifiedPlugins] = useState<UnifiedPlugin[]>([]);
  const [projects, setProjects] = useState<Project[]>([]);
  const [editingProject, setEditingProject] = useState<Project | null | undefined>(undefined);
  const [recentlyDeletedOpen, setRecentlyDeletedOpen] = useState(false);
  const [deleteTarget, setDeleteTarget] = useState<Conversation | null>(null);
  const [skipDeleteConfirmationToday, setSkipDeleteConfirmationToday] = useState(false);
  const [deletingConversation, setDeletingConversation] = useState(false);

  useEffect(() => {
    const nextExpiry = recoverableConversations
      .map((item) => Date.parse(item.recoverUntil))
      .filter((expiry) => expiry > Date.now())
      .sort((a, b) => a - b)[0];
    if (!nextExpiry) return;
    const timeout = window.setTimeout(() => {
      getDeletedConversations()
        .then(setRecoverableConversations)
        .catch(() => {
          const now = Date.now();
          setRecoverableConversations((items) => items.filter((item) => Date.parse(item.recoverUntil) > now));
        });
    }, Math.max(0, nextExpiry - Date.now() + 50));
    return () => window.clearTimeout(timeout);
  }, [recoverableConversations]);

  useEffect(() => {
    const mobile = window.matchMedia(MOBILE_NAVIGATION_QUERY);
    let wasMobile = false;
    function fitSidebarToViewport() {
      setMobileViewport(mobile.matches);
      if (mobile.matches) {
        if (!wasMobile) setSidebarCollapsed(true);
        wasMobile = true;
        return;
      }
      wasMobile = false;
      const maxWidth = getSidebarMaxWidth();
      if (maxWidth < SIDEBAR_MIN_WIDTH) {
        setSidebarCollapsed(true);
        return;
      }
      setSidebarWidth((width) => Math.min(width, maxWidth));
    }
    fitSidebarToViewport();
    window.addEventListener('resize', fitSidebarToViewport);
    return () => window.removeEventListener('resize', fitSidebarToViewport);
  }, []);

  useEffect(() => {
    if (!mobileViewport || sidebarCollapsed) return;
    const panel = document.getElementById('app-sidebar');
    const previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    panel?.focus();
    function handleDrawerKeys(event: KeyboardEvent) {
      if (event.key === 'Escape') { event.preventDefault(); setSidebarCollapsed(true); }
      if (event.key !== 'Tab' || !panel) return;
      const controls = Array.from(panel.querySelectorAll<HTMLElement>('button:not([disabled]), [href], input, [tabindex="0"]')).filter((item) => item.getClientRects().length > 0);
      const first = controls[0];
      const last = controls[controls.length - 1];
      if (!first || !last) { event.preventDefault(); return; }
      if (event.shiftKey && (document.activeElement === first || document.activeElement === panel)) { event.preventDefault(); last.focus(); }
      else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
    }
    document.addEventListener('keydown', handleDrawerKeys);
    return () => { document.removeEventListener('keydown', handleDrawerKeys); previousFocus?.focus(); };
  }, [mobileViewport, sidebarCollapsed]);

  function toggleSidebar() {
    if (!sidebarCollapsed) {
      setSidebarCollapsed(true);
      return;
    }
    const maxWidth = getSidebarMaxWidth();
    if (maxWidth < SIDEBAR_MIN_WIDTH) return;
    setSidebarWidth((width) => Math.min(Math.max(width, SIDEBAR_MIN_WIDTH), maxWidth));
    setSidebarCollapsed(false);
  }

  function onSidebarResizePointerDown(event: PointerEvent<HTMLDivElement>) {
    if (event.button !== 0) return;
    event.preventDefault();
    sidebarResizeRef.current = { pointerId: event.pointerId, startX: event.clientX, startWidth: sidebarWidth };
    event.currentTarget.setPointerCapture(event.pointerId);
    setSidebarResizing(true);
  }

  function onSidebarResizePointerMove(event: PointerEvent<HTMLDivElement>) {
    const drag = sidebarResizeRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    const requestedWidth = drag.startWidth + event.clientX - drag.startX;
    if (requestedWidth < SIDEBAR_COLLAPSE_THRESHOLD) {
      sidebarResizeRef.current = null;
      setSidebarResizing(false);
      setSidebarCollapsed(true);
      return;
    }
    const maxWidth = getSidebarMaxWidth();
    setSidebarWidth(Math.min(Math.max(requestedWidth, SIDEBAR_MIN_WIDTH), maxWidth));
  }

  function finishSidebarResize(event: PointerEvent<HTMLDivElement>) {
    if (sidebarResizeRef.current?.pointerId === event.pointerId) sidebarResizeRef.current = null;
    setSidebarResizing(false);
  }

  function onSidebarResizeKeyDown(event: ReactKeyboardEvent<HTMLDivElement>) {
    if (event.key === 'Home') {
      event.preventDefault();
      setSidebarCollapsed(true);
      return;
    }
    if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
      event.preventDefault();
      const delta = event.key === 'ArrowLeft' ? -16 : 16;
      const nextWidth = sidebarWidth + delta;
      if (nextWidth < SIDEBAR_COLLAPSE_THRESHOLD) {
        setSidebarCollapsed(true);
        return;
      }
      const maxWidth = getSidebarMaxWidth();
      setSidebarWidth(Math.min(Math.max(nextWidth, SIDEBAR_MIN_WIDTH), maxWidth));
    } else if (event.key === 'End') {
      event.preventDefault();
      setSidebarWidth(getSidebarMaxWidth());
    }
  }

  const isProjectPluginEnabled = useMemo(() => {
    const p = unifiedPlugins.find((item) => item.id === 'core:project_workspace');
    return p ? p.status === 'enabled' : true;
  }, [unifiedPlugins]);

  const activeProject = useMemo(() => {
    if (!active?.projectId) return null;
    return projects.find((p) => p.id === active.projectId) || null;
  }, [active?.projectId, projects]);

  const [headerProjectMenuOpen, setHeaderProjectMenuOpen] = useState(false);

  useEffect(() => {
    if (!headerProjectMenuOpen) return;
    function handleOutside(e: MouseEvent) {
      const target = e.target as HTMLElement;
      if (!target.closest('.header-project-dropdown') && !target.closest('.project-header-badge')) {
        setHeaderProjectMenuOpen(false);
      }
    }
    window.addEventListener('click', handleOutside);
    return () => window.removeEventListener('click', handleOutside);
  }, [headerProjectMenuOpen]);

  const refreshPlugins = useCallback(async () => {
    try {
      const [list, projList] = await Promise.all([
        getUnifiedPlugins(),
        getProjects().catch(() => [] as Project[]),
      ]);
      setUnifiedPlugins(list);
      if (projList) setProjects(projList);
    } catch {}
  }, []);

  // Per-conversation running state: conversationId -> { turnId: string, trace: TraceEvent[] }
  const [runningConvos, setRunningConvos] = useState<Record<string, { turnId: string; trace: TraceEvent[] }>>({});
  const runningConvosRef = useRef<Record<string, { turnId: string; trace: TraceEvent[] }>>({});
  runningConvosRef.current = runningConvos;

  const observersRef = useRef<Map<string, { turnId: string; controller: AbortController; promise: Promise<void> }>>(new Map());
  const observeTurnRef = useRef<(turnId: string, conversationId: string) => Promise<void>>(async () => {});

  const [notice, setNoticeMessage] = useState('');
  const [executionTarget, setExecutionTarget] = useState<ExecutionTarget>(onLogout ? 'cloud' : 'current');
  const [executionTasks, setExecutionTasks] = useState<RoutedExecutionTask[]>([]);
  const [executionReadError, setExecutionReadError] = useState('正在读取执行状态…');
  const [routingBusy, setRoutingBusy] = useState(false);
  const executionMutationRef = useRef(false);
  const [focusedTaskId, setFocusedTaskId] = useState('');
  const [executionNodes, setExecutionNodes] = useState<ExecutionNode[]>([]);
  const [selectedExecutionNodeId, setSelectedExecutionNodeId] = useState('');
 const [selectedNodeProviderId,setSelectedNodeProviderId]=useState('');
  const [activeCloudTaskId, setActiveCloudTaskId] = useState('');
  const [cloudTaskConversationId, setCloudTaskConversationId] = useState('');
  const [noticeTone, setNoticeTone] = useState<'info' | 'error'>('info');
  const setNotice = useCallback((message: string, tone: 'info' | 'error' = 'info') => {
    setNoticeMessage(message);
    setNoticeTone(tone);
  }, []);
  const activeSharedRecord = active ? shared.records[active.id] : undefined;
  const sharedBlocked = Boolean(activeSharedRecord && activeSharedSnapshot?.state !== 'ready');
  const [cloudProviders, setCloudProviders] = useState<Provider[]>([]);
  const [cloudProviderId, setCloudProviderId] = useState('');
  const [sharingConversation, setSharingConversation] = useState<Conversation | null>(null);
  const newCloudKey = useRef('');
  const sharedSendKeys = useRef(new Map<string, { content: string; key: string }>());
  function sharedAttempt(id: string, signature: string) {
    const storageKey = `o.shared-draft-attempt.${id}`;
    let attempt = sharedSendKeys.current.get(id);
    if (!attempt) {
      try { const raw = localStorage.getItem(storageKey); if (raw) { const saved = JSON.parse(raw); if (typeof saved.content === 'string' && typeof saved.key === 'string') attempt = saved; } }
      catch { /* A draft cache failure must not prevent normal use. */ }
    }
    if (!attempt || attempt.content !== signature) attempt = { content: signature, key: crypto.randomUUID() };
    sharedSendKeys.current.set(id, attempt);
    try { localStorage.setItem(storageKey, JSON.stringify(attempt)); } catch { /* The backend still journals every acceptance. */ }
    return attempt;
  }
  function clearSharedAttempt(id: string) {
    sharedSendKeys.current.delete(id);
    try { localStorage.removeItem(`o.shared-draft-attempt.${id}`); } catch { /* Stale matching keys safely read back the old receipt. */ }
  }
  const sharedConversationId = activeSharedRecord?.conversationId;
  const loadCloudCatalog = shared.catalog;
  useEffect(() => {
    if (!sharedConversationId && executionTarget !== 'cloud') return;
    let current = true;
    const refresh = () => void loadCloudCatalog().then(items => { if (current) { setCloudProviders(items); if (!items.some(item => item.id === cloudProviderId)) setCloudProviderId(''); } })
      .catch(error => { if (current) { setCloudProviders([]); setNotice(error instanceof Error ? error.message : '云端模型读取失败', 'error'); } });
    refresh(); const timer = setInterval(refresh, 15000);
    return () => { current = false; clearInterval(timer); };
  }, [sharedConversationId, executionTarget, loadCloudCatalog, setNotice, cloudProviderId]);
  async function showCloudSharing(id: string) {
    setRoutingBusy(true);
    try {
      const items = await shared.catalog(); setCloudProviders(items);
      if (!items.length) throw new Error('请先在云端配置模型，再同步这条会话。');
      const detail = await request<ConversationDetail>(`/conversations/${encodeURIComponent(id)}`);
      setSharingConversation(detail);
    } catch (error) { setNotice(error instanceof Error ? error.message : '无法读取云端配置', 'error'); }
    finally { setRoutingBusy(false); }
  }
  const refreshExecutionState = useCallback(async () => {
    const [nodes, rawTasks] = await Promise.all([getExecutionNodes(), request<unknown>('/tasks')]);
    if (!Array.isArray(nodes)) throw new Error('设备状态接口 /nodes 返回了无效数据，请重试。');
    return { nodes, tasks: readExecutionTasks(rawTasks) };
  }, []);
  useEffect(() => {
    let mounted = true;
    let timer: number;
    const refresh = async () => {
      try {
        const state = await refreshExecutionState();
        if (mounted) { setExecutionNodes(state.nodes); setExecutionTasks(state.tasks); setExecutionReadError(''); }
      } catch (cause) {
        if (mounted) setExecutionReadError(cause instanceof Error ? `执行状态读取失败：${cause.message}` : '执行状态读取失败');
      } finally {
        if (mounted) timer = window.setTimeout(() => void refresh(), 5000);
      }
    };
    void refresh();
    return () => { mounted = false; window.clearTimeout(timer); };
  }, [refreshExecutionState]);
  const taskBarrier = conversationTaskBarrier(executionTasks, active?.id);
  const selectedExecutionNode = executionNodes.find((node) => node.id === selectedExecutionNodeId);
  const selectedNodeProvider = selectedExecutionNode?.catalog?.models.find((model) => model.id === selectedNodeProviderId) ?? selectedExecutionNode?.catalog?.models[0];
  function newConversationInput(projectId?: string, permissionProfile?: ConversationPermissionProfile) {
    const input = { title: '新对话', projectId, permissionProfile };
    if (executionTarget === 'local') {
      const node = requireExecutionNode(executionNodes, selectedExecutionNodeId);
      if (!selectedNodeProvider) throw new Error('请在所选电脑上配置模型，再在模型菜单中选择。');
      return { ...input, targetNodeId: node.id, localProviderId: selectedNodeProvider.id };
    }
    const providerId = selectedProviderId || providers[0]?.id;
    if (!providerId) throw new Error('请先配置当前执行节点的模型。');
    return { ...input, providerId };
  }

  function openTaskHandoff(task = taskBarrier) {
    setFocusedTaskId(task?.id ?? '');
    if (mobileViewport) setSidebarCollapsed(true);
    setCloudTasksOpen(true);
  }
  async function changeExecutionTarget(target: ExecutionTarget, nodeId = '') {
    if (executionMutationRef.current) return;
    executionMutationRef.current = true;
    const sourceId = activeRef.current?.id;
    setRoutingBusy(true);
    try {
      const conversationId = activeRef.current?.id;
      if (conversationId && shared.records[conversationId]) {
        if (target !== 'cloud') throw new Error('这条会话正在云端统一执行。可以继续在本地查看，或新建其他电脑的会话。');
        return;
      }
      if (target === 'cloud') {
        if (conversationId) { await showCloudSharing(conversationId); return; }
        const items = await shared.catalog(); if (!items.length) throw new Error('请先在云端配置模型');
        setCloudProviders(items); setCloudProviderId(''); setExecutionTarget('cloud'); setSelectedExecutionNodeId(''); setNotice('请选择云端模型，首条消息将创建共享会话。'); return;
      }
      const state = await refreshExecutionState();
      setExecutionNodes(state.nodes); setExecutionTasks(state.tasks); setExecutionReadError('');
      if (conversationId !== sourceId) throw new Error('会话已切换，请重新选择执行位置。');
      const barrier = conversationTaskBarrier(state.tasks, conversationId);
      if (barrier) {
        openTaskHandoff(barrier);
        setNotice('先在任务中心完成安全暂停、会话与产物同步，再打开续接会话切换执行位置。');
        return;
      }
      if (conversationId && runningConvosRef.current[conversationId]) throw new Error('当前会话仍在执行，请等回合结束后切换执行位置。');
      if (target === 'local') requireExecutionNode(state.nodes, nodeId);
      setExecutionTarget(target);
      setSelectedExecutionNodeId(target === 'local' ? nodeId : '');
      setSelectedNodeProviderId('');
      setNotice('');
    } catch (cause) {
      setNotice(cause instanceof Error ? cause.message : '执行位置切换失败', 'error');
    } finally { executionMutationRef.current = false; setRoutingBusy(false); }
  }
  const [storedTrace, setTrace] = useState<TraceEvent[]>([]);
  const [storedTurns, setTurns] = useState<AgentTurn[]>([]);
  const trace = activeSharedSnapshot?.trace ?? storedTrace;
  const turns = activeSharedSnapshot?.turns ?? storedTurns;
  const [queuedInputs, setQueuedInputs] = useState<Record<string, InboxInput[]>>({});
  const activeIdRef = useRef('');
  const activeRef = useRef<ConversationDetail | null>(null);
  activeRef.current = active;

  useEffect(() => {
    if (!deleteTarget) return;
    function handleDeleteDialogKeyDown(event: KeyboardEvent) {
      if (event.key === 'Escape' && !deletingConversation) setDeleteTarget(null);
    }
    window.addEventListener('keydown', handleDeleteDialogKeyDown);
    return () => window.removeEventListener('keydown', handleDeleteDialogKeyDown);
  }, [deleteTarget, deletingConversation]);

  function requestConversationDeletion(id: string) {
    const target = conversations.find((item) => item.id === id);
    if (!target) return;
    if (skipConversationDeleteConfirmationToday()) {
      void performConversationDeletion(target, false);
      return;
    }
    setSkipDeleteConfirmationToday(false);
    setDeleteTarget(target);
  }

  async function performConversationDeletion(target: Conversation, rememberToday: boolean) {
    if (deletingConversation) return;
    let preferenceSaved = true;
    setDeletingConversation(true);

    let receipt;
    try {
      receipt = await deleteConversationRequest(target.id);
      if (shared.records[target.id]) await shared.refreshIndex();
      if (receipt.conversationId !== target.id || !Number.isFinite(Date.parse(receipt.recoverUntil))) {
        throw new Error('删除接口返回的回收信息无效，请刷新对话列表确认状态。');
      }
    } catch (error) {
      setNotice(error instanceof Error ? error.message : '删除对话失败', 'error');
      setDeletingConversation(false);
      return;
    }

    if (rememberToday) {
      try {
        localStorage.setItem(CONVERSATION_DELETE_CONFIRMATION_KEY, localCalendarDayKey());
      } catch {
        preferenceSaved = false;
      }
    }
    const recoveryItem: DeletedConversation = {
      id: target.id,
      title: target.title,
      projectId: target.projectId,
      deletedAt: receipt.deletedAt,
      recoverUntil: receipt.recoverUntil,
    };
    setRecoverableConversations((items) => [recoveryItem, ...items.filter((item) => item.id !== target.id)]);

    const observer = observersRef.current.get(target.id);
    if (observer) {
      observer.controller.abort();
      observersRef.current.delete(target.id);
    }
    setConversations((items) => items.filter((item) => item.id !== target.id));
    setRunningConvos((items) => {
      if (!(target.id in items)) return items;
      const next = { ...items };
      delete next[target.id];
      return next;
    });
    setQueuedInputs((items) => {
      if (!(target.id in items)) return items;
      const next = { ...items };
      delete next[target.id];
      return next;
    });
    if (activeIdRef.current === target.id) {
      activeIdRef.current = '';
      activeRef.current = null;
      setActive(null);
      setTrace([]);
      setTurns([]);
    }
    setDeleteTarget(null);

    try {
      const [readback, recoveryReadback] = await Promise.all([
        request<Conversation[]>('/conversations'),
        getDeletedConversations(),
      ]);
      if (readback.some((item) => item.id === target.id)) {
        throw new Error('删除后的对话仍出现在普通列表中。');
      }
      setConversations(readback);
      setRecoverableConversations(recoveryReadback);
      setNotice(preferenceSaved
        ? `「${cleanTitleString(target.title) || '新对话'}」已删除，24 小时内可找回。`
        : '对话已删除，但“今天不再询问”设置未能保存；24 小时内可找回。', preferenceSaved ? 'info' : 'error');
    } catch (error) {
      setNotice(`对话已删除，但列表状态核对失败：${error instanceof Error ? error.message : '读取失败'}。请刷新确认。`, 'error');
    } finally {
      setDeletingConversation(false);
    }
  }

  // Title editing state
  const [editingTitle, setEditingTitle] = useState(false);
  const [titleDraft, setTitleDraft] = useState('');
  const titleInputRef = useRef<HTMLInputElement>(null);
  const isSavingTitleRef = useRef(false);
  const isCancellingTitleRef = useRef(false);
  const composerInputRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    if (editingTitle && titleInputRef.current) {
      titleInputRef.current.focus();
      titleInputRef.current.select();
    }
  }, [editingTitle]);

  const isTitlePluginEnabled = useMemo(() => {
    const p = unifiedPlugins.find((item) => item.id === 'core:conversation_title');
    return p ? p.status === 'enabled' : true;
  }, [unifiedPlugins]);

  const autoUpdateTitle = useCallback(async (conversationId: string, providerId?: string) => {
    try {
      const updated = await generateConversationTitle<ConversationDetail>(conversationId, providerId);
      if (updated?.title) {
        const cleaned = cleanTitleString(updated.title);
        if (activeIdRef.current === conversationId) {
          setActive((prev) => (prev && prev.id === conversationId ? { ...prev, title: cleaned } : prev));
        }
        setConversations((items) => items.map((c) => (c.id === conversationId ? { ...c, title: cleaned } : c)));
      }
    } catch {}
  }, []);

  async function handleSaveTitle(newTitle: string, targetId?: string) {
    if (isCancellingTitleRef.current) {
      isCancellingTitleRef.current = false;
      return;
    }
    const convoId = targetId || activeRef.current?.id;
    if (!convoId) {
      setEditingTitle(false);
      return;
    }
    const trimmed = newTitle.trim();
    if (!trimmed) {
      setEditingTitle(false);
      return;
    }
    const currentTitle = activeRef.current?.title ? cleanTitleString(activeRef.current.title) : '';
    if (trimmed === currentTitle) {
      setEditingTitle(false);
      return;
    }
    if (isSavingTitleRef.current) return;
    isSavingTitleRef.current = true;
    try {
      const cleaned = cleanTitleString(trimmed) || trimmed;
      if (activeRef.current?.id === convoId) {
        setActive((prev) => (prev && prev.id === convoId ? { ...prev, title: cleaned } : prev));
      }
      setConversations((items) => items.map((c) => (c.id === convoId ? { ...c, title: cleaned } : c)));

      const updated = await updateConversationTitle<ConversationDetail>(convoId, cleaned);
      if (shared.records[convoId]) await shared.synchronize(convoId);
      const serverCleaned = cleanTitleString(updated.title) || cleaned;
      if (activeRef.current?.id === convoId) {
        setActive((prev) => (prev && prev.id === convoId ? { ...prev, title: serverCleaned } : prev));
      }
      setConversations((items) => items.map((c) => (c.id === convoId ? { ...c, title: serverCleaned } : c)));
      setNotice('会话标题已更新');
    } catch (err) {
      setNotice(err instanceof Error ? err.message : '更新标题失败', 'error');
    } finally {
      isSavingTitleRef.current = false;
      setEditingTitle(false);
    }
  }

  useEffect(() => {
	const observers = observersRef.current;
    return () => {
	  for (const obs of observers.values()) {
        obs.controller.abort();
      }
	  observers.clear();
    };
  }, []);

  const newConversationRef = useRef(newConversation);
  newConversationRef.current = newConversation;

  useEffect(() => {
    function handleKeyDown(e: KeyboardEvent) {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'n') {
        e.preventDefault();
        newConversationRef.current();
      }
    }
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, []);

  useEffect(() => {
    void Promise.all([
      request<Provider[]>('/providers'),
      request<Conversation[]>('/conversations'),
      getDeletedConversations().catch(() => [] as DeletedConversation[]),
      getUnifiedPlugins().catch(() => [] as UnifiedPlugin[]),
      getProjects().catch(() => [] as Project[]),
    ])
      .then(([providerList, conversationList, recoveryList, pluginList, projectList]) => {
        setProviders(providerList);
        setConversations(conversationList);
        setRecoverableConversations(recoveryList);
        if (pluginList.length > 0) setUnifiedPlugins(pluginList);
        if (projectList) setProjects(projectList);
      })
      .catch((error) => setNotice(error instanceof Error ? error.message : '无法连接本地运行时', 'error'))
      .finally(() => setLoading(false));
  }, [setNotice]);

  function observeTurn(turnId: string, conversationId: string): Promise<void> {
    const existing = observersRef.current.get(conversationId);
    if (existing && existing.turnId === turnId) {
      return existing.promise;
    }
    existing?.controller.abort();

    const controller = new AbortController();
    setRunningConvos((prev) => ({
      ...prev,
      [conversationId]: { turnId, trace: prev[conversationId]?.trace || [] },
    }));

    const promise = waitForTurn(
      turnId,
      (event) => {
        setRunningConvos((prev) => {
          const item = prev[conversationId] || { turnId, trace: [] };
          if (item.trace.some((t) => t.id === event.id)) return prev;
          return {
            ...prev,
            [conversationId]: { turnId, trace: [...item.trace, event] },
          };
        });
        if (activeIdRef.current === conversationId) {
          setTrace((items) => (items.some((item) => item.id === event.id) ? items : [...items, event]));
        }
        if (event.kind === 'approval.requested' || event.kind === 'approval.resolved') {
          const status = event.kind === 'approval.requested' ? 'awaiting_approval' : 'running';
          setTurns((items) => items.map((turn) => turn.id === turnId ? { ...turn, status } : turn));
        }
        if (event.kind === 'turn.failed') {
          const errText = typeof event.details.error === 'string' ? event.details.error : 'Agent 运行失败';
          if (/image|vision|multimodal|400 Bad Request/i.test(errText)) {
            setNotice('模型调用失败：上游接口返回「' + errText + '」。若该模型不支持图片输入，可在左下角「模型设置」中将其标记为纯文本，或在右下角切换为支持多模态的模型。', 'error');
          } else {
            setNotice(errText, 'error');
          }
        }
      },
      controller.signal
    )
      .catch((error) => {
        if (!controller.signal.aborted) {
          setNotice(error instanceof Error ? error.message : '运行异常中断', 'error');
        }
      })
      .finally(() => {
        observersRef.current.delete(conversationId);
        setRunningConvos((prev) => {
          const next = { ...prev };
          delete next[conversationId];
          return next;
        });
        void refreshConversation(conversationId).then(async (refreshed) => {
          if (refreshed && shouldAutoTitle(refreshed.title) && refreshed.messages.length >= 1 && isTitlePluginEnabled) {
            void autoUpdateTitle(conversationId, refreshed.providerId || selectedProviderId);
          }
          const refreshedTurns = await request<AgentTurn[]>(`/conversations/${conversationId}/turns`).catch(() => [] as AgentTurn[]);
          const nextActiveTurn = refreshedTurns.find((turn) => turn.id !== turnId && (turn.status === 'running' || turn.status === 'cancelling' || turn.status === 'awaiting_approval'));
          if (nextActiveTurn) void observeTurn(nextActiveTurn.id, conversationId);
        });
      });

    observersRef.current.set(conversationId, { turnId, controller, promise });
    return promise;
  }

  observeTurnRef.current = observeTurn;

  async function refreshConversation(id: string): Promise<ConversationDetail | null> {
    try {
    if (shared.records[id]) { const snapshot = await shared.synchronize(id); return snapshot?.conversation ?? null; }
    const [detail, events, conversationTurns, inbox] = await Promise.all([
      request<ConversationDetail>(`/conversations/${id}`),
      request<TraceEvent[]>(`/conversations/${id}/trace`),
      request<AgentTurn[]>(`/conversations/${id}/turns`),
      request<InboxInput[]>(`${API_V2}/agent/conversations/${encodeURIComponent(id)}/inbox`),
    ]);
    if (activeIdRef.current === id) {
      setActive(detail);
      setTrace(events);
      setTurns(conversationTurns);
      setQueuedInputs((prev) => ({ ...prev, [id]: inbox }));
      }
      setConversations((items) => items.map((item) => (item.id === detail.id ? detail : item)));
      return detail;
    } catch {
      return null;
    }
  }

  useEffect(() => {
    const conversationId = active?.id;
    if (!conversationId || !(queuedInputs[conversationId]?.length)) return;
    let polling = false;
    const timer = window.setInterval(async () => {
      if (polling) return;
      polling = true;
      try {
        const [inbox, conversationTurns] = await Promise.all([
          request<InboxInput[]>(`${API_V2}/agent/conversations/${encodeURIComponent(conversationId)}/inbox`),
          request<AgentTurn[]>(`/conversations/${encodeURIComponent(conversationId)}/turns`),
        ]);
        if (activeIdRef.current !== conversationId) return;
        setQueuedInputs((prev) => {
          const existing = prev[conversationId] ?? [];
          if (existing.length === inbox.length && existing.every((item, index) => item.id === inbox[index]?.id)) return prev;
          return { ...prev, [conversationId]: inbox };
        });
        const running = conversationTurns.find((turn) => turn.status === 'running' || turn.status === 'cancelling' || turn.status === 'awaiting_approval');
        if (running && !runningConvosRef.current[conversationId]) void observeTurnRef.current(running.id, conversationId);
      } catch {
        // The next poll retries the read; the durable inbox remains authoritative.
      } finally {
        polling = false;
      }
    }, 2000);
    return () => window.clearInterval(timer);
  }, [active?.id, queuedInputs]);

  async function openConversation(id: string, sharedBinding = Boolean(shared.records[id])) {
    setEditingTitle(false);
    activeIdRef.current = id;
    const [detail, events, turns, inbox] = await Promise.all([
      request<ConversationDetail>(`/conversations/${id}`),
      request<TraceEvent[]>(`/conversations/${id}/trace`),
      request<AgentTurn[]>(`/conversations/${id}/turns`),
      request<InboxInput[]>(`${API_V2}/agent/conversations/${encodeURIComponent(id)}/inbox`),
    ]);
    if (activeIdRef.current !== id) return;
    setActive(detail);
    setTurns(turns);
    setQueuedInputs((prev) => ({ ...prev, [id]: inbox }));
    setNotice('');

    const runningItem = runningConvosRef.current[id];
    if (runningItem) {
      setTrace(runningItem.trace);
    } else {
      setTrace(events);
    }

    if (shouldAutoTitle(detail.title) && detail.messages && detail.messages.length >= 1 && isTitlePluginEnabled) {
      void autoUpdateTitle(id, detail.providerId || selectedProviderId);
    }

    if (sharedBinding) { setExecutionTarget('cloud'); void shared.synchronize(id).catch(error => setNotice(error instanceof Error ? error.message : '同步失败', 'error')); return; }
    setExecutionTarget('current');
    const running = turns.find((turn) => turn.status === 'running' || turn.status === 'cancelling' || turn.status === 'awaiting_approval');
    if (running) {
      void observeTurn(running.id, id);
    }
  }

  const handleMoveConversation = useCallback(async (conversationId: string, projectId: string) => {
    try {
      await updateConversationProject(conversationId, projectId);
      if (shared.records[conversationId]) await shared.synchronize(conversationId);
      setConversations((items) =>
        items.map((c) => (c.id === conversationId ? { ...c, projectId: projectId || undefined } : c))
      );
      if (activeIdRef.current === conversationId) {
        setActive((prev) => (prev && prev.id === conversationId ? { ...prev, projectId: projectId || undefined } : prev));
      }
      const targetProject = projects.find((p) => p.id === projectId);
      setNotice(projectId ? `对话已归入「${targetProject?.name || '项目'}」` : '对话已移出项目');
    } catch (err) {
      setNotice(err instanceof Error ? err.message : '转移项目失败', 'error');
    }
  }, [projects, setNotice, shared]);

  async function handleNewInProject(projectId: string) {
    if (executionTarget !== 'local' && !providers.length) {
      setSettingsOpen(true);
      return;
    }
    try {
      const created = await request<Conversation>('/conversations', {
        method: 'POST',
        body: JSON.stringify(newConversationInput(projectId)),
      });
      setConversations((items) => [created, ...items]);
      await openConversation(created.id);
    } catch (err) {
      setNotice(err instanceof Error ? err.message : '创建对话失败', 'error');
    }
  }

  function newConversation() {
    // 1. 若当前已经在空白草稿态，直接聚焦输入框，让用户感知到点击动作已响应
    if (!activeRef.current) {
      composerInputRef.current?.focus();
      return;
    }
    // 2. 当用户在已有会话（无论是否正在运行）中点击“新会话”时，无条件切换到新会话草稿态
    setEditingTitle(false);
    activeIdRef.current = '';
    setActive(null);
    setTrace([]);
    setTurns([]);
    setExecutionTarget(onLogout ? 'cloud' : 'current'); setSelectedProviderId(providers[0]?.id ?? ''); newCloudKey.current = '';
    setNotice('');
    setTimeout(() => {
      composerInputRef.current?.focus();
    }, 0);
  }

  async function send(content: string, inputArtifacts: UserArtifact[] = []): Promise<boolean> {
    if (!content.trim() || executionMutationRef.current) return false;
    executionMutationRef.current = true;
    const sourceId = activeRef.current?.id;
    setRoutingBusy(true);
    try {
      if ((sourceId && shared.records[sourceId]) || executionTarget === 'cloud') {
        try {
          let snapshot = sourceId ? shared.snapshots[sourceId] : undefined;
          if (sourceId && !shared.records[sourceId]) { await showCloudSharing(sourceId); return false; }
          if (!sourceId) {
            if (!cloudProviderId || !cloudProviders.some(item => item.id === cloudProviderId)) throw new Error('请明确选择云端可用的模型');
            if (!newCloudKey.current) newCloudKey.current = crypto.randomUUID();
            snapshot = await shared.create(cloudProviderId, 'workspace_autonomous', newCloudKey.current);
            const created = snapshot.conversation; activeIdRef.current = created.id; activeRef.current = created; setActive(created);
            setConversations(items => [created, ...items.filter(item => item.id !== created.id)]); newCloudKey.current = '';
          }
          if (!snapshot || snapshot.state !== 'ready') throw new Error('本地会话和产物尚未同步完成，消息未发送');
          const id = snapshot.conversation.id;
          const signature = JSON.stringify({ content, artifactIds: inputArtifacts.map(item => item.id) });
          const attempt = sharedAttempt(id, signature);
          await shared.send(snapshot, content, inputArtifacts, attempt.key);
          clearSharedAttempt(id); setNotice('');
          void shared.synchronize(id).catch(error => setNotice(error instanceof Error ? error.message : '同步失败', 'error'));
          return true;
        } catch (error) { setNotice(error instanceof Error ? error.message : '云端发送失败', 'error'); return false; }
      }
      try {
        const state = await refreshExecutionState();
        setExecutionNodes(state.nodes); setExecutionTasks(state.tasks); setExecutionReadError('');
        if (activeRef.current?.id !== sourceId) throw new Error('会话已切换，消息未发送。');
        const barrier = conversationTaskBarrier(state.tasks, sourceId);
        if (barrier) { openTaskHandoff(barrier); throw new Error('会话与产物尚未完成交接，请先打开同步后的续接会话。'); }
        if (executionTarget === 'local') requireExecutionNode(state.nodes, selectedExecutionNodeId);
      } catch (cause) {
        setNotice(cause instanceof Error ? cause.message : '执行状态核验失败，消息未发送', 'error');
        return false;
      }
      if (active && runningConvosRef.current[active.id]) {
        if (inputArtifacts.length > 0) {
          setNotice('请等当前回合结束后再发送附件；已选择的文件会保留。', 'error');
          return false;
        }
        try {
          const item = await request<InboxInput>(`${API_V2}/agent/conversations/${encodeURIComponent(active.id)}/inbox`, {
            method: 'POST',
            body: JSON.stringify({ content }),
          });
          if (item.status === 'queued') {
            setQueuedInputs((prev) => ({ ...prev, [active.id]: [...(prev[active.id] ?? []), item] }));
            setNotice('消息已加入队列，当前任务结束后会自动开始。');
          } else if (item.turnId) {
            void observeTurn(item.turnId, active.id);
            void refreshConversation(active.id);
            setNotice(item.status === 'claimed' ? '消息已开始处理。' : inboxTurnStatusLabel(item.status));
          } else {
            setNotice(`消息状态：${item.status}`);
          }
          return true;
        } catch (error) {
          setNotice(error instanceof Error ? error.message : '加入消息队列失败', 'error');
          return false;
        }
      }

      setNotice('');
      try {
        let target = active;
        if (!target) {
          if (executionTarget !== 'local' && !providers.length) {
            setSettingsOpen(true);
            return false;
          }
          const created = await request<Conversation>('/conversations', {
            method: 'POST',
            body: JSON.stringify(newConversationInput()),
          });
          target = { ...created, messages: [] };
          activeIdRef.current = created.id;
          setConversations((items) => [created, ...items]);
          setActive(target);
        }
        const pending: Message = { id: `pending-${Date.now()}`, role: 'user', content, createdAt: new Date().toISOString() };
        if (executionTarget !== 'local') setActive({ ...target, messages: [...target.messages, pending] });
        if (executionTarget === 'local') {
          const node = requireExecutionNode(await getExecutionNodes(), selectedExecutionNodeId);
          const nodeProviderId = selectedNodeProviderId || node.catalog?.models[0]?.id;
          if (!nodeProviderId || !node.catalog?.models.some((model) => model.id === nodeProviderId)) throw new Error('所选电脑未上报此模型，请重新选择电脑模型。');
          const key = typeof crypto !== 'undefined' && 'randomUUID' in crypto ? crypto.randomUUID() : `${Date.now()}-${Math.random().toString(16).slice(2)}`;
          const submitted = await submitLocalAgentTask(target.id, node.id, content, key, inputArtifacts.map((artifact) => artifact.id), nodeProviderId);
          if (submitted.task.status !== 'queued' || submitted.task.nodeId !== node.id || !submitted.task.id) throw new Error('本地任务没有读回为指定设备上的排队状态。');
          setActiveCloudTaskId(submitted.task.id);
          setCloudTaskConversationId(target.id);
          setNotice(`任务已发给 ${node.name}；本地会话和完整记录会归档到云端任务。`);
          void monitorCloudTask(submitted.task.id, target.id, 'local');
          return true;
        }
        const receipt = await request<TurnReceipt>(`${API_V2}/agent/conversations/${target.id}/turns`, {
          method: 'POST',
          body: JSON.stringify({ content, ...(inputArtifacts.length ? { artifactIds: inputArtifacts.map((artifact) => artifact.id) } : {}) }),
        });
        if (receipt.status === 'queued') {
          setNotice('运行容量已满，消息已安全加入队列，空闲时会自动开始。');
          void refreshConversation(target.id);
        } else {
          if (receipt.turnId) void observeTurn(receipt.turnId, target.id);
          void refreshConversation(target.id);
        }
        return true;
      } catch (error) {
        if (activeRef.current?.id) await refreshConversation(activeRef.current.id);
        setNotice(error instanceof Error ? error.message : 'Agent 运行失败', 'error');
        return false;
      }
    } finally { executionMutationRef.current = false; setRoutingBusy(false); }
  }

  async function cancelTurn() {
    if (!active) return;
    if (shared.records[active.id]) {
      try { await request(`/shared/conversations/${encodeURIComponent(active.id)}/cancel`, { method: 'POST', body: '{}' }); await shared.synchronize(active.id); }
      catch (error) { setNotice(error instanceof Error ? error.message : '云端停止请求失败', 'error'); }
      return;
    }
    const taskToCancel = taskBarrier && !['reported_succeeded', 'needs_reconciliation'].includes(taskBarrier.status) ? taskBarrier.id : cloudTaskConversationId === active.id ? activeCloudTaskId : '';
    if (taskToCancel) {
      try {
        const receipt = await request<CloudExecutionTask>(`/tasks/${encodeURIComponent(taskToCancel)}/cancel`, { method: 'POST', body: '{}' });
        if (!receipt.cancelRequested && !['cancelled', 'completed', 'reported_failed', 'needs_reconciliation'].includes(receipt.status)) throw new Error('取消状态未从云端读回。');
        const state = await refreshExecutionState();
        setExecutionTasks(state.tasks); setExecutionNodes(state.nodes);
        setNotice(receipt.cancelRequested ? '停止请求已记录，等待执行设备确认。' : `任务状态：${receipt.status}`);
        if (['cancelled', 'completed', 'reported_failed', 'needs_reconciliation'].includes(receipt.status)) setActiveCloudTaskId('');
        return;
      } catch (error) {
        setNotice(error instanceof Error ? error.message : '无法取消云端任务', 'error');
        return;
      }
    }
    try {
      const receipt = await request<{ cancelledTurnId?: string; cancelledTurnStatus?: string; cancelledInboxCount: number; queuedInboxRemaining: number; executionPaused: boolean }>(`${API_V2}/agent/conversations/${encodeURIComponent(active.id)}/cancel`, {
        method: 'POST',
        body: JSON.stringify({ reason: 'user_requested' }),
      });
      if (!receipt.executionPaused || receipt.queuedInboxRemaining !== 0) {
        throw new Error('停止请求已提交，但会话或排队状态未完成读回，请刷新确认。');
      }
      await refreshConversation(active.id);
      setNotice('');
    } catch (error) {
      setNotice(error instanceof Error ? error.message : '无法停止会话', 'error');
    }
  }

  async function monitorCloudTask(taskId: string, conversationId: string, destination: 'cloud' | 'local' = 'cloud') {
    const deadline = Date.now() + 5 * 60 * 1000;
    while (Date.now() < deadline) {
      await new Promise((resolve) => window.setTimeout(resolve, 1200));
      try {
        const task = await request<CloudExecutionTask>(`/tasks/${encodeURIComponent(taskId)}`);
        if (task.id !== taskId) throw new Error('任务状态回读 ID 不匹配。');
        if (task.status === 'completed') {
          if (activeIdRef.current === conversationId) setNotice(`云端任务 ${taskId} 已完成并验证。`);
          setActiveCloudTaskId((current) => current === taskId ? '' : current);
          await refreshConversation(conversationId);
          return;
        }
        if (task.status === 'incomplete') {
          if (activeIdRef.current === conversationId) setNotice(`云端任务 ${taskId} 已安全暂停，尚未完成；检查点已保存，可以在会话中继续。`, 'info');
          setActiveCloudTaskId((current) => current === taskId ? '' : current);
          await refreshConversation(conversationId);
          return;
        }
        if (task.status === 'reported_succeeded' && destination === 'local') {
          if (activeIdRef.current === conversationId) setNotice('本地记录与产物已归档，请从侧边栏打开同步与交接，继承完整会话后继续。');
          const state = await refreshExecutionState();
          setExecutionTasks(state.tasks); setExecutionNodes(state.nodes);
          setActiveCloudTaskId((current) => current === taskId ? '' : current);
          return;
        }
        if (['reported_failed', 'needs_reconciliation', 'cancelled'].includes(task.status)) {
          const destinationName = destination === 'local' ? '本地任务' : '云端任务';
          if (activeIdRef.current === conversationId) setNotice(`${destinationName} ${taskId}：${task.status}${task.error ? ` · ${task.error}` : ''}`, task.status === 'cancelled' ? 'info' : 'error');
          setActiveCloudTaskId((current) => current === taskId ? '' : current);
          await refreshConversation(conversationId);
          return;
        }
        if (activeIdRef.current === conversationId) setNotice(`云端任务 ${taskId}：${task.status}`);
      } catch (error) {
        if (activeIdRef.current === conversationId) setNotice(error instanceof Error ? `读取云端任务失败：${error.message}` : '读取云端任务失败', 'error');
        return;
      }
    }
    if (activeIdRef.current === conversationId) setNotice(`云端任务 ${taskId} 仍在运行；任务记录仍保存在云端。`);
  }

  async function retryTurn(turnId: string, editedContent?: string): Promise<boolean> {
    const conversationId = activeRef.current?.id;
    if (!conversationId) return false;
    if (shared.records[conversationId]) {
      try {
        const signature = JSON.stringify(['retry', turnId, editedContent]);
        const attempt = sharedAttempt(conversationId, signature);
        await shared.operation(conversationId, { operation: 'retry', turnId, content: editedContent, revision: shared.snapshots[conversationId]?.revision }, attempt.key);
        clearSharedAttempt(conversationId); setNotice(''); return true;
      } catch (error) { setNotice(error instanceof Error ? error.message : '云端重试失败', 'error'); return false; }
    }
    const inputMessageId = turns.find((turn) => turn.id === turnId)?.inputMessageId;
    const prior = activeRef.current;
    if (editedContent !== undefined && prior && inputMessageId) {
      setActive({
        ...prior,
        messages: prior.messages.map((message) => message.id === inputMessageId ? { ...message, content: editedContent } : message),
      });
    }
    try {
      const receipt = await request<TurnReceipt>(`${API_V2}/agent/turns/${encodeURIComponent(turnId)}/retry`, {
        method: 'POST',
        body: JSON.stringify(editedContent === undefined ? {} : { content: editedContent }),
      });
      void observeTurn(receipt.turnId, receipt.conversationId);
      await refreshConversation(conversationId);
      setNotice('');
      return true;
    } catch (error) {
      await refreshConversation(conversationId);
      setNotice(error instanceof Error ? error.message : '重新开始任务失败', 'error');
      return false;
    }
  }

  async function reconcileTurn(turnId: string, outcome: 'no_effect_applied' | 'effect_applied' | 'still_unknown', note: string): Promise<boolean> {
    try {
      type ReconciliationResponse = { reconciliation: { turnId: string; decision: string; note: string }; turn: AgentTurn; history: { decision: string; note: string }[] };
      const conversationId = activeRef.current?.id;
      const response = conversationId && shared.records[conversationId]
        ? await shared.operation<ReconciliationResponse>(conversationId, { operation: 'reconcile', turnId, outcome, note }, crypto.randomUUID())
        : await request<ReconciliationResponse>(`${API_V2}/agent/turns/${encodeURIComponent(turnId)}/reconcile`, { method: 'POST', body: JSON.stringify({ outcome, note }) });
      const expected = outcome === 'no_effect_applied'
        ? { recoveryClass: 'safe_to_retry', status: 'interrupted' }
        : outcome === 'effect_applied'
          ? { recoveryClass: 'external_effect_confirmed', status: 'interrupted' }
          : { recoveryClass: 'unknown_external_effect', status: 'needs_reconciliation' };
      if (response.turn.id !== turnId || response.turn.status !== expected.status || response.turn.recoveryClass !== expected.recoveryClass || response.reconciliation.turnId !== turnId || response.reconciliation.decision !== outcome || !response.history.some((item) => item.decision === outcome && item.note === note.trim())) {
        throw new Error('副作用核查结果没有从云端持久记录读回。');
      }
      await refreshConversation(response.turn.conversationId);
      setNotice(outcome === 'no_effect_applied'
        ? '已记录“本轮没有外部副作用”；现在可以显式重试原任务。'
        : outcome === 'effect_applied'
          ? '已记录“副作用确认已发生”；原任务不可重放，可以继续发送新的后续指令。'
          : '仍无法确认副作用；会话继续锁定，不会自动重试。', 'info');
      return true;
    } catch (error) {
      setNotice(error instanceof Error ? error.message : '保存副作用核查结果失败', 'error');
      return false;
    }
  }

  async function forkTurn(turnId: string): Promise<boolean> {
    try {
      const conversationId = activeRef.current?.id;
      const created = conversationId && shared.records[conversationId]
        ? await shared.operation<ConversationDetail>(conversationId, { operation: 'fork', turnId }, crypto.randomUUID())
        : await request<ConversationDetail>(`${API_V2}/agent/turns/${encodeURIComponent(turnId)}/fork`, { method: 'POST' });
      const readback = await request<ConversationDetail>(`/conversations/${encodeURIComponent(created.id)}`);
      if (readback.id !== created.id || !readback.parentConversationId || !readback.branchFromMessageId || !readback.messages.length || readback.messages[readback.messages.length - 1].role !== 'assistant') {
        throw new Error('分支会话读回与源回答不一致');
      }
      const conversationsReadback = await request<Conversation[]>('/conversations');
      if (!conversationsReadback.some((item) => item.id === readback.id && item.parentConversationId === readback.parentConversationId && item.branchFromMessageId === readback.branchFromMessageId)) {
        throw new Error('会话列表尚未读到新分支');
      }
      setConversations(conversationsReadback);
      await openConversation(readback.id, Boolean(conversationId && shared.records[conversationId]));
      setNotice('');
      return true;
    } catch (error) {
      setNotice(error instanceof Error ? error.message : '创建会话分支失败', 'error');
      return false;
    }
  }

  const isCurrentSending = active ? activeSharedSnapshot?.state === 'running' || !!runningConvos[active.id] || (activeCloudTaskId !== '' && cloudTaskConversationId === active.id) || !!(taskBarrier && !['reported_succeeded', 'needs_reconciliation'].includes(taskBarrier.status)) : false;
  const currentTurn = active ? turns.find((turn) => turn.id === runningConvos[active.id]?.turnId || (activeSharedRecord && ['running','awaiting_approval','cancelling'].includes(turn.status))) : undefined;
  const currentTrace = active ? (runningConvos[active.id]?.trace ?? trace) : [];
  const backgroundRunningCount = useMemo(() => {
    return Object.keys(runningConvos).filter((id) => id !== active?.id).length;
  }, [runningConvos, active?.id]);

  if (loading) return <Splash />;
  return (
    <main
      className={`app-shell${sidebarCollapsed ? ' sidebar-collapsed' : ''}${sidebarResizing ? ' sidebar-resizing' : ''}`}
      style={{ '--sidebar-width': `${sidebarWidth}px` } as CSSProperties}
    >
      <div className="window-titlebar" inert={mobileViewport && !sidebarCollapsed}>
        <button
          type="button"
          className="sidebar-toggle-button"
          onClick={toggleSidebar}
          aria-label={sidebarCollapsed ? '展开侧边栏' : '收起侧边栏'}
          aria-expanded={!sidebarCollapsed}
          aria-controls="app-sidebar"
          title={sidebarCollapsed ? '展开侧边栏' : '收起侧边栏'}
        >
          {sidebarCollapsed ? <PanelLeftOpen size={17} strokeWidth={1.8} aria-hidden="true" /> : <PanelLeftClose size={17} strokeWidth={1.8} aria-hidden="true" />}
        </button>
        <WebAppControls />
 {!onLogout && <DeviceAccount/>}
 {onLogout && <button type="button" className="sidebar-toggle-button" disabled={logoutBusy} onClick={() => void logout()} title="退出登录" aria-label="退出登录"><LogOut size={17} aria-hidden="true" /></button>}
      </div>
      {sharingConversation && <ShareConversationDialog title={sharingConversation.title} providers={cloudProviders} onClose={() => setSharingConversation(null)} onPublish={async providerId => {
        const id = sharingConversation.id; setRoutingBusy(true);
        try { const saved = await shared.publish(id, providerId); await openConversation(id, true); setActive(saved.conversation); setExecutionTarget('cloud'); }
        finally { setRoutingBusy(false); }
      }} />}
      {mobileViewport && !sidebarCollapsed && <div className="mobile-sidebar-backdrop" onClick={() => setSidebarCollapsed(true)} aria-hidden="true" />}
      <Sidebar
        executionLocation={<ExecutionLocation target={taskBarrier ? (taskBarrier.payload?.sourceConversationId ? 'local' : 'cloud') : activeSharedRecord ? 'cloud' : executionTarget} nodeId={taskBarrier?.payload?.sourceConversationId ? taskBarrier.nodeId : selectedExecutionNodeId} nodes={executionNodes} barrier={taskBarrier} error={executionReadError} busy={routingBusy} onChange={(target, nodeId) => void changeExecutionTarget(target, nodeId)} onDevices={() => { if (mobileViewport) setSidebarCollapsed(true); setExecutionNodesOpen(true); }} onTasks={() => openTaskHandoff()} />}
        collapsed={sidebarCollapsed}
        mobileNavigation={mobileViewport}
        onCloseMobile={() => setSidebarCollapsed(true)}
        conversations={conversations}
        projects={projects}
        activeId={active?.id}
        runningConvos={runningConvos}
        isProjectPluginEnabled={isProjectPluginEnabled}
        onNew={() => { if (mobileViewport) setSidebarCollapsed(true); newConversation(); }}
        onNewInProject={(id) => { if (mobileViewport) setSidebarCollapsed(true); void handleNewInProject(id); }}
        onOpen={(id) => { if (mobileViewport) setSidebarCollapsed(true); void openConversation(id).catch((error) => setNotice(error instanceof Error ? error.message : '打开会话失败', 'error')); }}
        onPlugins={() => { if (mobileViewport) setSidebarCollapsed(true); setPluginsOpen('all'); }}
        onSettings={() => { if (mobileViewport) setSidebarCollapsed(true); setSettingsOpen(true); }}
        onCreateProject={() => { if (mobileViewport) setSidebarCollapsed(true); setEditingProject(null); }}
        onEditProject={(proj) => { if (mobileViewport) setSidebarCollapsed(true); setEditingProject(proj); }}
        onMoveConversation={handleMoveConversation}
        onShareConversation={(id) => { void showCloudSharing(id); }}
        sharedConversationIds={Object.keys(shared.records)}
        onDeleteConversation={(id) => { if (mobileViewport) setSidebarCollapsed(true); requestConversationDeletion(id); }}
        hasRecentlyDeleted={hasRecoverableConversations}
        onOpenRecentlyDeleted={() => { if (mobileViewport) setSidebarCollapsed(true); setRecentlyDeletedOpen(true); }}
      />
      {!sidebarCollapsed && (
        <div
          className="sidebar-resize-handle"
          role="separator"
          aria-label="调整侧边栏宽度"
          aria-orientation="vertical"
          aria-valuemin={SIDEBAR_MIN_WIDTH}
          aria-valuemax={getSidebarMaxWidth()}
          aria-valuenow={Math.round(sidebarWidth)}
          aria-controls="app-sidebar"
          tabIndex={0}
          onPointerDown={onSidebarResizePointerDown}
          onPointerMove={onSidebarResizePointerMove}
          onPointerUp={finishSidebarResize}
          onPointerCancel={finishSidebarResize}
          onLostPointerCapture={() => {
            sidebarResizeRef.current = null;
            setSidebarResizing(false);
          }}
          onKeyDown={onSidebarResizeKeyDown}
        />
      )}
      <section className="workspace" inert={mobileViewport && !sidebarCollapsed}>
        <header className="workspace-header">
          {!active ? (
            <div className="header-title-static">
              <h1 className="header-title-text">新对话</h1>
            </div>
          ) : editingTitle ? (
            <div className="header-title-edit-container">
              <form
                className="header-title-edit-form"
                onSubmit={(e) => {
                  e.preventDefault();
                  void handleSaveTitle(titleDraft);
                }}
              >
                <input
                  ref={titleInputRef}
                  type="text"
                  className="header-title-inline-input"
                  value={titleDraft}
                  onChange={(e) => setTitleDraft(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Escape') {
                      e.preventDefault();
                      isCancellingTitleRef.current = true;
                      setEditingTitle(false);
                    }
                  }}
                  onBlur={() => {
                    if (!isCancellingTitleRef.current) {
                      void handleSaveTitle(titleDraft);
                    }
                  }}
                  placeholder="输入标题"
                  maxLength={50}
                  autoFocus
                />
                <button
                  type="submit"
                  className="header-title-btn-confirm"
                  onMouseDown={(e) => e.preventDefault()}
                  title="确认保存 (Enter)"
                  aria-label="确认保存标题"
                >
                  <Check size={13} strokeWidth={2.5} />
                </button>
                <button
                  type="button"
                  className="header-title-btn-cancel"
                  onMouseDown={(e) => {
                    e.preventDefault();
                    isCancellingTitleRef.current = true;
                  }}
                  onClick={() => {
                    isCancellingTitleRef.current = true;
                    setEditingTitle(false);
                  }}
                  title="取消 (Esc)"
                  aria-label="取消编辑"
                >
                  <X size={13} strokeWidth={2.5} />
                </button>
              </form>
            </div>
          ) : (
            <div className="header-title-display-container">
              <div className="header-title-main-row">
                <div
                  className="header-title-interactive-block"
                  onClick={() => {
                    setTitleDraft(cleanTitleString(active.title) || '新对话');
                    setEditingTitle(true);
                  }}
                  title="点击修改会话标题"
                  role="button"
                  tabIndex={0}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' || e.key === ' ') {
                      setTitleDraft(cleanTitleString(active.title) || '新对话');
                      setEditingTitle(true);
                    }
                  }}
                >
                  <h1 className="header-title-text">{cleanTitleString(active.title) || '新对话'}</h1>
                  <span className="header-title-hover-icon" aria-hidden="true" title="点击修改标题">
                    <Pencil size={12} strokeWidth={2} />
                  </span>
                </div>
                {isProjectPluginEnabled && (
                  <div className="header-project-dropdown" style={{ position: 'relative', display: 'inline-flex', alignItems: 'center' }}>
                    {activeProject ? (
                      <button
                        type="button"
                        className="project-header-badge"
                        onClick={() => setHeaderProjectMenuOpen((prev) => !prev)}
                        title="点击选择归属项目或配置"
                      >
                        <Folder size={12} />
                        <span>{activeProject.name}</span>
                        {activeProject.instructionsEnabled && (
                          <span
                            title="已开启共享上下文设定"
                            style={{
                              width: 5,
                              height: 5,
                              borderRadius: '50%',
                              background: '#10b981',
                              display: 'inline-block',
                              marginLeft: 2,
                            }}
                          />
                        )}
                        <ChevronDown size={11} strokeWidth={2} style={{ opacity: 0.6 }} />
                      </button>
                    ) : (
                      <button
                        type="button"
                        className="project-header-badge unassigned"
                        onClick={() => setHeaderProjectMenuOpen((prev) => !prev)}
                        title="点击选择归属项目"
                      >
                        <Folder size={12} />
                        <span>未分配项目</span>
                        <ChevronDown size={11} strokeWidth={2} style={{ opacity: 0.6 }} />
                      </button>
                    )}

                    {headerProjectMenuOpen && (
                      <div
                        className="sidebar-popover-menu"
                        style={{ top: '100%', left: 0, right: 'auto', marginTop: 4, minWidth: 170 }}
                        onClick={(e) => e.stopPropagation()}
                      >
                        {projects.length > 0 ? (
                          projects.map((p) => {
                            const isSelected = active.projectId === p.id;
                            return (
                              <button
                                key={p.id}
                                type="button"
                                className={`sidebar-popover-item${isSelected ? ' active' : ''}`}
                                onClick={() => {
                                  if (!isSelected) handleMoveConversation(active.id, p.id);
                                  setHeaderProjectMenuOpen(false);
                                }}
                              >
                                <Folder size={13} />
                                <span style={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{p.name}</span>
                                {isSelected && <Check size={12} strokeWidth={2.2} />}
                              </button>
                            );
                          })
                        ) : (
                          <div className="sidebar-popover-empty">暂无可用项目</div>
                        )}
                        <div className="sidebar-popover-divider" />
                        {activeProject && (
                          <>
                            <button
                              type="button"
                              className="sidebar-popover-item"
                              onClick={() => {
                                setEditingProject(activeProject);
                                setHeaderProjectMenuOpen(false);
                              }}
                            >
                              <SettingsIcon size={13} />
                              <span>项目配置...</span>
                            </button>
                            <button
                              type="button"
                              className="sidebar-popover-item danger"
                              onClick={() => {
                                handleMoveConversation(active.id, '');
                                setHeaderProjectMenuOpen(false);
                              }}
                            >
                              <LogOut size={13} />
                              <span>移出项目</span>
                            </button>
                            <div className="sidebar-popover-divider" />
                          </>
                        )}
                        <button
                          type="button"
                          className="sidebar-popover-item"
                          onClick={() => {
                            setEditingProject(null);
                            setHeaderProjectMenuOpen(false);
                          }}
                        >
                          <FolderPlus size={13} />
                          <span>新建项目</span>
                        </button>
                      </div>
                    )}
                  </div>
                )}
              </div>
            </div>
          )}
          <div className="header-actions">
            <button type="button" className="icon-button" aria-label="打开工具可观测性" title="工具可观测性" onClick={() => setObservabilityOpen(true)}>
              <Activity size={16} strokeWidth={1.75} aria-hidden="true" />
            </button>
            {isCurrentSending ? (
              <span className="status-pill active" aria-live="polite">
                <i className="status-dot" aria-hidden="true" />
                <span>{currentTurn?.status === 'awaiting_approval' ? '等待授权' : '任务运行中'}</span>
              </span>
            ) : backgroundRunningCount > 0 ? (
              <span className="status-pill background" aria-live="polite" title="后台任务运行中">
                <i className="status-dot" aria-hidden="true" />
                <span>后台 {backgroundRunningCount} 个任务运行中</span>
              </span>
            ) : (
              <span className="status-pill" aria-live="polite">
                <i className="status-dot" aria-hidden="true" />
                <span>{activeSharedRecord ? sharedStateShortLabel(activeSharedSnapshot?.state || activeSharedRecord.state) : '就绪'}</span>
              </span>
            )}
          </div>
        </header>
        {shared.directoryError && !activeSharedRecord && <div className="shared-conversation-status" role="alert"><span>云端会话目录读取失败：{shared.directoryError}</span><button type="button" onClick={() => void shared.refreshIndex().catch(error => setNotice(error instanceof Error ? error.message : '连接失败', 'error'))}>重试</button></div>}
        {activeSharedRecord && <div className="shared-conversation-status" role="status" aria-live="polite">
          <span>{sharedStateLabel(activeSharedSnapshot?.state ?? activeSharedRecord.state)}</span>
          {activeSharedSnapshot?.error && <span>{activeSharedSnapshot.error}</span>}
          <button type="button" onClick={() => void shared.synchronize(activeSharedRecord.conversationId).catch(error => setNotice(error instanceof Error ? error.message : '同步失败', 'error'))}>重新同步</button>
          {!!activeSharedSnapshot?.files.length && <details><summary>共享产物 · {activeSharedSnapshot.files.length}</summary><ul>{activeSharedSnapshot.files.map(file => <li key={file.path}><a href={`${API}/shared/conversations/${encodeURIComponent(activeSharedRecord.conversationId)}/files/${encodeURIComponent(file.artifactId)}`} download>{file.path}</a></li>)}</ul></details>}
        </div>}
        <div className="workspace-grid">
          <Chat
            composerInputRef={composerInputRef}
            active={active}
            providers={activeSharedRecord || executionTarget === 'cloud' ? cloudProviders : providers}
            selectedProviderId={activeSharedRecord ? active?.providerId ?? '' : executionTarget === 'cloud' ? cloudProviderId : selectedProviderId}
            onSelectProvider={(id) => {
              if (activeSharedSnapshot) {
                void shared.settings(activeSharedSnapshot, { providerId: id }).catch(error => setNotice(error instanceof Error ? error.message : '云端模型修改失败', 'error')); return;
              }
              if (executionTarget === 'cloud') { setCloudProviderId(id); return; }
              setSelectedProviderId(id);
              if (active) {
                setActive((prev) => prev ? { ...prev, providerId: id } : null);
                setConversations((items) => items.map((c) => c.id === active.id ? { ...c, providerId: id } : c));
              }
            }}
            sending={isCurrentSending}
            notice={notice}
            noticeTone={noticeTone}
            trace={trace}
            liveTrace={currentTrace}
            turns={turns}
            onPermissionProfileChange={async (profile) => {
              try {
                if (activeSharedSnapshot) {
                  const saved = await shared.settings(activeSharedSnapshot, { profile });
                  if (saved.conversation.permissionProfile !== profile) throw new Error('云端权限未能读回');
                  setActive(saved.conversation); return true;
                }
                if (executionTarget === 'cloud' && !active) {
                  if (!cloudProviderId) throw new Error('请先选择云端模型');
                  const saved = await shared.create(cloudProviderId, profile, crypto.randomUUID());
                  activeIdRef.current = saved.conversation.id; setActive(saved.conversation); return true;
                }
                if (active) {
                  const saved = await updateConversationPermissionProfile<ConversationDetail>(active.id, profile);
                  if (saved.id !== active.id || saved.permissionProfile !== profile) {
                    throw new Error('会话权限读回与所选档位不一致');
                  }
                  setActive(saved);
                  setConversations((items) => items.map((item) => item.id === saved.id ? { ...item, permissionProfile: saved.permissionProfile } : item));
                  setNotice('会话权限已保存；降低权限时，当前任务会收到停止请求。');
                  return true;
                }

                const created = await request<Conversation>('/conversations', {
                  method: 'POST',
                  body: JSON.stringify(newConversationInput(undefined, profile)),
                });
                if (created.permissionProfile !== profile) {
                  throw new Error('新会话权限读回与所选档位不一致');
                }
                activeIdRef.current = created.id;
                setActive({ ...created, messages: [] });
                setConversations((items) => [created, ...items.filter((item) => item.id !== created.id)]);
                setTrace([]);
                setTurns([]);
                setNotice('新会话权限已保存，首条消息将使用此权限。');
                return true;
              } catch (error) {
                setNotice(error instanceof Error ? error.message : '会话权限保存失败', 'error');
                return false;
              }
            }}
            queuedInputs={active ? queuedInputs[active.id] ?? [] : []}
            unifiedPlugins={unifiedPlugins}
            onNotice={setNotice}
            onSend={send}
            executionTarget={activeSharedRecord ? 'cloud' : executionTarget}
            routingBusy={routingBusy}
            sharedConversation={Boolean(activeSharedRecord)}
            synchronizationBlocked={sharedBlocked}
            executionNodes={executionNodes}
            selectedExecutionNodeId={selectedExecutionNodeId}
            selectedNodeProviderId={selectedNodeProvider?.id??''}
            onNodeProviderChange={setSelectedNodeProviderId}
            onCancel={cancelTurn}
            onRetry={retryTurn}
            onReconcileTurn={reconcileTurn}
            onFork={forkTurn}
            onConfigure={() => setSettingsOpen(true)}
            onOpenPlugins={(type) => setPluginsOpen(type || 'all')}
          />
        </div>
      </section>

      {settingsOpen && (
        <Settings
          providers={providers}
          onClose={() => setSettingsOpen(false)}
          onSaved={(next) => {
            setProviders((items) =>
              items.some((item) => item.id === next.id)
                ? items.map((item) => (item.id === next.id ? next : item))
                : [next, ...items]
            );
            setNotice('模型服务已保存');
          }}
          onDeleted={(providerId) => {
            setProviders((items) => items.filter((item) => item.id !== providerId));
            setNotice('模型已停用并删除');
          }}
        />
      )}

      {observabilityOpen && <ObservabilityModal onClose={() => setObservabilityOpen(false)} />}
      {cloudTasksOpen && <CloudTaskCenter focusedTaskId={focusedTaskId} onClose={() => setCloudTasksOpen(false)} onOpenConversation={(id) => {
        setCloudTasksOpen(false);
        void (async () => {
          try {
            const latest = await request<Conversation[]>('/conversations');
            setConversations(latest);
            if (mobileViewport) setSidebarCollapsed(true);
            await openConversation(id);
            const state = await refreshExecutionState();
            setExecutionTasks(state.tasks); setExecutionNodes(state.nodes);
            setExecutionTarget('cloud'); setSelectedExecutionNodeId('');
            const continuedTask = conversationTaskBarrier(state.tasks, id);
            if (continuedTask && !['reported_succeeded', 'needs_reconciliation'].includes(continuedTask.status)) {
              setActiveCloudTaskId(continuedTask.id); setCloudTaskConversationId(id);
              void monitorCloudTask(continuedTask.id, id);
            }
          } catch (cause) {
            setNotice(cause instanceof Error ? `打开云端续接会话失败：${cause.message}` : '打开云端续接会话失败', 'error');
          }
        })();
      }} />}
      {executionNodesOpen && <ExecutionNodesModal onClose={() => setExecutionNodesOpen(false)} />}

      {pluginsOpen && (
        <UnifiedPluginCenter
          initialType={pluginsOpen || 'all'}
          onClose={() => {
            setPluginsOpen(false);
            void refreshPlugins();
          }}
          onPluginsChanged={refreshPlugins}
        />
      )}

      {recentlyDeletedOpen && (
        <RecentlyDeletedModal
          onClose={() => setRecentlyDeletedOpen(false)}
          onRecoveryItemsChange={setRecoverableConversations}
          onRestored={(item, readback) => {
            setConversations(readback);
            setNotice(`「${cleanTitleString(item.title) || '新对话'}」已恢复到对话栏。`);
          }}
        />
      )}

      {editingProject !== undefined && (
        <ProjectModal
          project={editingProject}
          onClose={() => setEditingProject(undefined)}
          onSaved={(savedProj) => {
            setProjects((items) =>
              items.some((p) => p.id === savedProj.id)
                ? items.map((p) => (p.id === savedProj.id ? savedProj : p))
                : [savedProj, ...items]
            );
            setNotice(editingProject ? '项目设置已保存' : '项目已创建');
          }}
          onDeleted={(deletedId) => {
            setProjects((items) => items.filter((p) => p.id !== deletedId));
            setConversations((items) =>
              items.map((c) => (c.projectId === deletedId ? { ...c, projectId: undefined } : c))
            );
            if (active?.projectId === deletedId) {
              setActive((prev) => (prev ? { ...prev, projectId: undefined } : prev));
            }
            setNotice('项目已删除，其下对话已移至普通列表');
          }}
        />
      )}

      {deleteTarget && (
        <div
          className="modal-backdrop delete-conversation-backdrop"
          role="presentation"
          onMouseDown={(event) => {
            if (event.target === event.currentTarget && !deletingConversation) setDeleteTarget(null);
          }}
        >
          <section
            className="delete-conversation-dialog"
            role="alertdialog"
            aria-modal="true"
            aria-labelledby="delete-conversation-title"
            aria-describedby="delete-conversation-description"
          >
            <div className="delete-conversation-icon" aria-hidden="true"><Trash2 size={18} strokeWidth={1.8} /></div>
            <h2 id="delete-conversation-title">删除对话？</h2>
            <p id="delete-conversation-description">
              「{cleanTitleString(deleteTarget.title) || '新对话'}」将从对话栏移除。删除后 24 小时内可以找回，超过期限后将无法恢复。
            </p>
            <label className="delete-conversation-reminder">
              <input
                type="checkbox"
                checked={skipDeleteConfirmationToday}
                disabled={deletingConversation}
                onChange={(event) => setSkipDeleteConfirmationToday(event.target.checked)}
              />
              <span>今天不再询问</span>
            </label>
            <div className="delete-conversation-actions">
              <button type="button" className="delete-conversation-cancel" disabled={deletingConversation} autoFocus onClick={() => setDeleteTarget(null)}>
                取消
              </button>
              <button type="button" className="delete-conversation-confirm" disabled={deletingConversation} onClick={() => void performConversationDeletion(deleteTarget, skipDeleteConfirmationToday)}>
                {deletingConversation ? '正在删除…' : '删除对话'}
              </button>
            </div>
          </section>
        </div>
      )}
    </main>
  );
}

function waitForTurn(turnId: string, onEvent: (event: TraceEvent) => void, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const source = new EventSource(`${API_V2}/agent/turns/${encodeURIComponent(turnId)}/events`);
    signal?.addEventListener(
      'abort',
      () => {
        source.close();
        resolve();
      },
      { once: true }
    );
    source.onmessage = (message) => {
      try {
        const event = JSON.parse(message.data) as TraceEvent;
        onEvent(event);
        if (
		  event.kind === 'turn.completed' ||
		  event.kind === 'turn.incomplete' ||
		  event.kind === 'turn.failed' ||
          event.kind === 'turn.cancelled' ||
          event.kind === 'turn.interrupted'
        ) {
          source.close();
          resolve();
        }
      } catch (error) {
        source.close();
        reject(error);
      }
    };
    source.onerror = () => {
      if (source.readyState === EventSource.CLOSED) reject(new Error('任务完成前事件流意外关闭。'));
    };
  });
}

function Splash() {
  return (
    <div className="splash">
      <div className="brand-mark">O</div>
      <span>正在启动插件运行时…</span>
    </div>
  );
}

function deduplicateNewChats(list: Conversation[]): Conversation[] {
  const seen = new Set<string>();
  const result: Conversation[] = [];
  for (const item of list) {
    if (!item?.id || seen.has(item.id)) continue;
    seen.add(item.id);
    result.push(item);
  }
  return result;
}

function Sidebar({
  executionLocation,
  collapsed,
  mobileNavigation,
  onCloseMobile,
  conversations,
  projects,
  activeId,
  runningConvos,
  isProjectPluginEnabled,
  onNew,
  onNewInProject,
  onOpen,
  onPlugins,
  onSettings,
  onCreateProject,
  onEditProject,
  onMoveConversation,
  onDeleteConversation,
  onShareConversation,
  sharedConversationIds,
  hasRecentlyDeleted,
  onOpenRecentlyDeleted,
}: {
  executionLocation: ReactNode;
  collapsed: boolean;
  mobileNavigation: boolean;
  onCloseMobile: () => void;
  runningConvos?: Record<string, unknown>;
  conversations: Conversation[];
  projects: Project[];
  activeId?: string;
  isProjectPluginEnabled: boolean;
  onNew: () => void;
  onNewInProject: (projectId: string) => void;
  onOpen: (id: string) => void;
  onPlugins: () => void;
  onSettings: () => void;
  onCreateProject: () => void;
  onEditProject: (project: Project) => void;
  onMoveConversation: (conversationId: string, projectId: string) => void;
  onDeleteConversation: (conversationId: string) => void;
  onShareConversation: (conversationId: string) => void;
  sharedConversationIds: string[];
  hasRecentlyDeleted: boolean;
  onOpenRecentlyDeleted: () => void;
}) {
  const [collapsedProjects, setCollapsedProjects] = useState<Record<string, boolean>>({});
  const [popoverConvoId, setPopoverConvoId] = useState<string | null>(null);

  useEffect(() => {
    if (!popoverConvoId) return;
    function handleOutside(e: MouseEvent) {
      const target = e.target as HTMLElement;
      if (!target.closest('.sidebar-popover-menu') && !target.closest('.sidebar-convo-action-btn')) {
        setPopoverConvoId(null);
      }
    }
    window.addEventListener('click', handleOutside);
    return () => window.removeEventListener('click', handleOutside);
  }, [popoverConvoId]);

  const toggleProjectCollapse = (projectId: string) => {
    setCollapsedProjects((prev) => ({
      ...prev,
      [projectId]: !prev[projectId],
    }));
  };

  const unassignedConversations = useMemo(() => {
    const raw = isProjectPluginEnabled ? conversations.filter((item) => !item.projectId) : conversations;
    return deduplicateNewChats(raw);
  }, [conversations, isProjectPluginEnabled]);

  return (
    <aside className="sidebar" id="app-sidebar" inert={collapsed} aria-hidden={collapsed} role={mobileNavigation ? 'dialog' : undefined} aria-modal={mobileNavigation || undefined} aria-label={mobileNavigation ? '会话与设置' : undefined} tabIndex={mobileNavigation ? -1 : undefined}>
      {mobileNavigation && <button type="button" className="mobile-sidebar-close" onClick={onCloseMobile} aria-label="关闭侧边栏"><X size={20} aria-hidden="true" /></button>}
      {executionLocation}
      <div className="brand">
        <div className="brand-mark">
          <Sparkles size={13} strokeWidth={2.2} />
        </div>
        <span className="brand-name">O Agent</span>
        <span className="brand-badge">0.2</span>
      </div>
      <button
        type="button"
        className={`new-button${!activeId ? ' active' : ''}`}
        onClick={onNew}
        aria-label="新建对话"
      >
        <Plus size={16} strokeWidth={2} aria-hidden="true" />
        <span className="new-button-label">新对话</span>
        <kbd aria-hidden="true">⌘ N</kbd>
      </button>

      <div className="sidebar-scroll-area">
        {/* 项目文件夹区域（置于对话栏上方，以“项目”命名） */}
        {isProjectPluginEnabled && (
          <section className="sidebar-section" aria-label="项目列表">
            <div className="sidebar-section-header">
              <span className="sidebar-section-title">项目</span>
              <button
                type="button"
                className="sidebar-section-action"
                onClick={onCreateProject}
                title="新建项目文件夹"
                aria-label="新建项目"
              >
                <Plus size={13} strokeWidth={2} />
              </button>
            </div>

            {projects.length === 0 ? (
              <button
                type="button"
                className="sidebar-project-empty-btn"
                onClick={onCreateProject}
                title="点击创建第一个项目文件夹"
              >
                <FolderPlus size={13} />
                <span>新建项目文件夹</span>
              </button>
            ) : (
              projects.map((proj) => {
                const isCollapsed = Boolean(collapsedProjects[proj.id]);
                const projConvos = deduplicateNewChats(conversations.filter((c) => c.projectId === proj.id));

                return (
                  <div key={proj.id} className="sidebar-project-item">
                    <div
                      className="sidebar-project-header"
                      onClick={() => toggleProjectCollapse(proj.id)}
                      title={`${proj.name}${proj.workdir ? ` (${proj.workdir})` : ''}`}
                    >
                      <span className={`sidebar-project-chevron${!isCollapsed ? ' expanded' : ''}`}>
                        <ChevronRight size={12} strokeWidth={2.2} />
                      </span>
                      <span className="sidebar-project-icon">
                        <Folder size={14} />
                      </span>
                      <span className="sidebar-project-name">{proj.name}</span>
                      <span className="sidebar-project-count" title={`${projConvos.length} 个对话`}>
                        {projConvos.length}
                      </span>

                      <div className="sidebar-project-actions" onClick={(e) => e.stopPropagation()}>
                        <button
                          type="button"
                          className="sidebar-project-action-btn"
                          onClick={() => {
                            setCollapsedProjects((prev) => ({ ...prev, [proj.id]: false }));
                            onNewInProject(proj.id);
                          }}
                          title="在该项目新建对话"
                          aria-label="新建对话"
                        >
                          <Plus size={13} strokeWidth={2} />
                        </button>
                        <button
                          type="button"
                          className="sidebar-project-action-btn"
                          onClick={() => onEditProject(proj)}
                          title="项目设置与共享设定"
                          aria-label="项目设置"
                        >
                          <SettingsIcon size={12} strokeWidth={2} />
                        </button>
                      </div>
                    </div>

                    {!isCollapsed && (
                      <div className="sidebar-project-children">
                        {projConvos.length === 0 ? (
                          <div
                            className="sidebar-project-empty-hint"
                            onClick={() => onNewInProject(proj.id)}
                          >
                            暂无对话，点击 + 开始
                          </div>
                        ) : (
                          projConvos.map((item) => {
                            const displayTitle = cleanTitleString(item.title) || '新对话';
                            const isMenuOpen = popoverConvoId === item.id;

                            return (
                              <div
                                key={item.id}
                                className={`sidebar-convo-row${item.id === activeId ? ' active' : ''}`}
                              >
                                <button
                                  type="button"
                                  className="sidebar-convo-btn"
                                  onClick={() => onOpen(item.id)}
                                  title={displayTitle}
                                >
                                  <span className="sidebar-convo-title">{displayTitle}</span>
                                  {!!runningConvos?.[item.id] && <span className="sidebar-running-dot" title="任务运行中" />}
                                </button>

                                <div className="sidebar-convo-tools">
                                  <button
                                    type="button"
                                    className="sidebar-convo-action-btn"
                                    onClick={(e) => {
                                      e.stopPropagation();
                                      setPopoverConvoId(isMenuOpen ? null : item.id);
                                    }}
                                    title="更多对话操作"
                                    aria-label="更多对话操作"
                                  >
                                    <MoreHorizontal size={13} />
                                  </button>
                                </div>

                                {isMenuOpen && (
                                  <div className="sidebar-popover-menu" onClick={(e) => e.stopPropagation()}>
                                    {isProjectPluginEnabled && projects.map((p) => {
                                      const isSelected = item.projectId === p.id;
                                      return (
                                        <button
                                          key={p.id}
                                          type="button"
                                          className={`sidebar-popover-item${isSelected ? ' active' : ''}`}
                                          onClick={() => {
                                            if (!isSelected) {
                                              onMoveConversation(item.id, p.id);
                                            }
                                            setPopoverConvoId(null);
                                          }}
                                        >
                                          <Folder size={13} />
                                          <span style={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{p.name}</span>
                                          {isSelected && <Check size={12} strokeWidth={2.2} />}
                                        </button>
                                      );
                                    })}
                                    {isProjectPluginEnabled && (
                                      <>
                                        <div className="sidebar-popover-divider" />
                                        {!sharedConversationIds.includes(item.id) && <button type="button" className="sidebar-popover-item" onClick={() => { onShareConversation(item.id); setPopoverConvoId(null); }}>在云端继续</button>}
                                    <button
                                          type="button"
                                          className="sidebar-popover-item"
                                          onClick={() => {
                                            onMoveConversation(item.id, '');
                                            setPopoverConvoId(null);
                                          }}
                                        >
                                          <LogOut size={13} />
                                          <span>移出项目</span>
                                        </button>
                                        <button
                                          type="button"
                                          className="sidebar-popover-item"
                                          onClick={() => {
                                            onCreateProject();
                                            setPopoverConvoId(null);
                                          }}
                                        >
                                          <FolderPlus size={13} />
                                          <span>新建项目</span>
                                        </button>
                                      </>
                                    )}
                                    <div className="sidebar-popover-divider" />
                                    <button
                                      type="button"
                                      className="sidebar-popover-item danger"
                                      onClick={() => {
                                        onDeleteConversation(item.id);
                                        setPopoverConvoId(null);
                                      }}
                                    >
                                      <Trash2 size={13} />
                                      <span>删除对话</span>
                                    </button>
                                  </div>
                                )}
                              </div>
                            );
                          })
                        )}
                      </div>
                    )}
                  </div>
                );
              })
            )}
          </section>
        )}

        {/* 对话列表区域 */}
        <nav className="sidebar-section" aria-label="对话列表">
          <div className="sidebar-section-header">
            <span className="sidebar-section-title">对话</span>
          </div>
          {unassignedConversations.length === 0 ? (
            <div className="empty-nav">
              还没有对话。<br />
              从一个目标开始。
            </div>
          ) : (
            unassignedConversations.map((item) => {
              const displayTitle = cleanTitleString(item.title) || '新对话';
              const isMenuOpen = popoverConvoId === item.id;

              return (
                <div
                  key={item.id}
                  className={`sidebar-convo-row${item.id === activeId ? ' active' : ''}`}
                >
                  <button
                    type="button"
                    className="sidebar-convo-btn"
                    onClick={() => onOpen(item.id)}
                    title={displayTitle}
                  >
                    <span className="sidebar-convo-title">{displayTitle}</span>
                    {!!runningConvos?.[item.id] && <span className="sidebar-running-dot" title="任务运行中" />}
                  </button>

                  <div className="sidebar-convo-tools">
                      <button
                        type="button"
                        className="sidebar-convo-action-btn"
                        onClick={(e) => {
                          e.stopPropagation();
                          setPopoverConvoId(isMenuOpen ? null : item.id);
                        }}
                        title="更多对话操作"
                        aria-label="更多对话操作"
                      >
                        <MoreHorizontal size={13} />
                      </button>
                  </div>

                  {isMenuOpen && (
                    <div className="sidebar-popover-menu" onClick={(e) => e.stopPropagation()}>
                      {isProjectPluginEnabled && projects.length > 0 ? (
                        projects.map((proj) => (
                          <button
                            key={proj.id}
                            type="button"
                            className="sidebar-popover-item"
                            onClick={() => {
                              onMoveConversation(item.id, proj.id);
                              setPopoverConvoId(null);
                            }}
                          >
                            <Folder size={13} />
                            <span style={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{proj.name}</span>
                          </button>
                        ))
                      ) : isProjectPluginEnabled ? (
                        <div className="sidebar-popover-empty">暂无可用项目</div>
                      ) : null}
                      {isProjectPluginEnabled && (
                        <>
                          <div className="sidebar-popover-divider" />
                          <button
                            type="button"
                            className="sidebar-popover-item"
                            onClick={() => {
                              onCreateProject();
                              setPopoverConvoId(null);
                            }}
                          >
                            <FolderPlus size={13} />
                            <span>新建项目</span>
                          </button>
                        </>
                      )}
                      {isProjectPluginEnabled && <div className="sidebar-popover-divider" />}
                      {!sharedConversationIds.includes(item.id) && <button type="button" className="sidebar-popover-item" onClick={() => { onShareConversation(item.id); setPopoverConvoId(null); }}>在云端继续</button>}
                      <button
                        type="button"
                        className="sidebar-popover-item danger"
                        onClick={() => {
                          onDeleteConversation(item.id);
                          setPopoverConvoId(null);
                        }}
                      >
                        <Trash2 size={13} />
                        <span>删除对话</span>
                      </button>
                    </div>
                  )}
                </div>
              );
            })
          )}
        </nav>
      </div>

      <div className="sidebar-foot">
        {hasRecentlyDeleted && (
          <button type="button" onClick={onOpenRecentlyDeleted} aria-label="打开最近删除" title="24 小时内可恢复">
            <Trash2 size={16} strokeWidth={1.75} aria-hidden="true" />
            <span>最近删除</span>
          </button>
        )}
        <button type="button" onClick={onPlugins} aria-label="打开插件与能力">
          <Layers size={16} strokeWidth={1.75} aria-hidden="true" />
          <span>插件与能力</span>
        </button>
        <button type="button" onClick={onSettings} aria-label="打开模型设置">
          <SettingsIcon size={16} strokeWidth={1.75} aria-hidden="true" />
          <span>模型设置</span>
        </button>
      </div>
    </aside>
  );
}

function RecentlyDeletedModal({
  onClose,
  onRecoveryItemsChange,
  onRestored,
}: {
  onClose: () => void;
  onRecoveryItemsChange: (items: DeletedConversation[]) => void;
  onRestored: (conversation: DeletedConversation, activeConversations: Conversation[]) => void;
}) {
  const [items, setItems] = useState<DeletedConversation[]>([]);
  const [loading, setLoading] = useState(true);
  const [restoringId, setRestoringId] = useState<string | null>(null);
  const [error, setError] = useState('');

  const reload = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const deleted = await getDeletedConversations();
      setItems(deleted);
      onRecoveryItemsChange(deleted);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '最近删除列表读取失败');
    } finally {
      setLoading(false);
    }
  }, [onRecoveryItemsChange]);

  useEffect(() => {
    let cancelled = false;
    getDeletedConversations().then((deleted) => {
      if (!cancelled) {
        setItems(deleted);
        onRecoveryItemsChange(deleted);
      }
    }).catch((cause: unknown) => {
      if (!cancelled) setError(cause instanceof Error ? cause.message : '最近删除列表读取失败');
    }).finally(() => {
      if (!cancelled) setLoading(false);
    });
    return () => {
      cancelled = true;
    };
  }, [onRecoveryItemsChange]);

  useEffect(() => {
    function handleEscape(event: KeyboardEvent) {
      if (event.key === 'Escape' && !restoringId) onClose();
    }
    window.addEventListener('keydown', handleEscape);
    return () => window.removeEventListener('keydown', handleEscape);
  }, [onClose, restoringId]);

  async function restore(item: DeletedConversation) {
    if (restoringId) return;
    setRestoringId(item.id);
    setError('');
    try {
      const restored = await restoreConversationRequest<ConversationDetail>(item.id);
      if (restored.id !== item.id) throw new Error('恢复接口读回的对话 ID 不一致。');
      const [activeConversations, deleted] = await Promise.all([
        request<Conversation[]>('/conversations'),
        getDeletedConversations(),
      ]);
      if (!activeConversations.some((conversation) => conversation.id === item.id)) {
        throw new Error('普通对话列表尚未读到已恢复的对话。');
      }
      setItems(deleted);
      onRecoveryItemsChange(deleted);
      onRestored(item, activeConversations);
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : '恢复对话失败';
      try {
        const [deleted, visible] = await Promise.all([
          getDeletedConversations(),
          request<Conversation[]>('/conversations'),
        ]);
        setItems(deleted);
        onRecoveryItemsChange(deleted);
        if (visible.some((conversation) => conversation.id === item.id)) {
          onRestored(item, visible);
          setError('');
        } else {
          setError(message);
        }
      } catch {
        setError(message);
      }
    } finally {
      setRestoringId(null);
    }
  }

  return (
    <div
      className="modal-backdrop recently-deleted-backdrop"
      role="presentation"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget && !restoringId) onClose();
      }}
    >
      <section className="recently-deleted-dialog" role="dialog" aria-modal="true" aria-labelledby="recently-deleted-title" aria-describedby="recently-deleted-description">
        <header className="recently-deleted-header">
          <div>
            <h2 id="recently-deleted-title">最近删除</h2>
            <p id="recently-deleted-description">对话会保留 24 小时，恢复后会重新出现在侧边栏。</p>
          </div>
          <button type="button" className="recently-deleted-close" onClick={onClose} disabled={Boolean(restoringId)} aria-label="关闭最近删除" autoFocus>
            <X size={16} aria-hidden="true" />
          </button>
        </header>
        <div className="recently-deleted-list" aria-live="polite">
          {loading ? (
            <div className="recently-deleted-state">正在读取…</div>
          ) : error && items.length === 0 ? (
            <div className="recently-deleted-state error">{error}</div>
          ) : items.length === 0 ? (
            <div className="recently-deleted-state">没有可恢复的对话</div>
          ) : (
            items.map((item) => (
              <div className="recently-deleted-row" key={item.id}>
                <div className="recently-deleted-copy">
                  <span className="recently-deleted-name" title={cleanTitleString(item.title) || '新对话'}>{cleanTitleString(item.title) || '新对话'}</span>
                  <span className="recently-deleted-expiry">将于 {new Date(item.recoverUntil).toLocaleString()} 到期</span>
                </div>
                <button type="button" className="recently-deleted-restore" onClick={() => void restore(item)} disabled={Boolean(restoringId)}>
                  {restoringId === item.id ? '恢复中…' : '恢复'}
                </button>
              </div>
            ))
          )}
        </div>
        {error && items.length > 0 && <div className="recently-deleted-error" role="alert">{error}</div>}
        <footer className="recently-deleted-footer">
          <button type="button" className="recently-deleted-refresh" onClick={() => void reload()} disabled={loading || Boolean(restoringId)}>刷新列表</button>
          <button type="button" className="recently-deleted-done" onClick={onClose} disabled={Boolean(restoringId)}>完成</button>
        </footer>
      </section>
    </div>
  );
}

function compressImageFile(file: File, maxDim = 1600, quality = 0.82): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = (e) => {
      const img = new window.Image();
      img.onload = () => {
        let { width, height } = img;
        if (width > maxDim || height > maxDim) {
          if (width > height) {
            height = Math.round((height * maxDim) / width);
            width = maxDim;
          } else {
            width = Math.round((width * maxDim) / height);
            height = maxDim;
          }
        }
        const canvas = document.createElement('canvas');
        canvas.width = width;
        canvas.height = height;
        const ctx = canvas.getContext('2d');
        if (!ctx) return resolve(e.target?.result as string);
        ctx.drawImage(img, 0, 0, width, height);
        resolve(canvas.toDataURL('image/jpeg', quality));
      };
      img.onerror = () => resolve(e.target?.result as string);
      img.src = e.target?.result as string;
    };
    reader.onerror = reject;
    reader.readAsDataURL(file);
  });
}

const DRAFTS_STORAGE_KEY = 'axiom_conversation_drafts_v1';

export type DraftAttachment = {
  id: string;
  name: string;
  dataUrl: string;
};

export type ConversationDraft = {
  text: string;
  attachments: DraftAttachment[];
};

function loadStoredDrafts(): Record<string, ConversationDraft> {
  if (typeof window === 'undefined') return {};
  try {
    const raw = localStorage.getItem(DRAFTS_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object') {
      return parsed;
    }
  } catch {}
  return {};
}

function persistDrafts(drafts: Record<string, ConversationDraft>) {
  if (typeof window === 'undefined') return;
  try {
    const cleaned: Record<string, ConversationDraft> = {};
    for (const [k, v] of Object.entries(drafts)) {
      if ((v?.text && v.text.trim()) || (v?.attachments && v.attachments.length > 0)) {
        cleaned[k] = {
          text: v.text || '',
          attachments: Array.isArray(v.attachments) ? v.attachments : [],
        };
      }
    }
    if (Object.keys(cleaned).length === 0) {
      localStorage.removeItem(DRAFTS_STORAGE_KEY);
    } else {
      localStorage.setItem(DRAFTS_STORAGE_KEY, JSON.stringify(cleaned));
    }
  } catch {
    try {
      const textOnly: Record<string, ConversationDraft> = {};
      for (const [k, v] of Object.entries(drafts)) {
        if (v?.text && v.text.trim()) {
          textOnly[k] = { text: v.text, attachments: [] };
        }
      }
      localStorage.setItem(DRAFTS_STORAGE_KEY, JSON.stringify(textOnly));
    } catch {}
  }
}

function Chat({
  composerInputRef: externalComposerInputRef,
  active,
  providers,
  selectedProviderId,
  onSelectProvider,
  sending,
  notice,
  trace,
  liveTrace,
  turns,
  queuedInputs,
  onSend,
  executionTarget,
  routingBusy,
  sharedConversation,
  synchronizationBlocked,
  executionNodes,
  selectedExecutionNodeId,
  selectedNodeProviderId,
  onNodeProviderChange,
  onCancel,
  onRetry,
  onReconcileTurn,
  onFork,
  onConfigure,
  onOpenPlugins,
  unifiedPlugins,
  onNotice,
  onPermissionProfileChange,
  noticeTone,
}: {
  composerInputRef?: RefObject<HTMLTextAreaElement | null>;
  unifiedPlugins: UnifiedPlugin[];
  onNotice?: (msg: string, tone?: 'info' | 'error') => void;
  onPermissionProfileChange: (profile: ConversationPermissionProfile) => Promise<boolean>;
  active: ConversationDetail | null;
  providers: Provider[];
  selectedProviderId: string;
  onSelectProvider: (id: string) => void;
  sending: boolean;
  notice: string;
  noticeTone: 'info' | 'error';
  trace: TraceEvent[];
  liveTrace: TraceEvent[];
  turns: AgentTurn[];
  queuedInputs: InboxInput[];
  onSend: (content: string, inputArtifacts?: UserArtifact[]) => Promise<boolean>;
  executionTarget: 'current' | 'cloud' | 'local';
  sharedConversation: boolean;
  synchronizationBlocked: boolean;
  routingBusy: boolean;
  executionNodes: ExecutionNode[];
  selectedExecutionNodeId: string;
  selectedNodeProviderId: string;
  onNodeProviderChange: (id: string) => void;
  onCancel: () => void;
  onRetry: (turnId: string, editedContent?: string) => Promise<boolean>;
  onReconcileTurn: (turnId: string, outcome: 'no_effect_applied' | 'effect_applied' | 'still_unknown', note: string) => Promise<boolean>;
  onFork: (turnId: string) => Promise<boolean>;
  onConfigure: () => void;
  onOpenPlugins: (type?: 'all' | 'mcp' | 'skill' | 'core' | 'release') => void;
}) {
  const [moreMenuOpen, setMoreMenuOpen] = useState(false);
  const moreMenuRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!moreMenuOpen) return;
    function close(event: MouseEvent | KeyboardEvent) {
      if (event instanceof KeyboardEvent) { if (event.key === 'Escape') { setMoreMenuOpen(false); moreMenuRef.current?.querySelector('button')?.focus(); } }
      else if (!moreMenuRef.current?.contains(event.target as Node)) setMoreMenuOpen(false);
    }
    document.addEventListener('mousedown', close); document.addEventListener('keydown', close);
    return () => { document.removeEventListener('mousedown', close); document.removeEventListener('keydown', close); };
  }, [moreMenuOpen]);
  const [modelMenuOpen, setModelMenuOpen] = useState(false);
  const [editingMessageId, setEditingMessageId] = useState('');
  const [editingMessageContent, setEditingMessageContent] = useState('');
  const [copiedMessageId, setCopiedMessageId] = useState('');
  const [pendingApproval, setPendingApproval] = useState<ApprovalRequest | null>(null);
  const [approvalLoadedConversationId, setApprovalLoadedConversationId] = useState('');
  const approvalLoadRevision = useRef(0);
  const approvalEventsRef = useRef<TraceEvent[]>([]);
  const [messageActionBusy, setMessageActionBusy] = useState(false);
  const [permissionMenuConversationId, setPermissionMenuConversationId] = useState('');
  const permissionMenuKey = active?.id ?? '__new__';
  const permissionMenuOpen = permissionMenuConversationId === permissionMenuKey;
  const currentPermissionProfile = active?.permissionProfile || 'workspace_autonomous';
  const [permissionSaving, setPermissionSaving] = useState(false);
  const modelMenuRef = useRef<HTMLDivElement>(null);
  const permissionMenuRef = useRef<HTMLDivElement>(null);
  const taskFileInputRef = useRef<HTMLInputElement>(null);
  const taskFolderInputRef = useRef<HTMLInputElement>(null);
  const fallbackComposerInputRef = useRef<HTMLTextAreaElement>(null);
  const composerInputRef = externalComposerInputRef ?? fallbackComposerInputRef;

  useEffect(() => {
    if (!active && providers.length > 0) {
      composerInputRef.current?.focus();
    }
  }, [active, providers.length, composerInputRef]);

  async function copyMessage(message: Message) {
    const copied = await copyToClipboard(message.content);
    if (!copied) {
      onNotice?.('复制失败，请检查剪贴板权限。', 'error');
      return;
    }
    setCopiedMessageId(message.id);
    window.setTimeout(() => {
      setCopiedMessageId((current) => current === message.id ? '' : current);
    }, 1400);
  }

  useEffect(() => {
    function handleClickOutside(event: MouseEvent) {
      if (modelMenuRef.current && !modelMenuRef.current.contains(event.target as Node)) {
        setModelMenuOpen(false);
      }
    }
    if (modelMenuOpen) {
      const escape = (event: KeyboardEvent) => { if (event.key === 'Escape') { setModelMenuOpen(false); modelMenuRef.current?.querySelector('button')?.focus(); } };
      document.addEventListener('mousedown', handleClickOutside); document.addEventListener('keydown', escape);
      return () => { document.removeEventListener('mousedown', handleClickOutside); document.removeEventListener('keydown', escape); };
    }
  }, [modelMenuOpen]);

  useEffect(() => {
    function handleClickOutside(event: MouseEvent) {
      if (permissionMenuRef.current && !permissionMenuRef.current.contains(event.target as Node)) {
        setPermissionMenuConversationId('');
      }
    }
    function handleEscape(event: KeyboardEvent) {
      if (event.key === 'Escape') setPermissionMenuConversationId('');
    }
    if (permissionMenuOpen) {
      document.addEventListener('mousedown', handleClickOutside);
      document.addEventListener('keydown', handleEscape);
      return () => {
        document.removeEventListener('mousedown', handleClickOutside);
        document.removeEventListener('keydown', handleEscape);
      };
    }
  }, [permissionMenuOpen]);

  const selectableProviders = useMemo<Array<Pick<Provider, 'id' | 'name' | 'model' | 'supportsVision'>>>(() => executionTarget === 'local'
    ? (executionNodes.find((node) => node.id === selectedExecutionNodeId)?.catalog?.models ?? []).map((model) => ({ ...model }))
    : providers, [executionTarget, executionNodes, selectedExecutionNodeId, providers]);
  const currentProvider = useMemo(() => {
    if (executionTarget === 'local') return selectableProviders.find((item) => item.id === selectedNodeProviderId) ?? selectableProviders[0] ?? null;
    if (active?.providerId) {
      const p = providers.find((item) => item.id === active.providerId);
      if (p) return p;
    }
    if (selectedProviderId) {
      const p = providers.find((item) => item.id === selectedProviderId);
      if (p) return p;
    }
    return executionTarget === 'cloud' ? null : providers[0] || null;
  }, [active, selectedProviderId, providers, executionTarget, selectableProviders, selectedNodeProviderId]);
  const sessionId = active?.id || '__new__';
  const pendingApprovalEvents = liveTrace.filter((event) => event.kind.startsWith('approval.') || event.kind === 'tool.authorization_denied');
  const approvalRefreshKey = useMemo(() => [...new Map([...trace, ...liveTrace]
    .filter((event) => event.kind === 'approval.requested' || event.kind === 'approval.resolved')
    .map((event) => [event.id, event])).values()]
    .map((event) => `${event.id}:${event.kind}`).join('|'), [trace, liveTrace]);
  const visiblePendingApproval = approvalLoadedConversationId === active?.id && pendingApproval?.conversationId === active?.id ? pendingApproval : null;
  const hasPendingApproval = Boolean(visiblePendingApproval);

  useEffect(() => {
    approvalEventsRef.current = [...trace, ...liveTrace];
  }, [trace, liveTrace]);

  useEffect(() => {
    const conversationId = active?.id;
    if (!conversationId) return;
    let current = true;
    const revision = ++approvalLoadRevision.current;
    void (sharedConversation ? request<ApprovalRequest[]>(`/shared/conversations/${encodeURIComponent(conversationId)}/approvals`) : getConversationApprovals(conversationId)).then((approvals) => {
      if (!current || revision !== approvalLoadRevision.current) return;
      setPendingApproval(approvals.find((approval) => approval.status === 'pending') ?? null);
      setApprovalLoadedConversationId(conversationId);
    }).catch(() => {
      if (!current || revision !== approvalLoadRevision.current) return;
      setPendingApproval(approvalFromTraceEvents(approvalEventsRef.current, conversationId));
      setApprovalLoadedConversationId(conversationId);
    });
    return () => { current = false; };
  }, [active?.id, approvalRefreshKey, sharedConversation]);

  const [draftsMap, setDraftsMap] = useState<Record<string, ConversationDraft>>(() => loadStoredDrafts());
  const draftsMapRef = useRef(draftsMap);
  const [taskFilesBySession, setTaskFilesBySession] = useState<Record<string, { id: string; file: File }[]>>({});
  const [uploadProgress, setUploadProgress] = useState('');
  const uploadAbortRef = useRef<AbortController | null>(null);
  const submissionSessionRef = useRef<string | null>(null);
  useLayoutEffect(() => {
    // The first send creates a durable conversation before dispatch. Keep its
    // draft/files visible on failure instead of stranding them under __new__.
    if (submissionSessionRef.current !== '__new__' || sessionId === '__new__') return;
    submissionSessionRef.current = sessionId;
    setDraftsMap((previous) => {
      if (!previous.__new__) return previous;
      const next = { ...previous, [sessionId]: previous.__new__ };
      delete next.__new__;
      return next;
    });
    setTaskFilesBySession((previous) => {
      if (!previous.__new__) return previous;
      const next = { ...previous, [sessionId]: previous.__new__ };
      delete next.__new__;
      return next;
    });
  }, [sessionId]);

  useEffect(() => {
    draftsMapRef.current = draftsMap;
    const timer = setTimeout(() => {
      persistDrafts(draftsMap);
    }, 300);
    return () => clearTimeout(timer);
  }, [draftsMap]);

  useEffect(() => {
    const handleBeforeUnload = () => {
      persistDrafts(draftsMapRef.current);
    };
    window.addEventListener('beforeunload', handleBeforeUnload);
    return () => window.removeEventListener('beforeunload', handleBeforeUnload);
  }, []);

  const currentDraftObj = draftsMap[sessionId];
  const draft = currentDraftObj?.text ?? '';
  const attachments = currentDraftObj?.attachments ?? [];
  const taskFiles = taskFilesBySession[sessionId] ?? [];

  useLayoutEffect(() => {
    const textarea = composerInputRef.current;
    if (!textarea) return;

    const resize = () => {
      const style = window.getComputedStyle(textarea);
      const minHeight = Number.parseFloat(style.minHeight) || 0;
      const maxHeight = Number.parseFloat(style.maxHeight) || 240;
      textarea.style.height = 'auto';
      const contentHeight = textarea.scrollHeight;
      const nextHeight = Math.min(Math.max(contentHeight, minHeight), maxHeight);
      textarea.style.height = `${nextHeight}px`;
      textarea.style.overflowY = contentHeight > maxHeight ? 'auto' : 'hidden';
    };

    resize();
    window.addEventListener('resize', resize);
    return () => window.removeEventListener('resize', resize);
  }, [draft, sessionId, composerInputRef]);

  const setDraft = useCallback((textOrUpdater: string | ((prev: string) => string)) => {
    setDraftsMap((prev) => {
      const currentText = prev[sessionId]?.text ?? '';
      const nextText = typeof textOrUpdater === 'function' ? textOrUpdater(currentText) : textOrUpdater;
      if (nextText === currentText && prev[sessionId]) return prev;
      return {
        ...prev,
        [sessionId]: {
          text: nextText,
          attachments: prev[sessionId]?.attachments ?? [],
        },
      };
    });
  }, [sessionId]);

  const setAttachments = useCallback((
    attachmentsOrUpdater: DraftAttachment[] | ((prev: DraftAttachment[]) => DraftAttachment[])
  ) => {
    setDraftsMap((prev) => {
      const currentAtts = prev[sessionId]?.attachments ?? [];
      const nextAtts = typeof attachmentsOrUpdater === 'function'
        ? attachmentsOrUpdater(currentAtts)
        : attachmentsOrUpdater;
      return {
        ...prev,
        [sessionId]: {
          text: prev[sessionId]?.text ?? '',
          attachments: nextAtts,
        },
      };
    });
  }, [sessionId]);

  const addAttachmentForSession = useCallback((
    targetId: string,
    att: DraftAttachment
  ) => {
    setDraftsMap((prev) => ({
      ...prev,
      [targetId]: {
        text: prev[targetId]?.text ?? '',
        attachments: [...(prev[targetId]?.attachments ?? []), att],
      },
    }));
  }, []);

  const clearCurrentDraft = useCallback(() => {
    const submittedSessionId = submissionSessionRef.current ?? sessionId;
    setDraftsMap((prev) => {
      if (!prev[submittedSessionId]) return prev;
      const next = { ...prev };
      delete next[submittedSessionId];
      return next;
    });
    setTaskFilesBySession((prev) => {
      if (!prev[submittedSessionId]) return prev;
      const next = { ...prev };
      delete next[submittedSessionId];
      return next;
    });
  }, [sessionId]);
  const suggestions = ['检查这个项目的架构', '设计一份可靠的执行计划', '根据证据定位一个问题'];

  const checkVisionSupport = (): boolean => {
    const modelId = currentProvider?.model || currentProvider?.name || '';
    if (!modelId) return true;
    if (currentProvider?.supportsVision === false) {
      onNotice?.('当前模型已配置为纯文本模型，不能接收图片。请在模型设置中启用视觉能力，或切换到视觉模型。');
      return false;
    }
    if (currentProvider?.supportsVision === true) return true;
    try {
      const cfg = JSON.parse(localStorage.getItem('axiom_model_vision') || '{}') as Record<string, boolean>;
      if (cfg[modelId] === false) {
        onNotice?.('当前选择的模型 [' + modelId + '] 已在模型设置中关闭了视觉支持。若该模型支持图片输入，请在左下角「模型设置」中将其切换为「视觉开启」；或在底栏切换为支持多模态的模型。');
        return false;
      }
    } catch {}
    return true;
  };

  const handlePaste = (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
    const items = e.clipboardData?.items;
    if (!items) return;
    const targetSessionId = sessionId;
    for (let i = 0; i < items.length; i++) {
      const item = items[i];
      if (item.type.startsWith('image/')) {
        if (!checkVisionSupport()) {
          e.preventDefault();
          return;
        }
        const file = item.getAsFile();
        if (file) {
          e.preventDefault();
          compressImageFile(file).then((compressedDataUrl) => {
            addAttachmentForSession(targetSessionId, {
              id: 'img-' + Date.now() + '-' + Math.random().toString(36).slice(2, 6),
              name: file.name || '粘贴图片',
              dataUrl: compressedDataUrl,
            });
          }).catch(() => {});
        }
      }
    }
  };

  const handleDrop = (e: React.DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    const files = e.dataTransfer?.files;
    if (!files) return;
    const targetSessionId = sessionId;
    const generalFiles = Array.from(files).filter((file) => !file.type.startsWith('image/'));
    if (generalFiles.length > 0) void addTaskFiles(generalFiles);
    for (let i = 0; i < files.length; i++) {
      const file = files[i];
      if (file.type.startsWith('image/')) {
        if (!checkVisionSupport()) {
          return;
        }
        compressImageFile(file).then((compressedDataUrl) => {
          addAttachmentForSession(targetSessionId, {
            id: 'img-' + Date.now() + '-' + Math.random().toString(36).slice(2, 6),
            name: file.name || '拖拽图片',
            dataUrl: compressedDataUrl,
          });
        }).catch(() => {});
      }
    }
  };


  const isModelSelectorEnabled = useMemo(() => {
    const p = unifiedPlugins.find((item) => item.id === 'core:model_selector');
    return p ? p.status === 'enabled' : true;
  }, [unifiedPlugins]);
  const isRunInspectorEnabled = useMemo(() => {
    const p = unifiedPlugins.find((item) => item.id === 'core:run_inspector');
    return p ? p.status === 'enabled' : true;
  }, [unifiedPlugins]);
  const activeExtensionCount = useMemo(
    () => unifiedPlugins.filter((p) => ['mcp', 'skill', 'core', 'release'].includes(p.type) && p.status === 'enabled').length,
    [unifiedPlugins]
  );
  const conversationForkEnabled = useMemo(
    () => unifiedPlugins.some((p) => p.id === 'core:conversation_fork' && p.status === 'enabled'),
    [unifiedPlugins]
  );

  const [submitting, setSubmitting] = useState(false);
  const submit = async () => {
    const textValue = draft.trim();
    if (!submitting && !routingBusy && !synchronizationBlocked && !permissionSaving && currentProvider && (textValue || attachments.length > 0 || taskFiles.length > 0)) {
      let fullContent = textValue;
      const taskInputMode = executionTarget !== 'current';
      if (attachments.length > 0 && !taskInputMode) {
        const imgPart = attachments.map((a) => '![' + a.name + '](' + a.dataUrl + ')').join('\n\n');
        fullContent = fullContent ? fullContent + '\n\n' + imgPart : imgPart;
      }
      submissionSessionRef.current = sessionId;
      setSubmitting(true);
      try {
        if (taskFiles.length > 0 || (taskInputMode && attachments.length > 0)) {
          const abort = new AbortController();
          uploadAbortRef.current = abort;
          const files = [...taskFiles];
          for (const attachment of taskInputMode ? attachments : []) {
            const response = await fetch(attachment.dataUrl);
            if (!response.ok) throw new Error(`读取图片 ${attachment.name} 失败。`);
            const blob = await response.blob();
            files.push({ id: `image-${attachment.id}`, file: new File([blob], attachment.name, { type: blob.type || 'image/jpeg', lastModified: 0 }) });
          }
          const uploaded: UserArtifact[] = [];
          for (const item of files) {
            const options = {
              signal: abort.signal,
              onProgress: (progress: { uploadedBytes: number; totalBytes: number; chunkIndex: number; chunkCount: number }) => setUploadProgress(`上传 ${item.file.name}：${Math.round(progress.uploadedBytes * 100 / Math.max(progress.totalBytes, 1))}% · ${progress.chunkIndex}/${progress.chunkCount} 块`),
            };
            let artifact: UserArtifact;
            try {
              artifact = await uploadArtifactFile(item.file, `browser-input-${item.id}`, options);
            } catch (cause) {
              if (!(cause instanceof Error) || !cause.message.includes('幂等键已绑定另一份文件')) throw cause;
              const freshKey = typeof crypto !== 'undefined' && 'randomUUID' in crypto ? crypto.randomUUID() : `${Date.now()}-${Math.random().toString(16).slice(2)}`;
              artifact = await uploadArtifactFile(item.file, `browser-input-${freshKey}`, options);
            }
            uploaded.push(artifact);
          }
          setUploadProgress('附件已校验并保存，正在发送…');
          const requestContent = fullContent || '请检查并处理我附加的文件。';
          if (await onSend(requestContent, uploaded)) {
            clearCurrentDraft();
          }
        } else if (await onSend(fullContent)) clearCurrentDraft();
      } catch (error) {
        onNotice?.(error instanceof Error ? error.message : '附件上传失败', 'error');
      } finally {
        uploadAbortRef.current = null;
        submissionSessionRef.current = null;
        setUploadProgress('');
        setSubmitting(false);
      }
    }
  };

  async function addTaskFolder(files: File[]) {
    if (!files.length) return;
    try { await addTaskFiles([archiveFolder(files)]); }
    catch (cause) { onNotice?.(cause instanceof Error ? cause.message : '添加文件夹失败', 'error'); }
  }

  async function addTaskFiles(fileList: FileList | File[] | null) {
    if (!fileList?.length) return;
    const targetSessionId = sessionId;
    try {
      const next = await Promise.all(Array.from(fileList, async (file) => {
        const identity = new TextEncoder().encode(`${targetSessionId}\0${file.name}\0${file.size}\0${file.lastModified}`);
        const digest = await crypto.subtle.digest('SHA-256', identity);
        const id = [...new Uint8Array(digest)].map((value) => value.toString(16).padStart(2, '0')).join('');
        return { id, file };
      }));
      setTaskFilesBySession((previous) => ({ ...previous, [targetSessionId]: [...(previous[targetSessionId] ?? []).filter((item) => !next.some((candidate) => candidate.id === item.id)), ...next] }));
    } catch (cause) { onNotice?.(cause instanceof Error ? cause.message : '添加文件失败', 'error'); }
  }

  return (
    <div className="chat-column">
      <div className="messages">
        {active?.parentConversationId && (
          <div className="conversation-context-status" title="此会话从另一条对话分支而来" aria-label="分支会话">
            <GitFork size={13} strokeWidth={1.8} aria-hidden="true" />
            <span>分支会话</span>
          </div>
        )}
        {queuedInputs.length > 0 && (
          <div className="queued-inputs" role="status">
            <b>{queuedInputs.length} 条消息已排队</b>
            <span>{queuedInputs[0]?.content.slice(0, 160)}{(queuedInputs[0]?.content.length ?? 0) > 160 ? '…' : ''}</span>
          </div>
        )}
        {!active?.messages.length ? (
          <div className="empty-chat">
            <div className="empty-hero">
              <div className="pulse-orbit">
                <Sparkles size={20} strokeWidth={2} />
              </div>
              <h2 className="empty-title">今天想探讨什么任务？</h2>
              <p className="empty-subtitle">输入目标与约束条件，本地 Agent 将自主调用工具与模型协同推进。</p>
            </div>
            {!selectableProviders.length ? (
              <button type="button" className="setup-card" onClick={onConfigure}>
                <div className="setup-card-icon">
                  <KeyRound size={16} strokeWidth={2} />
                </div>
                <div className="setup-card-body">
                  <b>{executionTarget === 'local' ? '电脑尚未提供模型' : '连接模型服务'}</b>
                  <small>{executionTarget === 'local' ? '请在所选电脑的 O 中配置模型服务，并保持电脑在线。' : '配置 One-API、Claude 或 OpenAI 兼容接口，即可开启完整能力'}</small>
                </div>
                <span className="setup-card-arrow">前往配置 →</span>
              </button>
            ) : (
              <div className="suggestions">
                {suggestions.map((text) => (
                  <button type="button" key={text} onClick={() => setDraft(text)}>
                    <span>{text}</span>
                    <span className="suggestion-arrow">↗</span>
                  </button>
                ))}
              </div>
            )}
          </div>
        ) : (
          active.messages.map((message) => {
            const associatedTurns = turns.filter((turn) => message.role === 'assistant' ? turn.resultMessageId === message.id : turn.inputMessageId === message.id);
            const messageTurn = associatedTurns.sort((left, right) => Date.parse(right.startedAt) - Date.parse(left.startedAt))[0];
            const latestMessage = active.messages[active.messages.length - 1]?.id === message.id;
            const retryable = !!messageTurn && !messageTurn.archived && latestMessage && message.role === 'user' &&
              ['failed', 'cancelled', 'interrupted', 'incomplete'].includes(messageTurn.status) &&
              messageTurn.recoveryClass !== 'unknown_external_effect' && messageTurn.recoveryClass !== 'external_effect_confirmed';
            const isEditingMessage = editingMessageId === message.id && retryable;
            return (
              <article id={`message-${message.id}`} key={message.id} className={`message ${message.role}`}>
                <div className="message-role">{message.role === 'user' ? '你' : 'O'}</div>
                <div className="message-body">
                  {isRunInspectorEnabled && message.role === 'assistant' && messageTurn && (
                    <ActivityTrace turn={messageTurn} trace={trace.filter((event) => event.turnId === messageTurn.id)} />
                  )}
                  {isEditingMessage ? (
                    <div className="message-edit-form">
                      <textarea value={editingMessageContent} onChange={(event) => setEditingMessageContent(event.target.value)} aria-label="编辑并重新发送消息" />
                      <div className="message-edit-actions">
                        <button type="button" onClick={() => setEditingMessageId('')}>取消</button>
                        <button type="button" disabled={!editingMessageContent.trim() || messageActionBusy} onClick={async () => {
                          if (!messageTurn) return;
                          setMessageActionBusy(true);
                          try {
                            const applied = await onRetry(messageTurn.id, editingMessageContent);
                            if (applied) setEditingMessageId('');
                          } finally {
                            setMessageActionBusy(false);
                          }
                        }}>保存并重试</button>
                      </div>
                    </div>
                  ) : <MarkdownView content={message.content} />}
                  {message.role === 'assistant' && messageTurn?.status === 'incomplete' && !messageTurn.continuationAvailable && messageTurn.continuationUnavailableReason && (
                    <small className="continuation-unavailable-note">
                      暂时无法安全续跑：{continuationUnavailableLabel(messageTurn.continuationUnavailableReason)}
                    </small>
                  )}
                  {message.role === 'assistant' && messageTurn?.continuationChainId && messageTurn.cumulativeMetrics && (
                    <small className="continuation-unavailable-note">
                      续跑链累计：{formatExactNumber(messageTurn.cumulativeMetrics.modelCalls)} 次模型调用 · {formatExactNumber(messageTurn.cumulativeMetrics.toolCalls)} 次工具调用 · {formatExactNumber(messageTurn.cumulativeMetrics.totalTokens)} tokens
                    </small>
                  )}
                </div>
                <div className="message-action-toolbar" aria-label={`${message.role === 'user' ? '用户' : '助手'}消息操作`}>
                  <button
                    type="button"
                    className="message-action-icon"
                    title={copiedMessageId === message.id ? '已复制' : '复制消息'}
                    aria-label={copiedMessageId === message.id ? '已复制消息' : '复制消息'}
                    onClick={() => { void copyMessage(message); }}
                  >
                    {copiedMessageId === message.id ? <Check size={14} strokeWidth={2} aria-hidden="true" /> : <Copy size={14} strokeWidth={1.8} aria-hidden="true" />}
                  </button>
                  {message.role === 'user' && retryable && !isEditingMessage && (
                    <button
                      type="button"
                      className="message-action-icon"
                      title="编辑并重新运行"
                      aria-label="编辑此消息并重新运行"
                      onClick={() => {
                        setEditingMessageId(message.id);
                        setEditingMessageContent(message.content);
                      }}
                    >
                      <Pencil size={14} strokeWidth={1.8} aria-hidden="true" />
                    </button>
                  )}
                  {message.role === 'assistant' && !messageTurn?.archived && messageTurn?.status === 'completed' && messageTurn.resultMessageId === message.id && conversationForkEnabled && (
                    <button
                      type="button"
                      className="message-action-icon"
                      disabled={messageActionBusy}
                      title={messageActionBusy ? '正在创建分支' : '从此回答创建分支'}
                      aria-label="从这条回答创建分支，不启动模型"
                      onClick={async () => {
                        setMessageActionBusy(true);
                        try { await onFork(messageTurn.id); } finally { setMessageActionBusy(false); }
                      }}
                    >
                      <GitFork size={14} strokeWidth={1.8} aria-hidden="true" />
                    </button>
                  )}
                </div>
              </article>
            );
          })
        )}
        {turns.filter((turn) => !turn.archived && turn.status === 'needs_reconciliation' && turn.recoveryClass === 'unknown_external_effect').map((turn) => (
          <TurnReconciliationPanel key={turn.id} turn={turn} busy={messageActionBusy} onBusyChange={setMessageActionBusy} onSubmit={onReconcileTurn} />
        ))}
        {sending && (
          <article className="message assistant running-message">
            <div className="message-role">O</div>
            <div className="thinking-stack">
              {isRunInspectorEnabled || hasPendingApproval ? (
                <ActivityTrace
                  trace={isRunInspectorEnabled ? liveTrace : pendingApprovalEvents}
                  turn={turns.find((turn) => turn.status === 'running' || turn.status === 'cancelling' || turn.status === 'awaiting_approval')}
                  running
                />
              ) : (
                <div className="thinking-row">
                  <div className="thinking"><i /><i /><i /> 正在处理</div>
                </div>
              )}
            </div>
          </article>
        )}
      </div>
      {visiblePendingApproval && (
        <div className="approval-request-wrap">
          <PendingPermissionApproval
            key={visiblePendingApproval.id}
            approval={visiblePendingApproval}
            sharedConversation={sharedConversation}
            onResolved={() => {
              approvalLoadRevision.current += 1;
              setPendingApproval((current) => current?.id === visiblePendingApproval.id ? null : current);
            }}
          />
        </div>
      )}
      {notice && (
        <div className="notice-wrap">
          <div className={`notice ${noticeTone === 'error' ? 'is-error' : 'is-info'}`} role={noticeTone === 'error' ? 'alert' : 'status'}>
            {noticeTone === 'error' ? <AlertCircle size={14} strokeWidth={2} className="notice-icon" /> : <Info size={14} strokeWidth={1.8} className="notice-icon" />}
            <span className="notice-text">{notice}</span>
            <button type="button" onClick={() => onNotice?.('')} className="notice-close" aria-label="关闭提示">✕</button>
          </div>
        </div>
      )}
      <div className="composer-wrap" onDragOver={(e) => e.preventDefault()} onDrop={handleDrop}>
        <input ref={taskFileInputRef} className="composer-file-input" type="file" multiple onChange={(event) => { void addTaskFiles(event.target.files); event.target.value = ''; }} aria-label="选择任务输入文件" />
        <input ref={taskFolderInputRef} className="composer-file-input" type="file" multiple {...{ webkitdirectory: '', directory: '' }} onChange={(event) => { const files = Array.from(event.target.files ?? []); event.target.value = ''; void addTaskFolder(files); }} aria-label="选择任务输入文件夹" />
        <div className="composer">
        {attachments.length > 0 && (
          <div className="composer-attachments">
            {attachments.map((att, idx) => (
              <div key={att.id} className="composer-attachment-item">
                {/* Local data URLs cannot use the Next image optimization pipeline. */}
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img src={att.dataUrl} alt={att.name} className="composer-attachment-thumb" />
                <button
                  type="button"
                  className="composer-attachment-remove"
                  onClick={() => setAttachments((prev) => prev.filter((_, i) => i !== idx))}
                  title="移除图片"
                  aria-label="移除图片"
                >
                  <X size={11} strokeWidth={2.5} />
                </button>
              </div>
            ))}
          </div>
        )}
        {taskFiles.length > 0 && (
          <div className="composer-task-files" aria-label="任务输入文件">
            {taskFiles.map((item) => <span className="composer-task-file" key={item.id} title={`${item.file.name} · ${item.file.size.toLocaleString()} 字节`}>
              <Paperclip size={12} aria-hidden="true" />
              <span>{item.file.name}</span>
              <button type="button" onClick={() => setTaskFilesBySession((previous) => ({ ...previous, [sessionId]: (previous[sessionId] ?? []).filter((candidate) => candidate.id !== item.id) }))} disabled={submitting} aria-label={`移除 ${item.file.name}`}><X size={11} /></button>
            </span>)}
          </div>
        )}
        {uploadProgress && <div className="composer-upload-progress" role="status" aria-live="polite"><span>{uploadProgress}</span><button type="button" onClick={() => uploadAbortRef.current?.abort()} aria-label="取消附件上传"><X size={12} /></button></div>}
        <textarea
          key={sessionId}
          ref={composerInputRef}
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onPaste={handlePaste}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing && !window.matchMedia('(pointer: coarse)').matches && !submitting && !permissionSaving) {
              e.preventDefault();
              void submit();
            }
          }}
          placeholder={
            !selectableProviders.length
              ? (executionTarget === 'local' ? '请先选择有模型的在线电脑…' : '请先配置模型服务…')
              : sending
              ? '可以先输入下一条消息，当前任务完成后发送…'
              : '描述目标、约束，或者下一步行动…'
          }
          disabled={(executionTarget !== 'cloud' && !sharedConversation && !selectableProviders.length) || permissionSaving}
          aria-label="输入消息内容"
        />
        <div className="composer-row">
          <div className="composer-more-anchor" ref={moreMenuRef}>
            <button type="button" className="composer-icon-button composer-attach-button" onClick={() => { setPermissionMenuConversationId(''); setModelMenuOpen(false); setMoreMenuOpen(!moreMenuOpen); }} disabled={submitting || sending || routingBusy} title="添加文件或文件夹" aria-label="附加任务文件" aria-haspopup="dialog" aria-expanded={moreMenuOpen}><Paperclip size={14} /></button>
            <button type="button" className="composer-icon-button composer-mobile-attach-trigger" aria-label="添加附件" aria-haspopup="dialog" aria-expanded={moreMenuOpen} onClick={() => { setPermissionMenuConversationId(''); setModelMenuOpen(false); setMoreMenuOpen(!moreMenuOpen); }}><Plus size={22} aria-hidden="true" /></button>
            {moreMenuOpen && <div className="composer-more-menu" role="dialog" aria-label="添加附件">
              <button type="button" disabled={submitting || sending || routingBusy} onClick={() => { setMoreMenuOpen(false); taskFileInputRef.current?.click(); }}><Paperclip size={18} aria-hidden="true" /><span>添加任务文件</span></button>
              <button type="button" disabled={submitting || sending || routingBusy} onClick={() => { setMoreMenuOpen(false); taskFolderInputRef.current?.click(); }}><FolderPlus size={18} aria-hidden="true" /><span>添加文件夹</span></button>
            </div>}
          </div>
          <div className="composer-capability-bar" role="toolbar" aria-label="扩展能力入口">
            <button
              type="button"
              className="capability-btn composer-plugin-trigger"
              onClick={() => onOpenPlugins('all')}
              title="查看和管理插件、Skill 与 MCP 服务"
              aria-label={`Plugin，已启用 ${activeExtensionCount} 个能力`}
            >
              <Layers size={18} className="composer-mobile-icon" aria-hidden="true" />
              <span className="composer-control-label">插件</span>
              <span className="cap-badge">{activeExtensionCount}</span>
            </button>
            <div className="permission-profile-anchor" ref={permissionMenuRef}>
              <button
                type="button"
                className={`capability-btn permission-profile-trigger ${permissionMenuOpen ? 'active' : ''}`}
                title="选择会话权限模式"
                aria-label={`会话权限模式：${permissionProfileLabel(currentPermissionProfile)}`}
                aria-haspopup="dialog"
                aria-expanded={permissionMenuOpen}
                disabled={permissionSaving || routingBusy || submitting}
                onClick={() => { setMoreMenuOpen(false); setModelMenuOpen(false); setPermissionMenuConversationId(permissionMenuOpen ? '' : permissionMenuKey); }}
              >
                <Shield size={13} strokeWidth={1.8} aria-hidden="true" />
                <span className="permission-profile-current">{permissionProfileLabel(currentPermissionProfile)}</span>
                <ChevronDown size={12} strokeWidth={1.8} className={`chevron-icon ${permissionMenuOpen ? 'open' : ''}`} aria-hidden="true" />
              </button>
              {permissionMenuOpen && (
                <div className="permission-profile-menu" role="dialog" aria-label="当前会话权限模式" aria-busy={permissionSaving}>
                  <div role="group" aria-label="选择会话权限档位">
                  {[
                    { value: 'read_only', label: '只读', description: '只允许读取，不允许改动或访问网络。' },
                    { value: 'request_approval', label: '请求批准', description: '写入工作区文件、运行可写命令或访问网络前请求批准；删除/覆盖数据、运行插件代码等风险操作也会请求批准。' },
                    { value: 'workspace_autonomous', label: '工作区自动', description: '普通工作区写入、运行脚本和联网自动执行；删除/覆盖数据、运行或安装插件代码等已识别的风险操作仍需批准。' },
                    { value: 'fully_autonomous', label: '完全自动', description: '不询问逐项操作权限；命令仍受系统沙箱限制。' },
                  ].map((option) => {
                    const profile = option.value as ConversationPermissionProfile;
                    const selected = currentPermissionProfile === profile;
                    return (
                      <button
                        type="button"
                        key={option.value}
                        className={`permission-profile-option ${selected ? 'selected' : ''}`}
                        aria-pressed={selected}
                        disabled={permissionSaving}
                        onClick={async () => {
                          if (selected) {
                            setPermissionMenuConversationId('');
                            return;
                          }
                          setPermissionSaving(true);
                          try {
                            if (await onPermissionProfileChange(profile)) setPermissionMenuConversationId('');
                          } finally {
                            setPermissionSaving(false);
                          }
                        }}
                      >
                        <span className="permission-profile-option-copy">
                          <strong>{option.label}</strong>
                          <small>{option.description}</small>
                        </span>
                        {selected && <Check size={14} strokeWidth={2.2} aria-hidden="true" />}
                      </button>
                    );
                  })}
                  </div>
                </div>
              )}
            </div>
          </div>
          <div className="composer-actions-right">
            {isModelSelectorEnabled && (
              <div className="model-selector-anchor" ref={modelMenuRef}>
              <button
                type="button"
                className={`model-select-pill ${modelMenuOpen ? 'active' : ''}`}
                disabled={routingBusy || submitting}
                onClick={() => { setMoreMenuOpen(false); setPermissionMenuConversationId(''); setModelMenuOpen((v) => !v); }}
                title={currentProvider ? `当前模型: ${currentProvider.model || currentProvider.name}` : '未配置模型服务'}
                aria-label={currentProvider ? `选择模型，当前 ${currentProvider.model || currentProvider.name}` : '选择模型'}
                aria-expanded={modelMenuOpen}
                aria-haspopup="dialog"
              >
                <SlidersHorizontal size={20} strokeWidth={1.8} className="composer-mobile-icon" aria-hidden="true" />
                <span className="model-name-label">
                  {currentProvider ? (currentProvider.model || currentProvider.name) : '选择模型'}
                </span>
                <ChevronDown size={12} strokeWidth={2} className={`chevron-icon ${modelMenuOpen ? 'open' : ''}`} />
              </button>

              {modelMenuOpen && (
                <div className="model-dropdown-menu" role="dialog" aria-label="选择模型">
                  <div className="model-dropdown-header">
                    <span>切换模型</span>
                    <button
                      type="button"
                      className="model-dropdown-cfg-btn"
                      onClick={() => {
                        setModelMenuOpen(false);
                        onConfigure();
                      }}
                    >
                      管理模型 ⚙
                    </button>
                  </div>
                  <div className="model-dropdown-list">
                    {selectableProviders.length === 0 ? (
                      <div className="model-dropdown-empty">
                        <p>{executionTarget === 'local' ? '电脑尚未上报可用模型，请在该电脑上配置模型服务。' : '尚未启用任何模型服务'}</p>
                        <button
                          type="button"
                          onClick={() => {
                            setModelMenuOpen(false);
                            onConfigure();
                          }}
                        >
                          前往配置模型 →
                        </button>
                      </div>
                    ) : (
                      selectableProviders.map((p) => {
                        const isSelected = p.id === currentProvider?.id;
                        return (
                          <button
                            type="button"
                            key={p.id}
                            className={`model-option-item ${isSelected ? 'selected' : ''}`}
                            aria-pressed={isSelected}
                            onClick={() => {
                              if (executionTarget === 'local') onNodeProviderChange(p.id);
                              else onSelectProvider(p.id);
                              setModelMenuOpen(false);
                            }}
                          >
                            <div className="model-option-info">
                              <span className="model-option-name">{p.model || p.name}</span>
                              <span className="model-option-sub">{p.name}</span>
                            </div>
                            {isSelected && <Check size={13} strokeWidth={2.5} className="model-check-icon" />}
                          </button>
                        );
                      })
                    )}
                  </div>
                </div>
              )}
            </div>
            )}

            {sending ? (
              <button type="button" className="composer-icon-button stop-btn" onClick={onCancel} title="停止会话并清空排队消息" aria-label="停止会话">
                <Square size={12} fill="currentColor" strokeWidth={0} />
              </button>
            ) : (
              <button
                type="button"
                className="composer-icon-button send-btn"
                onClick={() => void submit()}
                disabled={(!draft.trim() && attachments.length === 0 && taskFiles.length === 0) || !selectableProviders.length || submitting || permissionSaving || routingBusy || synchronizationBlocked || !currentProvider}
                title={active?.executionPaused ? '会话已暂停；发送新消息后继续' : '发送'}
                aria-label={active?.executionPaused ? '发送消息并继续已暂停的会话' : '发送'}
              >
                {active?.executionPaused ? <Pause size={14} strokeWidth={2.2} /> : <ArrowUp size={15} strokeWidth={2.4} />}
              </button>
            )}
          </div>
        </div>
      </div>
      </div>
    </div>
  );
}

function TurnReconciliationPanel({
  turn,
  busy,
  onBusyChange,
  onSubmit,
}: {
  turn: AgentTurn;
  busy: boolean;
  onBusyChange: (busy: boolean) => void;
  onSubmit: (turnId: string, outcome: 'no_effect_applied' | 'effect_applied' | 'still_unknown', note: string) => Promise<boolean>;
}) {
  const [note, setNote] = useState('');
  const actions = [...(turn.runState.actions ?? []), ...(turn.runState.pendingActions ?? [])];
  const completedUnsafeEffect = actions.some((action) => action.status !== 'in_flight' && action.effect !== 'read' && action.effect !== 'external_read');
  const incompleteEffectClassification = turn.runState.completeness === 'degraded' || actions.some((action) => !action.effect);

  async function submit(outcome: 'no_effect_applied' | 'effect_applied' | 'still_unknown') {
    if (!note.trim() || busy) return;
    onBusyChange(true);
    try {
      if (await onSubmit(turn.id, outcome, note)) setNote('');
    } finally {
      onBusyChange(false);
    }
  }

  return (
    <section className="turn-reconciliation-panel" aria-labelledby={`reconcile-title-${turn.id}`}>
      <div className="turn-reconciliation-heading">
        <Shield size={16} aria-hidden="true" />
        <strong id={`reconcile-title-${turn.id}`}>外部操作结果需要核查</strong>
      </div>
      <p>任务停止时有工具调用尚未确认。检查本轮所有外部操作在邮件、文件、远端服务等实际目标上的状态后再选择；存在已完成的外部写入时，系统会禁止重放整轮任务。</p>
      {turn.reconciliationNote && <p>上次核查记录：{turn.reconciliationNote}</p>}
      {actions.length > 0 && (
        <ul className="turn-reconciliation-actions">
          {actions.map((action) => <li key={`${action.sequence}:${action.toolCallId}`}><code>{action.toolName || '未知工具'}</code><span>{action.effect || '副作用类型未知'} · {action.status}</span></li>)}
        </ul>
      )}
      {completedUnsafeEffect && <p>本轮已有已完成的写操作，不能重跑整轮；请确认实际结果后选择“已发生”或保持不确定。</p>}
      <label htmlFor={`reconcile-note-${turn.id}`}>核查依据</label>
      <textarea
        id={`reconcile-note-${turn.id}`}
        value={note}
        onChange={(event) => setNote(event.target.value)}
        maxLength={2000}
        placeholder="写明检查了什么，以及看到的实际状态。仍无法确定时不要授权重试。"
        disabled={busy}
      />
      <div className="turn-reconciliation-actions">
        <button type="button" disabled={busy || !note.trim() || completedUnsafeEffect || incompleteEffectClassification} onClick={() => void submit('no_effect_applied')}>确认全程无副作用，授权重试</button>
        <button type="button" disabled={busy || !note.trim()} onClick={() => void submit('effect_applied')}>确认本轮有副作用，禁止重放</button>
        <button type="button" disabled={busy || !note.trim()} onClick={() => void submit('still_unknown')}>仍不确定，保持锁定</button>
      </div>
    </section>
  );
}

function ActivityTrace({
  trace,
  turn,
  running = false,
}: {
  trace: TraceEvent[];
  turn?: AgentTurn;
  running?: boolean;
}) {
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    if (!running) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [running]);

  const events = trace;
  const startedAt = turn?.startedAt || events[0]?.createdAt;
  const terminal = [...events].reverse().find((event) => event.kind.startsWith('turn.') && event.kind !== 'turn.started' && event.kind !== 'turn.cancel_requested');
  const hasTerminalTurnEvent = events.some((event) => ['turn.completed', 'turn.incomplete', 'turn.failed', 'turn.cancelled', 'turn.interrupted'].includes(event.kind));
  const approvalRequest = hasTerminalTurnEvent ? undefined : [...events].reverse().find((event) => {
    if (event.kind !== 'approval.requested') return false;
    const approvalId = textDetail(event.details, 'id');
    return !events.some((candidate) => candidate.kind === 'approval.resolved' && textDetail(candidate.details, 'approvalId') === approvalId);
  });
  const status = approvalRequest ? '等待授权' : running ? (turn?.status === 'cancelling' ? '正在停止' : '运行中') : turnStatusLabel(turn?.status || terminal?.kind || 'completed');
  const metrics = asRecord(terminal?.details.metrics);
  let eventTokenCount = 0;
  let hasEventTokenCount = false;
  for (const event of events) {
    if (event.kind !== 'model.completed') continue;
    const usage = asRecord(event.details.usage);
    const total = typeof usage.totalTokens === 'number'
      ? usage.totalTokens
      : (typeof usage.promptTokens === 'number' ? usage.promptTokens : 0) + (typeof usage.completionTokens === 'number' ? usage.completionTokens : 0);
    if (typeof usage.totalTokens === 'number' || typeof usage.promptTokens === 'number' || typeof usage.completionTokens === 'number') {
      eventTokenCount += total;
      hasEventTokenCount = true;
    }
  }
  const hasTokenCount = typeof metrics.totalTokens === 'number' || hasEventTokenCount;
  const tokenCount = typeof metrics.totalTokens === 'number' ? metrics.totalTokens : eventTokenCount;
  const steps = events.reduce((max, event) => Math.max(max, typeof event.details.step === 'number' ? event.details.step : 0), 0);
  const endTime = turn?.completedAt || terminal?.createdAt || events[events.length - 1]?.createdAt;
  const endedAtMillis = endTime ? Date.parse(endTime) : Number.NaN;
  const startedAtMillis = startedAt ? Date.parse(startedAt) : Number.NaN;
  const elapsed = Number.isFinite(startedAtMillis)
    ? Math.max(0, (running || !Number.isFinite(endedAtMillis) ? now : endedAtMillis) - startedAtMillis)
    : 0;
  const activity = activityHeadline(events, running, turn?.status || terminal?.kind || '', approvalRequest);
  const toolRuns = buildToolRuns(events);

  return (
    <>
    <details className={`activity-trace ${running ? 'is-running' : ''}`}>
      <summary>
        <span className="activity-summary-main">
          {running && <span className="activity-live-dot" aria-hidden="true" />}
          <span className="run-summary-text">{activity}</span>
        </span>
        <span className="activity-summary-stats">
          <span>用时 {formatDuration(elapsed)}</span>
          <span>{hasTokenCount ? `消耗 ${formatExactNumber(tokenCount)} tokens` : running ? 'Token 统计中' : 'Token 用量不可用'}</span>
          <span>{steps} 步</span>
        </span>
        <ChevronDown size={14} strokeWidth={1.8} className="run-chevron" aria-hidden="true" />
      </summary>
      <div className="activity-trace-body">
        <div className="activity-trace-meta">
          <span>{startedAt ? `${formatClock(startedAt)} 开始` : '等待运行时事件'}</span>
          <span>{status}</span>
        </div>
        {toolRuns.length ? (
          <div className="tool-runs">
            {toolRuns.map((run) => <ToolRunDetail key={run.id} run={run} />)}
          </div>
        ) : events.length ? (
          <div className="activity-events compact-events">
            {events.filter((event) => event.kind === 'model.requested' || event.kind === 'model.completed' || event.kind.includes('failed')).map((event) => (
              <article key={event.id} className={eventTone(event.kind)}>
                <div className="activity-event-content">
                  <div className="activity-event-title"><b>{eventLabel(event.kind)}</b><span>{eventSummary(event)}</span></div>
            </div>
          </article>
          ))}
          </div>
        ) : (
          <p className="activity-empty">正在等待第一条运行事件…</p>
        )}
        {events.some((event) => event.kind.startsWith('approval.') || event.kind === 'tool.authorization_denied') && (
          <div className="activity-events compact-events approval-events">
            {events.filter((event) => event.kind.startsWith('approval.') || event.kind === 'tool.authorization_denied').map((event) => (
              <article key={event.id} className={eventTone(event.kind)}>
                <div className="activity-event-content"><div className="activity-event-title"><b>{eventLabel(event.kind)}</b><span>{eventSummary(event)}</span></div></div>
              </article>
            ))}
          </div>
        )}
      </div>
    </details>
    </>
  );
}

function PendingPermissionApproval({ approval, onResolved, sharedConversation }: { approval: ApprovalRequest; onResolved: () => void; sharedConversation: boolean }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  async function decide(choice: 'approve' | 'deny') {
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      const resolved = sharedConversation ? await request<ApprovalRequest>(`/shared/conversations/${encodeURIComponent(approval.conversationId)}/approvals/${encodeURIComponent(approval.id)}`, { method: 'POST', body: JSON.stringify({ choice }) }) : await resolveAgentApproval(approval.id, choice);
      const expectedStatus = choice === 'approve' ? 'approved' : 'denied';
      if (resolved.id !== approval.id || resolved.status !== expectedStatus) {
        throw new Error('权限决定未能保存');
      }
      onResolved();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : '提交权限决定失败');
    } finally {
      setBusy(false);
    }
  }

  function prettyValue(value: string) {
    try { return JSON.stringify(JSON.parse(value), null, 2); } catch { return value; }
  }

  return (
    <section className="approval-request-card" role="region" aria-label="等待处理的权限请求">
      <div className="approval-request-heading">
        <span className="approval-request-icon"><Shield size={16} strokeWidth={1.8} aria-hidden="true" /></span>
        <div className="approval-request-title">
          <b>需要批准一次工具调用</b>
          <span>{approval.toolName} · {permissionEffectLabel(approval.effect)}</span>
        </div>
        {approval.expiresAt && <span className="approval-request-expiry">截止 {formatClock(approval.expiresAt)}</span>}
      </div>
      {(approval.pluginId || approval.releaseId || approval.source || approval.resource) && (
        <div className="approval-request-target">
          {approval.pluginId && <span>{approval.pluginId}</span>}
          {approval.releaseId && <span>{approval.releaseId}</span>}
          {approval.source && <span>{approval.source}</span>}
          {approval.resource && <span>{approval.resource}</span>}
        </div>
      )}
      <p className="approval-request-reason">{approval.reason || permissionApprovalSummary(approval.effect)}</p>
      <details className="approval-request-payload" open={approval.toolName === 'exec_command'}>
        <summary>查看本次调用参数</summary>
        {approval.impact && <pre>{prettyValue(approval.impact)}</pre>}
        <pre>{prettyValue(approval.arguments)}</pre>
      </details>
      {error && <p className="approval-request-error" role="alert">{error}</p>}
      <div className="approval-request-actions">
        <button type="button" className="deny" disabled={busy} onClick={() => void decide('deny')}>拒绝</button>
        <button type="button" className="approve" disabled={busy} onClick={() => void decide('approve')}>{busy ? '处理中…' : '仅此次允许'}</button>
      </div>
    </section>
  );
}

type ToolRun = {
  id: string;
  name: string;
  step: number;
  argumentsValue: unknown;
  resultValue?: unknown;
  durationMillis?: number;
  ok?: boolean;
};

function buildToolRuns(events: TraceEvent[]): ToolRun[] {
  const runs = new Map<string, ToolRun>();
  for (const event of events) {
    if (event.kind !== 'tool.started' && event.kind !== 'tool.completed') continue;
    const id = textDetail(event.details, 'toolCallId') || event.id;
    const current = runs.get(id) || {
      id,
      name: textDetail(event.details, 'name') || 'tool',
      step: typeof event.details.step === 'number' ? event.details.step : 0,
      argumentsValue: undefined,
    };
    if (event.kind === 'tool.started') current.argumentsValue = event.details.arguments;
    if (event.kind === 'tool.completed') {
      current.resultValue = event.details.result;
      current.durationMillis = typeof event.details.durationMillis === 'number' ? event.details.durationMillis : undefined;
      current.ok = event.details.ok !== false;
    }
    runs.set(id, current);
  }
  return [...runs.values()];
}

function ToolRunDetail({ run }: { run: ToolRun }) {
  const args = asRecord(run.argumentsValue);
  const rawResult = asRecord(run.resultValue);
  const result = Object.prototype.hasOwnProperty.call(rawResult, 'result') ? rawResult.result : run.resultValue;
  const resultRecord = asRecord(result);
  const isShell = run.name === 'exec_command';
  const command = typeof args.cmd === 'string' ? args.cmd : '';
  const workdir = typeof args.workdir === 'string' ? args.workdir : '';
  const stdout = typeof resultRecord.stdout === 'string' ? resultRecord.stdout : '';
  const stderr = typeof resultRecord.stderr === 'string' ? resultRecord.stderr : '';
  const exitCode = typeof resultRecord.exitCode === 'number' ? resultRecord.exitCode : undefined;

  return (
    <details className={`tool-run ${run.ok === false ? 'is-failed' : ''}`}>
      <summary className="tool-run-summary">
        <span className="tool-run-name">{isShell ? 'Shell' : run.name}</span>
        <span className="tool-run-meta">第 {run.step || '—'} 步 · {run.ok === false ? '失败' : run.resultValue === undefined ? '运行中' : '完成'}{run.durationMillis !== undefined ? ` · ${formatDuration(run.durationMillis)}` : ''}</span>
        <ChevronDown size={13} strokeWidth={1.8} className="tool-run-chevron" aria-hidden="true" />
      </summary>
      <div className="tool-run-body">
        {isShell ? (
          <>
            {workdir && <div className="tool-workdir">工作目录 {workdir}</div>}
            {command && <pre className="tool-command"><span aria-hidden="true">$ </span>{command}</pre>}
            {stdout && <OutputBlock label="输出" value={stdout} />}
            {stderr && <OutputBlock label="错误输出" value={stderr} tone="error" />}
            {exitCode !== undefined && <div className={`tool-exit ${exitCode === 0 ? '' : 'error'}`}>退出码 {exitCode}{resultRecord.outTruncated === true ? ' · 输出已截断' : ''}</div>}
            {!command && run.argumentsValue !== undefined && <OutputBlock label="参数" value={formatTraceValue(run.argumentsValue)} />}
            {!stdout && !stderr && run.resultValue !== undefined && exitCode === undefined && <OutputBlock label="反馈" value={formatTraceValue(result)} />}
          </>
        ) : (
          <>
            {run.argumentsValue !== undefined && <OutputBlock label="参数" value={formatTraceValue(run.argumentsValue)} />}
            {run.resultValue !== undefined && <OutputBlock label="反馈" value={formatTraceValue(result)} tone={run.ok === false ? 'error' : undefined} />}
          </>
        )}
      </div>
    </details>
  );
}

function OutputBlock({ label, value, tone }: { label: string; value: string; tone?: 'error' }) {
  return (
    <div className={`tool-output ${tone === 'error' ? 'error' : ''}`}>
      <span>{label}</span>
      <pre>{value}</pre>
    </div>
  );
}

function formatTraceValue(value: unknown) {
  if (typeof value === 'string') return value;
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function textDetail(details: Record<string, unknown>, key: string) {
  return typeof details?.[key] === 'string' ? (details[key] as string) : '';
}

function approvalFromTraceEvents(events: TraceEvent[], conversationId: string): ApprovalRequest | null {
  const uniqueEvents = [...new Map(events.map((event) => [event.id, event])).values()]
    .sort((left, right) => Date.parse(left.createdAt) - Date.parse(right.createdAt) || left.sequence - right.sequence);
  const terminalTurnEvents = new Set(['turn.completed', 'turn.incomplete', 'turn.failed', 'turn.cancelled', 'turn.interrupted']);

  for (const event of [...uniqueEvents].reverse()) {
    if (event.kind !== 'approval.requested') continue;
    const details = event.details;
    const id = textDetail(details, 'id');
    const turnId = textDetail(details, 'turnId') || event.turnId;
    const expiresAt = textDetail(details, 'expiresAt');
    if (!id || !turnId || !expiresAt || (details.status !== undefined && details.status !== 'pending')) continue;
    if (Date.parse(expiresAt) <= Date.now()) return null;
    const resolved = uniqueEvents.some((candidate) => candidate.kind === 'approval.resolved' && textDetail(candidate.details, 'approvalId') === id);
    const turnFinished = uniqueEvents.some((candidate) => candidate.turnId === turnId && candidate.sequence > event.sequence && terminalTurnEvents.has(candidate.kind));
    if (resolved || turnFinished) return null;

    const profile = textDetail(details, 'permissionProfile');
    const permissionProfile: ConversationPermissionProfile = ['read_only', 'workspace_autonomous', 'request_approval', 'fully_autonomous'].includes(profile)
      ? profile as ConversationPermissionProfile
      : 'workspace_autonomous';
    const createdAt = textDetail(details, 'createdAt') || event.createdAt;
    return {
      id,
      conversationId: textDetail(details, 'conversationId') || conversationId,
      turnId,
      toolCallId: textDetail(details, 'toolCallId'),
      toolName: textDetail(details, 'toolName') || '工具调用',
      source: textDetail(details, 'source'),
      effect: textDetail(details, 'effect'),
      permissionProfile,
      pluginId: textDetail(details, 'pluginId') || undefined,
      releaseId: textDetail(details, 'releaseId') || undefined,
      resource: textDetail(details, 'resource') || undefined,
      impact: textDetail(details, 'impact') || undefined,
      reason: textDetail(details, 'reason'),
      arguments: textDetail(details, 'arguments'),
      status: 'pending',
      createdAt,
      expiresAt,
    };
  }
  return null;
}

function permissionEffectLabel(effect: string) {
  const labels: Record<string, string> = {
    read: '只读',
    workspace_write: '工作区写入',
    shell: 'Shell 命令',
    external_read: '访问外部服务',
    external_write: '修改外部服务',
    destructive: '删除或覆盖',
    sensitive: '安装或构建插件',
  };
  return labels[effect] || '影响未知';
}

function permissionApprovalSummary(effect: string) {
  const descriptions: Record<string, string> = {
    workspace_write: '这会修改工作区文件。',
    external_read: '这会向外部服务发送查询内容。',
    external_write: '这会修改外部服务中的数据。',
    shell: '这条命令请求了工作区写入或网络访问权限。批准仅适用于本次指定命令。',
    destructive: '这可能删除或覆盖数据。',
    sensitive: '这会安装或构建插件代码。',
    unknown: '这个工具的影响范围无法确认。',
  };
  return descriptions[effect] || '这个操作需要你决定是否继续。';
}

function turnStatusLabel(status: string) {
  const labels: Record<string, string> = {
	completed: '已完成',
	incomplete: '未完成',
    failed: '运行失败',
    cancelled: '已暂停',
	    interrupted: '已暂停',
	'turn.completed': '已完成',
	'turn.incomplete': '未完成',
    'turn.failed': '运行失败',
	    'turn.cancelled': '已暂停',
	    'turn.interrupted': '已暂停',
  };
  return labels[status] || '已结束';
}

function continuationUnavailableLabel(reason: string) {
  const labels: Record<string, string> = {
    continuation_checkpoint_missing: '没有可用的进度检查点',
    source_checkpoint_not_transferred: '本地历史已归档；云端可以基于聊天与文件继续，不能恢复本地进程检查点',
    runtime_state_not_resumable: '本轮依赖无法跨轮恢复的运行时状态或临时文件',
    continuation_not_at_safe_boundary: '停止时仍有未完成的模型或工具调用',
    snapshot_encryption_failed: '加密保存进度失败',
    snapshot_decryption_failed: '读取加密进度失败',
    snapshot_decode_failed: '进度格式无法读取',
    snapshot_not_at_safe_boundary: '进度检查点不在安全边界',
    snapshot_integrity_failed: '进度完整性检查失败',
    execution_binding_changed: '模型、Agent、权限、项目或工具发生变化',
    conversation_changed: '任务结束后会话已有新消息',
    user_started_new_task: '你选择了新任务，旧进度不能安全接续',
  };
  return labels[reason] ?? '运行环境或进度检查未通过';
}

function activityHeadline(events: TraceEvent[], running: boolean, turnStatus: string, approvalRequest?: TraceEvent) {
  if (approvalRequest) {
    const toolName = textDetail(approvalRequest.details, 'toolName');
    return toolName ? `等待批准 · ${toolName}` : '等待权限批准';
  }

  const terminal = [...events].reverse().find((event) => event.kind.startsWith('turn.') && event.kind !== 'turn.started' && event.kind !== 'turn.cancel_requested');
  if (terminal) {
    if (terminal.kind === 'turn.completed') return '已完成';
    if (terminal.kind === 'turn.cancelled' || terminal.kind === 'turn.interrupted') return '已暂停';
    if (terminal.kind === 'turn.failed') return '运行失败';
    if (terminal.kind === 'turn.incomplete') return '本轮结束，任务未完成';
  }
  if (!running) {
    if (turnStatus === 'completed') return '已完成';
    if (turnStatus === 'failed') return '运行失败';
    if (turnStatus === 'cancelled' || turnStatus === 'interrupted') return '已暂停';
    return '运行详情';
  }

  const latest = events[events.length - 1];
  if (!latest) return '正在启动 Agent';
  switch (latest.kind) {
    case 'turn.started': return '正在准备任务';
    case 'planner.requested': return '正在生成执行计划';
    case 'planner.completed': return '执行计划已就绪';
    case 'model.requested':
    case 'model.started': return '正在请求模型';
    case 'model.completed':
      return (typeof latest.details.toolCallCount === 'number' && latest.details.toolCallCount > 0)
        ? '模型已生成工具调用，正在执行'
        : '模型已返回，正在整理回复';
    case 'tools.dispatched': {
      const toolCount = typeof latest.details.toolCallCount === 'number' ? latest.details.toolCallCount : 0;
      return toolCount > 0 ? `正在执行 ${toolCount} 个工具` : '正在执行工具';
    }
    case 'tool.started': return `正在调用 ${textDetail(latest.details, 'name') || '工具'}`;
    case 'tool.completed': return `${textDetail(latest.details, 'name') || '工具'} 已完成，模型正在继续`;
    case 'tools.completed': return '工具已完成，正在整理结果';
    case 'context.compacted': return '正在整理对话上下文';
    case 'model.failed':
    case 'planner.failed': return '模型调用失败';
    case 'tool.authorization_denied': return '工具调用被权限规则拦截';
    default: return '模型正在处理请求';
  }
}

function permissionProfileLabel(profile: ConversationPermissionProfile) {
  if (profile === 'read_only') return '只读';
  if (profile === 'request_approval') return '请求批准';
  if (profile === 'fully_autonomous') return '完全自动';
  return '工作区自动';
}

function inboxTurnStatusLabel(status: string) {
  const labels: Record<string, string> = {
    completed: '消息已处理完成。',
    failed: '消息已开始处理，但运行失败。',
    cancelled: '消息已暂停。',
    interrupted: '消息已暂停，可从原始输入继续。',
  };
  return labels[status] || `消息状态：${status}`;
}

function formatDuration(milliseconds: number) {
  if (!Number.isFinite(milliseconds) || milliseconds < 1000) return `${Math.max(0, Math.round(milliseconds))} ms`;
  const seconds = Math.floor(milliseconds / 1000);
  if (seconds < 60) return `${seconds} 秒`;
  const minutes = Math.floor(seconds / 60);
  const rest = seconds % 60;
  return `${minutes} 分 ${rest} 秒`;
}

function formatCompactNumber(value: number) {
  return new Intl.NumberFormat('zh-CN', { notation: 'compact', maximumFractionDigits: 1 }).format(value);
}

function formatExactNumber(value: number) {
  return new Intl.NumberFormat('zh-CN').format(Math.max(0, Math.round(value)));
}

function formatClock(value: string) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return new Intl.DateTimeFormat('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit' }).format(date);
}

function eventLabel(value: string) {
  const labels: Record<string, string> = {
    idle: '空闲',
    checkpointed: '已保存',
    'turn.started': '任务开始',
	'turn.completed': '任务完成',
	'turn.incomplete': '本段停止，任务尚未完成',
	'turn.continuation_saved': '续跑进度已保存',
	'turn.continued': '从已保存进度继续',
	'turn.continuation_invalidated': '续跑进度不可用',
	'continuation.intent_classified': 'Agent 判断后续意图',
	'loop.stalled': '重复失败，已暂停',
	'loop.nudged': '检测到重复操作，已提醒 Agent 换方法',
    'turn.failed': '任务失败',
	    'turn.cancelled': '会话已暂停',
	    'turn.interrupted': '会话已暂停',
    'turn.cancel_requested': '正在停止任务',
    'model.requested': '正在请求模型',
    'model.started': '模型调用',
    'model.completed': '模型完成',
    'model.failed': '模型调用失败',
    'planner.requested': '正在请求规划',
    'planner.completed': '规划完成',
    'planner.failed': '规划失败',
    'tools.dispatched': '准备调用工具',
    'tools.completed': '工具批次完成',
    'tool.started': '工具调用',
    'tool.completed': '工具完成',
    'approval.requested': '等待用户授权',
    'approval.resolved': '用户已决定',
    'tool.authorization_denied': '调用已拦截',
    'context.compacted': '上下文已压缩',
    'provider.compatibility_warning': '模型兼容性提示',
    'loop.step_limit_reached': '达到步骤上限',
  };
  return labels[value] ?? value;
}

function eventTone(kind: string) {
  if (kind.includes('failed') || kind === 'tool.authorization_denied') return 'failed';
  if (kind.includes('cancelled') || kind.includes('warning')) return 'warning';
  if (kind.includes('completed')) return 'completed';
  return 'running';
}

function eventSummary(event: TraceEvent) {
  const details = event.details ?? {};
  const number = (key: string) => (typeof details[key] === 'number' ? (details[key] as number) : undefined);
  const text = (key: string) => (typeof details[key] === 'string' ? (details[key] as string) : '');
  const step = number('step');
  if (event.kind === 'model.requested')
    return `第 ${step ?? 1} 步 · ${number('messageCount') ?? 0} 条上下文 · ${number('toolDefinitionCount') ?? 0} 个可用工具`;
  if (event.kind === 'model.completed')
    return typeof details.durationMillis === 'number'
      ? `第 ${step ?? 1} 步 · ${number('toolCallCount') ?? 0} 个工具调用 · ${formatDuration(number('durationMillis') ?? 0)}`
      : `第 ${step ?? 1} 步 · ${number('toolCallCount') ?? 0} 个工具调用 · 输出 ${number('contentBytes') ?? 0} 字节`;
  if (event.kind === 'model.failed' || event.kind === 'planner.failed' || event.kind === 'turn.failed')
    return text('error') || '运行时未返回详细错误';
  if (event.kind === 'tool.started') {
    const argumentsRecord = asRecord(details.arguments);
    const command = typeof argumentsRecord.cmd === 'string' ? argumentsRecord.cmd : '';
    return command ? shortenLine(command, 180) : `${text('name') || '未命名工具'} · 第 ${step ?? 1} 步`;
  }
  if (event.kind === 'tool.completed')
    return `${text('name') || '未命名工具'} · ${details.ok === false ? '执行失败' : '执行成功'} · ${number('durationMillis') ?? 0} ms`;
  if (event.kind === 'approval.requested') return `${text('toolName') || '工具'} · ${text('effect') || '未知影响'} · 等待表单决定`;
  if (event.kind === 'approval.resolved') return `${text('decision') || '未知'} · ${text('status') || '状态已更新'}`;
  if (event.kind === 'tool.authorization_denied') return `${text('name') || '工具'} · ${text('reason') || '未通过当前会话权限策略'}`;
  if (event.kind === 'tools.dispatched' || event.kind === 'tools.completed')
    return `第 ${step ?? 1} 步 · ${number('toolCallCount') ?? 0} 个工具`;
	if (event.kind === 'context.compacted') {
	  if (details.scope === 'turn') {
		return `本轮工具轨迹由 ${formatCompactNumber(number('originalChars') ?? 0)} 字符压缩到 ${formatCompactNumber(number('compactedChars') ?? 0)} 字符`;
	  }
	  return `已压缩提炼 ${number('compactedMessages') || number('omittedMessages') || 0} 条早期对话记忆，保留最新 ${number('retainedMessages') ?? 0} 条`;
	}
  if (event.kind === 'provider.compatibility_warning') return text('message') || text('code') || '供应商兼容性提示';
  if (event.kind === 'turn.started') return `${number('messageCount') ?? 0} 条消息 · ${number('pinnedTools') ?? 0} 个固定工具`;
  if (event.kind === 'turn.completed') {
    const metrics = asRecord(details.metrics);
    const duration = typeof metrics.durationMillis === 'number' ? metrics.durationMillis : 0;
    return duration > 0 ? `结果已保存 · 总耗时 ${formatDuration(duration)}` : '结果已经保存到当前对话';
	}
	if (event.kind === 'continuation.intent_classified') {
		const decision = text('decision');
		if (decision === 'resume') return '将从保存的检查点继续';
		if (decision === 'new_task') return '将作为新任务处理';
		return '意图判断失败，未消费检查点';
	}
	if (event.kind === 'turn.incomplete') return '本段已停止，任务尚未完成';
  if (event.kind === 'turn.cancel_requested') return '正在等待当前操作安全结束';
  if (event.kind === 'turn.cancelled') return '用户停止了当前任务';
  return step ? `第 ${step} 步` : '运行状态已更新';
}

function shortenLine(value: string, maxLength: number) {
  const oneLine = value.replace(/\s+/g, ' ').trim();
  return oneLine.length > maxLength ? `${oneLine.slice(0, maxLength)}…` : oneLine;
}
