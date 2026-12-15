import { useCallback, useEffect, useRef, useState } from 'react';
import {
  Plus,
  MessageSquare,
  Wrench,
  BookOpen,
  Settings,
  PanelLeft,
  PanelRight,
  Send,
  Square,
  Trash2,
  Sun,
  Moon,
  FolderOpen,
  CloudUpload,
  Laptop,
  Cloud,
  KeyRound,
  Sparkles,
} from 'lucide-react';
import {
  apiFetch,
  streamChatTurn,
  type ChatMessageItem,
  type ChatSession,
  type ExperienceNote,
  type HealthInfo,
  type ProviderItem,
  type RuntimeNodeInfo,
  type ToolItem,
} from './api';
import { ChatMessageCard } from './components/ChatMessageCard';
import { RightPanel } from './components/RightPanel';
import { ToolsPage } from './views/ToolsPage';
import { NotesPage } from './views/NotesPage';
import { SettingsPage } from './views/SettingsPage';

type PageKey = 'chat' | 'tools' | 'notes' | 'settings';

const STARTER_PROMPTS = [
  '查看当前工作区有哪些文件，帮我整理一个项目说明文档',
  '写一个统计 CSV 数据均值和异常值的工具并挂载，然后帮我测试它',
  '制定一个 4 步任务计划，在工作区里创建一个小型的 Node.js 工具脚本并跑通测试',
];

export default function App() {
  const [dark, setDark] = useState<boolean>(() => localStorage.getItem('o_agent_theme') === 'dark');
  const [page, setPage] = useState<PageKey>('chat');
  const [sidebarOpen, setSidebarOpen] = useState(true);
  const [rightOpen, setRightOpen] = useState(false);

  const [health, setHealth] = useState<HealthInfo | null>(null);
  const [nodes, setNodes] = useState<RuntimeNodeInfo[]>([]);
  const [providers, setProviders] = useState<ProviderItem[]>([]);
  const [sessions, setSessions] = useState<ChatSession[]>([]);
  const [activeSessionId, setActiveSessionId] = useState<string | null>(null);
  const [messages, setMessages] = useState<ChatMessageItem[]>([]);
  const [tools, setTools] = useState<ToolItem[]>([]);
  const [notes, setNotes] = useState<ExperienceNote[]>([]);

  const [input, setInput] = useState('');
  const [selectedProviderId, setSelectedProviderId] = useState<string>('');
  const [selectedModel, setSelectedModel] = useState<string>('');
  const [streaming, setStreaming] = useState(false);
  const [streamingMsg, setStreamingMsg] = useState<ChatMessageItem | null>(null);
  const [editingWs, setEditingWs] = useState(false);
  const [wsInput, setWsInput] = useState('');
  const [toast, setToast] = useState<{ msg: string; err: boolean } | null>(null);

  const abortRef = useRef<AbortController | null>(null);
  const bottomRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    document.documentElement.classList.toggle('dark', dark);
    localStorage.setItem('o_agent_theme', dark ? 'dark' : 'light');
  }, [dark]);

  const showToast = useCallback((msg: string, err = false) => {
    setToast({ msg, err });
    setTimeout(() => setToast(null), 3800);
  }, []);

  const refreshGlobal = useCallback(async () => {
    try {
      const [h, n, p, s, t, no] = await Promise.all([
        apiFetch<HealthInfo>('/api/v2/health'),
        apiFetch<{ nodes: RuntimeNodeInfo[] }>('/api/v2/nodes'),
        apiFetch<{ providers: ProviderItem[] }>('/api/v2/providers'),
        apiFetch<{ sessions: ChatSession[] }>('/api/v2/sessions'),
        apiFetch<{ tools: ToolItem[] }>('/api/v2/tools'),
        apiFetch<{ notes: ExperienceNote[] }>('/api/v2/notes'),
      ]);
      setHealth(h);
      setNodes(n.nodes);
      setProviders(p.providers);
      setSessions(s.sessions);
      setTools(t.tools);
      setNotes(no.notes);
      if (p.providers.length > 0) {
        const currentProv = p.providers.find((x) => x.id === selectedProviderId) ?? p.providers[0];
        if (!selectedProviderId || !p.providers.some((x) => x.id === selectedProviderId)) {
          setSelectedProviderId(currentProv.id);
          setSelectedModel(currentProv.model || currentProv.enabledModels[0] || '');
        } else {
          const validModels = currentProv.enabledModels.length > 0 ? currentProv.enabledModels : [currentProv.model];
          if (!selectedModel || !validModels.includes(selectedModel)) {
            setSelectedModel(currentProv.model || validModels[0] || '');
          }
        }
      } else {
        setSelectedProviderId('');
        setSelectedModel('');
      }
    } catch {
      // ignore network blips
    }
  }, [selectedProviderId, selectedModel]);

  const loadSessionDetail = useCallback(async (id: string) => {
    try {
      const res = await apiFetch<{ session: ChatSession; messages: ChatMessageItem[] }>(`/api/v2/sessions/${id}`);
      setMessages(res.messages);
      setSessions((prev) => prev.map((s) => (s.id === id ? res.session : s)));
      if (res.session.providerId) setSelectedProviderId(res.session.providerId);
      if (res.session.model) setSelectedModel(res.session.model);
    } catch {
      // ignore
    }
  }, []);

  useEffect(() => {
    void refreshGlobal();
  }, [refreshGlobal]);

  useEffect(() => {
    if (activeSessionId) {
      void loadSessionDetail(activeSessionId);
    } else {
      setMessages([]);
    }
  }, [activeSessionId, loadSessionDetail]);

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [messages.length, streamingMsg?.content, streamingMsg?.toolCalls.length]);

  const activeSession = sessions.find((s) => s.id === activeSessionId) ?? null;

  async function createNewSession(): Promise<ChatSession> {
    const res = await apiFetch<{ session: ChatSession }>('/api/v2/sessions', {
      method: 'POST',
      body: JSON.stringify({
        providerId: selectedProviderId || undefined,
        model: selectedModel || undefined,
      }),
    });
    setSessions((prev) => [res.session, ...prev]);
    setActiveSessionId(res.session.id);
    setMessages([]);
    setPage('chat');
    return res.session;
  }

  async function handleSend(overrideText?: string) {
    const text = (overrideText ?? input).trim();
    if (!text || streaming) return;

    if (providers.length === 0) {
      showToast('请先配置一个大模型 API Key', true);
      setPage('settings');
      return;
    }

    setInput('');
    setStreaming(true);

    try {
      const session = activeSession ?? (await createNewSession());
      const ctrl = new AbortController();
      abortRef.current = ctrl;

      let draft: ChatMessageItem = {
        id: 'streaming_draft',
        sessionId: session.id,
        role: 'assistant',
        content: '',
        reasoning: '',
        toolCalls: [],
        createdAt: new Date().toISOString(),
      };
      setStreamingMsg(draft);

      await streamChatTurn(
        session.id,
        {
          content: text,
          providerId: selectedProviderId || undefined,
          model: selectedModel || undefined,
        },
        (ev) => {
          if (ev.type === 'user_message') {
            setMessages((prev) => [...prev, ev.message]);
          } else if (ev.type === 'reasoning_delta') {
            draft = { ...draft, reasoning: (draft.reasoning ?? '') + ev.delta };
            setStreamingMsg(draft);
          } else if (ev.type === 'text_delta') {
            draft = { ...draft, content: draft.content + ev.delta };
            setStreamingMsg(draft);
          } else if (ev.type === 'tool_start') {
            draft = { ...draft, toolCalls: [...draft.toolCalls, ev.tool] };
            setStreamingMsg(draft);
          } else if (ev.type === 'tool_result') {
            draft = {
              ...draft,
              toolCalls: draft.toolCalls.map((t) => (t.id === ev.tool.id ? ev.tool : t)),
            };
            setStreamingMsg(draft);
          } else if (ev.type === 'plan_update') {
            setSessions((prev) =>
              prev.map((s) => (s.id === session.id ? { ...s, planSteps: ev.steps } : s)),
            );
            setRightOpen(true);
          } else if (ev.type === 'capability_created') {
            showToast(`助手现场创建并挂载了新工具：${ev.capability.name}`);
            void refreshGlobal();
          } else if (ev.type === 'done') {
            setStreamingMsg(null);
            setMessages((prev) => [...prev, ev.message]);
            void refreshGlobal();
            void loadSessionDetail(session.id);
          } else if (ev.type === 'error') {
            showToast(ev.error, true);
          }
        },
        ctrl.signal,
      );
    } catch (err) {
      if (!(err instanceof Error && err.name === 'AbortError')) {
        showToast(err instanceof Error ? err.message : String(err), true);
      }
    } finally {
      setStreaming(false);
      setStreamingMsg(null);
      abortRef.current = null;
    }
  }

  async function handleStop() {
    abortRef.current?.abort();
    if (activeSessionId) {
      await apiFetch(`/api/v2/sessions/${activeSessionId}/stop`, { method: 'POST' }).catch(() => {});
    }
  }

  async function handleRewind(messageId: string) {
    if (!activeSessionId) return;
    try {
      const res = await apiFetch<{ messages: ChatMessageItem[]; restoredFiles: boolean }>(
        `/api/v2/sessions/${activeSessionId}/rewind`,
        { method: 'POST', body: JSON.stringify({ messageId }) },
      );
      setMessages(res.messages);
      showToast(res.restoredFiles ? '已撤回该轮对话并还原工作区文件快照' : '已撤回该轮对话');
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), true);
    }
  }

  async function handleSummarizeNote() {
    if (!activeSessionId) return;
    try {
      await apiFetch(`/api/v2/sessions/${activeSessionId}/summarize-note`, { method: 'POST' });
      await refreshGlobal();
      showToast('已自动提炼并保存到「经验笔记」');
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), true);
    }
  }

  async function handleHandoff() {
    if (!activeSession) return;
    try {
      const target = nodes.find((n) => n.nodeId !== activeSession.executionNodeId) ?? nodes[0];
      const res = await apiFetch<{ session: ChatSession; fileCount: number }>(
        `/api/v2/sessions/${activeSession.id}/handoff`,
        { method: 'POST', body: JSON.stringify({ targetNodeId: target?.nodeId }) },
      );
      await refreshGlobal();
      setActiveSessionId(res.session.id);
      showToast(`已将对话与 ${res.fileCount} 个工作区文件完整接管到新会话`);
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
      if (picked) {
        await handleSaveWorkspace(picked);
      }
      return;
    }
    setWsInput(activeSession.workspaceDir);
    setEditingWs(true);
  }

  async function handleDeleteSession(id: string) {
    await apiFetch(`/api/v2/sessions/${id}`, { method: 'DELETE' });
    setSessions((prev) => prev.filter((s) => s.id !== id));
    if (activeSessionId === id) {
      setActiveSessionId(null);
      setMessages([]);
    }
  }

  const activeNode = nodes.find((n) => n.nodeId === (activeSession?.executionNodeId ?? health?.runtime.nodeId));

  return (
    <div className="h-screen w-screen overflow-hidden flex bg-white dark:bg-[#141417] text-zinc-900 dark:text-zinc-100">
      {/* Left Minimal Sidebar */}
      {sidebarOpen && (
        <aside className="w-64 shrink-0 border-r border-zinc-200 dark:border-zinc-800 bg-[#f7f7f8] dark:bg-[#0e0e11] flex flex-col">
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
              onClick={() => void createNewSession()}
              className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 text-xs font-medium hover:bg-zinc-100 dark:hover:bg-zinc-800 transition shadow-2xs"
            >
              <Plus className="w-3.5 h-3.5" />
              新对话
            </button>
          </div>

          {/* Sessions List */}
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
                      className="opacity-0 group-hover:opacity-100 p-1 rounded hover:text-rose-500 transition"
                    >
                      <Trash2 className="w-3 h-3" />
                    </button>
                  </div>
                );
              })
            )}
          </div>

          {/* Bottom Clean Navigation */}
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
                经验笔记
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
            </div>
          </div>
        </aside>
      )}

      {/* Main Content */}
      <div className="flex-1 flex flex-col min-w-0">
        {/* Clean Minimal Header */}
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
                {activeSession && (
                  editingWs ? (
                    <div className="flex items-center gap-1">
                      <input
                        value={wsInput}
                        onChange={(e) => setWsInput(e.target.value)}
                        onKeyDown={(e) => e.key === 'Enter' && void handleSaveWorkspace()}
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
            <div className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-zinc-100 dark:bg-zinc-900 text-xs text-zinc-600 dark:text-zinc-300">
              {activeNode?.kind === 'cloud' ? (
                <Cloud className="w-3.5 h-3.5 text-sky-500" />
              ) : (
                <Laptop className="w-3.5 h-3.5 text-emerald-500" />
              )}
              <span>{activeNode?.name ?? '本地运行'}</span>
            </div>

            {page === 'chat' && activeSession && (
              <>
                <button
                  type="button"
                  onClick={handleHandoff}
                  className="hidden sm:inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg border border-zinc-200 dark:border-zinc-800 text-xs text-zinc-600 dark:text-zinc-300 hover:bg-zinc-100 dark:hover:bg-zinc-800 transition"
                  title="复制当前上下文与工作区文件并移交继续运行"
                >
                  <CloudUpload className="w-3.5 h-3.5" />
                  接管继续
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
                  <span className="hidden sm:inline">文件与步骤</span>
                </button>
              </>
            )}
          </div>
        </header>

        {/* Body */}
        <div className="flex-1 flex min-h-0">
          <div className="flex-1 overflow-y-auto flex flex-col min-w-0">
            {page === 'tools' && <ToolsPage tools={tools} onRefresh={refreshGlobal} onToast={showToast} />}
            {page === 'notes' && <NotesPage notes={notes} onRefresh={refreshGlobal} onToast={showToast} />}
            {page === 'settings' && (
              <SettingsPage providers={providers} nodes={nodes} onRefresh={refreshGlobal} onToast={showToast} />
            )}

            {page === 'chat' && (
              <div className="flex-1 flex flex-col min-h-0">
                {/* Chat Messages Stream */}
                <div className="flex-1 overflow-y-auto px-4 py-6">
                  <div className="max-w-3xl mx-auto space-y-6">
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
                            我可以直接读写工作区文件、运行命令、现场编写新工具，并在你需要时支持随时撤回或云端接管。
                          </p>
                        </div>

                        {providers.length === 0 ? (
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
                            onRewind={handleRewind}
                            onSaveNote={handleSummarizeNote}
                          />
                        ))}
                        {streamingMsg && <ChatMessageCard message={streamingMsg} isStreaming />}
                      </>
                    )}
                    <div ref={bottomRef} />
                  </div>
                </div>

                {/* Clean Floating Composer */}
                <div className="px-4 pb-5 pt-2 shrink-0">
                  <div className="max-w-3xl mx-auto rounded-2xl border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 shadow-sm focus-within:border-zinc-400 dark:focus-within:border-zinc-600 transition p-3">
                    <textarea
                      value={input}
                      onChange={(e) => setInput(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' && !e.shiftKey) {
                          e.preventDefault();
                          void handleSend();
                        }
                      }}
                      rows={2}
                      placeholder="输入任务或问题，Enter 发送，Shift + Enter 换行..."
                      className="w-full resize-none bg-transparent text-sm text-zinc-900 dark:text-zinc-100 placeholder:text-zinc-400 focus:outline-none px-1"
                    />
                    <div className="flex items-center justify-between pt-2 mt-1 border-t border-zinc-100 dark:border-zinc-800/80">
                      <div className="flex items-center gap-2">
                        <select
                          value={selectedProviderId && selectedModel ? `${selectedProviderId}::${selectedModel}` : ''}
                          onChange={(e) => {
                            const [provId, ...modelParts] = e.target.value.split('::');
                            const modelId = modelParts.join('::');
                            if (provId && modelId) {
                              setSelectedProviderId(provId);
                              setSelectedModel(modelId);
                              if (activeSession) {
                                void apiFetch(`/api/v2/sessions/${activeSession.id}`, {
                                  method: 'PATCH',
                                  body: JSON.stringify({ providerId: provId, model: modelId }),
                                });
                              }
                            }
                          }}
                          className="text-xs bg-zinc-100 dark:bg-zinc-800 text-zinc-700 dark:text-zinc-200 rounded-lg px-2.5 py-1.5 focus:outline-none max-w-[280px] truncate"
                        >
                          {providers.length === 0 ? (
                            <option value="">未配置模型</option>
                          ) : (
                            providers.map((p) => {
                              const enabledOpts =
                                p.models?.length > 0
                                  ? p.models.filter((m) => m.enabled)
                                  : (p.enabledModels?.length ? p.enabledModels : [p.model]).map((id) => ({
                                      id,
                                      displayName: undefined,
                                    }));
                              return (
                                <optgroup key={p.id} label={p.name}>
                                  {enabledOpts.map((m) => (
                                    <option key={`${p.id}::${m.id}`} value={`${p.id}::${m.id}`}>
                                      {m.displayName ? `${m.displayName} (${m.id})` : m.id}
                                    </option>
                                  ))}
                                </optgroup>
                              );
                            })
                          )}
                        </select>
                      </div>

                      {streaming ? (
                        <button
                          type="button"
                          onClick={handleStop}
                          className="w-8 h-8 rounded-xl bg-zinc-900 dark:bg-zinc-100 text-white dark:text-zinc-900 flex items-center justify-center hover:opacity-90 transition"
                          title="停止生成"
                        >
                          <Square className="w-3.5 h-3.5 fill-current" />
                        </button>
                      ) : (
                        <button
                          type="button"
                          onClick={() => void handleSend()}
                          disabled={!input.trim()}
                          className="w-8 h-8 rounded-xl bg-zinc-900 dark:bg-zinc-100 text-white dark:text-zinc-900 disabled:opacity-30 flex items-center justify-center hover:opacity-90 transition"
                          title="发送"
                        >
                          <Send className="w-3.5 h-3.5" />
                        </button>
                      )}
                    </div>
                  </div>
                </div>
              </div>
            )}
          </div>

          {/* Right Collapsible Panel (Files & Plan Steps) */}
          {page === 'chat' && rightOpen && activeSession && (
            <RightPanel session={activeSession} onClose={() => setRightOpen(false)} />
          )}
        </div>
      </div>

      {/* Toast */}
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
