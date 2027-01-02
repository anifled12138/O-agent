/// <reference types="vite/client" />
import { isResumeAction, noticeText, splitNotice } from '../runNotice';
import { steeringHistory, steeringStream } from '../steeringTimeline';
import { MessageHistory } from './MessageHistory';
import { ConversationRail } from './ConversationRail';
import { useMemo, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { AlertTriangle, ChevronDown, ChevronRight, Compass, KeyRound, Play, Sparkles, X } from 'lucide-react';
import type {
  ChatMessageItem,
  ChatSession,
  ContextStats,
  ExperienceNote,
  MessageAttachment,
  PendingApproval,
  PendingQuestion,
  PermissionProfile,
  ProviderItem,
  SteeringMessageView,
  WorkspaceFile,
} from '../../api';
import type { CompactSavingsView, PendingEffect } from '../../state/useActiveSession';
import { forkSessionWithHandoff, type WorkspaceProjectContextView } from '../../services/workbenchApi';
import { ChatMessageCard, hasWriteGuard, type MessagePluginHostContext } from '../ChatMessageCard';
import { ApprovalCard } from '../ApprovalCard';
import { AskUserCard } from '../AskUserCard';
import { MinimalComposer } from './MinimalComposer';

// Import only the pure classifier. The runtime's type graph depends on server packages
// whose declarations aren't built yet when CI typechecks the browser workspace.
const [classifySteeringIntent] = Object.values(import.meta.glob<(content: string) => string>(
  '../../../../../packages/runtime/src/steering-intent.ts',
  { eager: true, import: 'classifySteeringIntent' },
));

const STARTER_PROMPTS = [
  {
    title: '梳理架构',
    prompt: '查看当前工作区结构，梳理架构并制定验收契约',
  },
  {
    title: '开发自测',
    prompt: '实现一个带测试的页面功能，启动服务并用浏览器自查修复',
  },
  {
    title: '自举工具',
    prompt: '编写一个分析 CSV 异常值与均值的工具并挂载测试',
  },
];

function hasSteeringGuard(pending: SteeringMessageView[], messages: ChatMessageItem[]) {
  const forbidsWrite = (item: SteeringMessageView | ChatMessageItem) =>
    hasWriteGuard(item) || classifySteeringIntent(item.content) === 'forbid_constraint';
  if (pending.some(item => item.mode === 'steer' && item.source !== 'async' && forbidsWrite(item))) return true;
  // Consumed steering keeps its inbox ID. Stop at the original prompt or the preceding turn.
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (message.role !== 'user' || !message.id.startsWith('steer_')) break;
    if (forbidsWrite(message)) return true;
  }
  return false;
}

export function ChatStage({
  showWelcome,
  providers,
  modelOrder,
  activeSession,
  messages,
  streaming,
  streamingMsg,
  pendingApprovals,
  pendingQuestions,
  input,
  onInputChange,
  attachments,
  uploadingFiles,
  onAddFiles,
  onRemoveAttachment,
  selectedProviderId,
  selectedModel,
  turnEffort,
  effortByModel,
  onTurnEffort,
  onSelectModel,
  permissionProfile,
  onChangePermission,
  contextStats,
  lastCompactSavings,
  compacting,
  onCompact,
  onCompressAt,
  savingCompressAt,
  onSend,
  onStop,
  onSteer,
  onUpdateSteer,
  onDeleteSteer,
  onPromoteInterruptSteer,
  pendingSteering,
  onEditResend,
  onRewind,
  onFork,
  onSaveNote,
  onResolveApproval,
  onAnswerQuestion,
  workspaceFiles,
  workspaceContext,
  notes,
  runtimeKind,
  pluginCtx,
  onGoSettings,
  onOpenOnboarding,
  onRunSlashCommand,
}: {
  showWelcome: boolean;
  providers: ProviderItem[];
  modelOrder: string[];
  activeSession: ChatSession | null;
  messages: ChatMessageItem[];
  streaming: boolean;
  streamingMsg: ChatMessageItem | null;
  pendingApprovals: PendingApproval[];
  pendingQuestions: PendingQuestion[];
  effects?: { session: string; rows: PendingEffect[] };
  resolvingEffect: boolean;
  input: string;
  onInputChange: (val: string) => void;
  attachments: MessageAttachment[];
  uploadingFiles: boolean;
  onAddFiles: (files: File[], replaceId?: string) => Promise<boolean>;
  onRemoveAttachment: (id: string) => void;
  selectedProviderId: string;
  selectedModel: string;
  turnEffort: string;
  effortByModel?: Record<string, string>;
  onTurnEffort: (val: string) => void;
  onSelectModel: (providerId: string, modelId: string) => void;
  permissionProfile: PermissionProfile;
  onChangePermission: (profile: PermissionProfile) => void;
  contextStats: ContextStats | null;
  lastCompactSavings?: CompactSavingsView | null;
  compacting: boolean;
  onCompact: (focus?: string) => void;
  onCompressAt: (value: number | null) => void;
  savingCompressAt: boolean;
  onSend: (overrideText?: string, options?: { taskMode?: 'continue' | 'new' }) => void;
  onStop: () => void;
  onSteer: (content: string, mode: 'steer' | 'follow_up' | 'interrupt') => Promise<boolean>;
  onUpdateSteer?: (
    steerId: string,
    patch: { content?: string; mode?: 'steer' | 'follow_up'; expectedRevision?: number },
  ) => Promise<boolean>;
  onDeleteSteer?: (steerId: string) => Promise<boolean>;
  onPromoteInterruptSteer?: (steerId: string, expectedRevision?: number) => Promise<boolean>;
  pendingSteering: SteeringMessageView[];
  onEditResend: (messageId: string, newContent: string) => void;
  onRewind: (messageId: string) => void;
  onFork: (messageId: string) => void;
  onSaveNote: () => void;
  onResolveApproval: (id: string, decision: 'allow' | 'allow_auto' | 'allow_tool' | 'deny') => Promise<void>;
  onAnswerQuestion: (id: string, answer: string) => Promise<void>;
  onResolveEffect?: (sessionId: string, invocation: string, outcome: string, note: string) => Promise<void>;
  workspaceFiles: WorkspaceFile[];
  workspaceContext: WorkspaceProjectContextView;
  notes: ExperienceNote[];
  runtimeKind: 'cloud' | 'local';
  pluginCtx?: MessagePluginHostContext;
  onGoSettings: () => void;
  onOpenOnboarding: () => void;
  onRunSlashCommand: (commandId: string) => void;
}) {
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const stageRef = useRef<HTMLDivElement | null>(null);
  const bottomRef = useRef<HTMLDivElement | null>(null);
  const stickToBottomRef = useRef(true);
  // onSend is fire-and-forget. Wait for the server's user_message before acknowledging a card.
  const pendingAction = useRef<{
    prompt: string;
    previousIds: Set<string>;
    resolve: (accepted: boolean) => void;
  } | null>(null);
  useLayoutEffect(() => () => {
    pendingAction.current?.resolve(false);
    pendingAction.current = null;
  }, [activeSession?.id]);

  useLayoutEffect(() => {
    const pending = pendingAction.current;
    if (!pending) return;
    const accepted = messages.some(message =>
      message.role === 'user' && message.content === pending.prompt &&
      !pending.previousIds.has(message.id));
    if (accepted || !streaming) {
      pendingAction.current = null;
      pending.resolve(accepted);
    }
  }, [messages, streaming]);

  const handleArtifactAction = useCallback(async (prompt: string) => {
    if (streaming) return onSteer(prompt, 'steer');
    if (pendingAction.current) return false;
    if (!providers.length) {
      onSend(prompt); // Use the composer's missing-provider guidance.
      return false;
    }
    return new Promise<boolean>((resolve, reject) => {
      pendingAction.current = { prompt, previousIds: new Set(messages.map(message => message.id)), resolve };
      try {
        onSend(prompt);
      } catch (error) {
        pendingAction.current = null;
        reject(error);
      }
    });
  }, [messages, onSend, onSteer, providers.length, streaming]);
  const onArtifactAction = activeSession ? handleArtifactAction : undefined;
  const [showCompactedSummary, setShowCompactedSummary] = useState(false);
  const [forking, setForking] = useState(false);
  const [forkError, setForkError] = useState('');
  const pendingFork = useRef<ReturnType<typeof forkSessionWithHandoff> | null>(null);
  const hasDraft = !!input || attachments.length > 0 || uploadingFiles;
  const draftRef = useRef(hasDraft);
  useLayoutEffect(() => { draftRef.current = hasDraft; }, [hasDraft]);
  useEffect(() => {
    // The parent registers its focus listener in a passive effect on mount.
    const sessionId = history.state?.handoffSessionId;
    if (!sessionId) return;
    let mounted = true;
    queueMicrotask(() => {
      if (mounted) window.dispatchEvent(new CustomEvent('desktop:focus-session', { detail: { sessionId } }));
    });
    return () => { mounted = false; };
  }, []);

  useLayoutEffect(() => {
    setForkError('');
    setForking(false);
    const id = activeSession?.id;
    return () => {
      pendingFork.current = null;
      if (id && history.state?.handoffSessionId === id) {
        history.replaceState({ ...history.state, handoffSessionId: null }, '');
      }
    };
  }, [activeSession?.id]);

  async function handleHandoff(sessionId: string) {
    if (pendingFork.current || hasDraft) return;
    const request = forkSessionWithHandoff(sessionId);
    pendingFork.current = request;
    setForkError('');
    setForking(true);
    try {
      const { session } = await request;
      if (pendingFork.current !== request) return;
      if (draftRef.current) {
        throw new Error(`已创建「${session.title}」。请先处理草稿，再刷新页面打开交接会话。`);
      }
      // Focus alone cannot add a new session to the workbench's global list.
      history.replaceState({ ...history.state, handoffSessionId: session.id }, '');
      location.reload();
    } catch (error) {
      if (pendingFork.current !== request) return;
      pendingFork.current = null;
      setForking(false);
      setForkError(error instanceof Error ? error.message : String(error));
    }
  }
  const [jumpTarget, setJumpTarget] = useState<{ id: string; nonce: number } | null>(null);

  // The history owns the scrollbar. Match its usable width without clipping composer popovers.
  useLayoutEffect(() => {
    const history = scrollRef.current!;
    const stage = stageRef.current!;
    let lastWidth = -1;
    const syncWidth = () => {
      const next = history.offsetWidth - history.clientWidth;
      if (next === lastWidth) return;
      lastWidth = next;
      stage.style.setProperty('--oa-chat-scrollbar', `${next}px`);
    };
    syncWidth();
    const observer = new ResizeObserver(syncWidth);
    observer.observe(history);
    return () => observer.disconnect();
  }, []);

  const handleJumpToMessage = useCallback((messageId: string) => {
    stickToBottomRef.current = false;
    setJumpTarget((prev) => ({ id: messageId, nonce: (prev?.nonce ?? 0) + 1 }));
  }, []);

  useLayoutEffect(() => {
    stickToBottomRef.current = true;
    setShowCompactedSummary(false);
    setJumpTarget(null);
  }, [activeSession?.id]);

  useLayoutEffect(() => {
    if (!stickToBottomRef.current) return;
    bottomRef.current?.scrollIntoView({ behavior: 'auto' });
  }, [
    activeSession?.id,
    messages.length,
    streamingMsg?.content,
    streamingMsg?.reasoning,
    streamingMsg?.toolCalls.length,
    pendingApprovals.length,
    pendingQuestions.length,
    streaming,
  ]);

  const [dismissed, setDismissed] = useState<string>();
  const settledHistory = useMemo(() => steeringHistory(messages).flatMap((item, index, ordered) => {
    if (isResumeAction(item, ordered[index - 1])) return [];
    const { message } = splitNotice(item);
    return message ? [message] : [];
  }), [messages]);
  const last = messages.at(-1);
  const noticeKey = activeSession?.id + '/' + last?.id;
  const paused = activeSession && !streaming && dismissed !== noticeKey &&
    ['interrupted', 'budget_exhausted', 'error'].includes(activeSession.status);
  const reason = activeSession?.lastPauseReason || (last && splitNotice(last).reason);
  const display = useMemo(() => steeringStream(settledHistory, streamingMsg), [settledHistory, streamingMsg]);

  return (
    <div ref={stageRef} className="flex-1 flex flex-col min-h-0">
      <div className="relative flex-1 min-h-0 flex flex-col">
        <ConversationRail
          messages={display.history}
          scrollRef={scrollRef}
          onJumpToMessage={handleJumpToMessage}
        />
        <div
          ref={scrollRef}
          onScroll={(e) => {
            const el = e.currentTarget;
            stickToBottomRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
          }}
          className="oa-chat-gutter oa-chat-scrollport flex-1 overflow-y-auto [scrollbar-gutter:stable] pt-6"
        >
        <div className="oa-chat-column space-y-6">
          {activeSession?.compactedSummary && (
            <div className="rounded-xl border border-zinc-200/80 dark:border-zinc-800 bg-zinc-50/80 dark:bg-zinc-900/60 text-xs text-zinc-500 dark:text-zinc-400 overflow-hidden">
              <button
                type="button"
                onClick={() => setShowCompactedSummary((v) => !v)}
                className="w-full px-3.5 py-2.5 flex items-center justify-between gap-2 text-left hover:bg-zinc-100/70 dark:hover:bg-zinc-800/40 transition"
              >
                <div className="min-w-0 truncate">
                  <span className="font-medium text-zinc-700 dark:text-zinc-300">上下文摘要：</span>
                  <span className="ml-1">
                    {activeSession.compactedSummary.replace(/\s+/g, ' ').slice(0, 120)}
                    {activeSession.compactedSummary.length > 120 ? '…' : ''}
                  </span>
                </div>
                <span className="inline-flex items-center gap-1 text-[11px] text-zinc-400 shrink-0">
                  {showCompactedSummary ? '收起' : '展开'}
                  {showCompactedSummary ? (
                    <ChevronDown className="w-3.5 h-3.5" />
                  ) : (
                    <ChevronRight className="w-3.5 h-3.5" />
                  )}
                </span>
              </button>
              {showCompactedSummary && (
                <pre className="px-3.5 py-2.5 border-t border-zinc-200/70 dark:border-zinc-800 bg-white/70 dark:bg-zinc-950/60 text-[11px] font-mono leading-relaxed text-zinc-600 dark:text-zinc-300 whitespace-pre-wrap break-words max-h-64 overflow-y-auto">
                  {activeSession.compactedSummary}
                </pre>
              )}
            </div>
          )}

          {showWelcome && !activeSession && messages.length === 0 && !streamingMsg ? (
            <div className="pt-14 pb-6 space-y-8 text-center">
              <div className="space-y-2">
                <div className="w-10 h-10 rounded-2xl bg-zinc-900 dark:bg-zinc-100 text-white dark:text-zinc-900 flex items-center justify-center mx-auto shadow-xs">
                  <Sparkles className="w-5 h-5" />
                </div>
                <h1 className="text-xl font-semibold tracking-tight text-zinc-900 dark:text-zinc-100">
                  开始新任务
                </h1>
                <p className="text-xs text-zinc-400">
                  @ 引用文件  / 快捷指令  Ctrl+K 搜索
                </p>
              </div>

              {providers.length === 0 ? (
                <div className="max-w-sm mx-auto rounded-2xl border border-zinc-200 dark:border-zinc-800 bg-zinc-50/70 dark:bg-zinc-900/50 p-5 text-left space-y-3">
                  <div className="flex items-center gap-2 text-sm font-medium text-zinc-900 dark:text-zinc-100">
                    <KeyRound className="w-4 h-4 text-zinc-500" />
                    尚未配置模型
                  </div>
                  <p className="text-xs text-zinc-500 dark:text-zinc-400">
                    连接 API Key 或本机 Ollama 即可开始。
                  </p>
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      onClick={onGoSettings}
                      className="px-3.5 py-1.5 rounded-xl bg-zinc-900 dark:bg-zinc-100 text-white dark:text-zinc-900 text-xs font-medium"
                    >
                      配置模型
                    </button>
                    <button
                      type="button"
                      onClick={onOpenOnboarding}
                      className="inline-flex items-center gap-1 px-3 py-1.5 rounded-xl border border-zinc-200 dark:border-zinc-700 text-xs text-zinc-700 dark:text-zinc-300"
                    >
                      <Compass className="w-3.5 h-3.5" />
                      引导
                    </button>
                  </div>
                </div>
              ) : (
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5 text-left">
                  {STARTER_PROMPTS.map((item) => (
                    <button
                      key={item.title}
                      type="button"
                      onClick={() => onSend(item.prompt)}
                      className="rounded-2xl border border-zinc-200/90 dark:border-zinc-800 bg-zinc-50/60 dark:bg-[#16161a] hover:border-zinc-300 dark:hover:border-zinc-700 hover:bg-zinc-100/70 dark:hover:bg-zinc-900 p-3.5 space-y-1.5 transition"
                    >
                      <div className="text-xs font-semibold text-zinc-900 dark:text-zinc-100">{item.title}</div>
                      <div className="text-[11px] text-zinc-500 dark:text-zinc-400 leading-relaxed">
                        {item.prompt}
                      </div>
                    </button>
                  ))}
                </div>
              )}
            </div>
          ) : (
            <>
              {activeSession?.status === 'idle' && messages.length > 0 &&
                messages[0].sessionId === activeSession.id && !streaming && !streamingMsg && !compacting &&
                !pendingApprovals.length && !pendingQuestions.length && (
                <div className="flex items-center justify-end gap-2 text-xs text-zinc-500 dark:text-zinc-400">
                  {forkError && <span role="alert">{forkError}</span>}
                  <button
                    type="button"
                    disabled={forking || hasDraft}
                    title={hasDraft ? '请先处理未发送的内容' : '在同一工作区新建会话，仅保留任务摘要'}
                    onClick={() => void handleHandoff(activeSession.id)}
                    className="rounded-lg px-2 py-1 hover:bg-zinc-100 dark:hover:bg-zinc-800 disabled:opacity-50"
                  >
                    {forking ? '正在交接…' : '无损交接'}
                  </button>
                </div>
              )}
              <MessageHistory
                key={activeSession?.id}
                scrollRef={scrollRef}
                messages={display.history}
                jumpTarget={jumpTarget}
                onArtifactAction={onArtifactAction}
                pluginCtx={pluginCtx}
                onAddFiles={onAddFiles}
                onEditResend={onEditResend}
                onRewind={onRewind}
                onFork={onFork}
                onSaveNote={onSaveNote}
              />
              {display.draft && (
                <ChatMessageCard
                  message={display.draft}
                  isStreaming={streaming}
                  steeringGuard={streaming && hasSteeringGuard(pendingSteering, messages)}
                  pluginCtx={pluginCtx}
                  onArtifactAction={onArtifactAction}
                />
              )}
              {pendingApprovals.map((appr) => (
                <ApprovalCard
                  allowSwitch={permissionProfile === 'ask_every_time'}
                  permissionProfile={permissionProfile}
                  key={appr.id}
                  approval={appr}
                  onResolve={onResolveApproval}
                />
              ))}
              {pendingQuestions.map((q) => (
                <AskUserCard key={q.id} question={q} onAnswer={onAnswerQuestion} />
              ))}
            </>
          )}
        </div>
          <div ref={bottomRef} className={paused ? 'h-20' : 'h-2'} />
        </div>
      {paused && (
          <div className="oa-chat-gutter oa-chat-footer absolute inset-x-0 bottom-2 z-10 pointer-events-none">
            <div role="alert" className="oa-chat-column pointer-events-auto rounded-xl shadow-lg backdrop-blur-xl border border-amber-400/40 bg-amber-50/95 dark:bg-zinc-900/95 px-3.5 py-2 flex items-center gap-2 text-xs">
              <div className="flex flex-1 items-center gap-2 text-zinc-700 dark:text-zinc-300 min-w-0">
                <AlertTriangle className="w-4 h-4 text-amber-600 dark:text-amber-400 shrink-0" />
                <span className="line-clamp-2">
                  {noticeText(reason)}
                </span>
              </div>
              <button
                type="button"
                onClick={() =>
                  onSend('请基于已有执行轨迹、工作区现状和检查点，从中断处继续完成剩余任务。', {
                    taskMode: 'continue',
                  })
                }
                className="shrink-0 inline-flex items-center gap-1 px-3 py-1.5 rounded-lg bg-zinc-900 hover:bg-zinc-800 dark:bg-zinc-100 dark:hover:bg-zinc-200 text-white dark:text-zinc-900 font-medium transition"
              >
                <Play className="w-3 h-3 fill-current" />
                继续
              </button>
              <button data-oa-tip="" type="button" aria-label="关闭提示" className="shrink-0 p-1" onClick={() => setDismissed(noticeKey)}><X size={15} /></button>
            </div>
          </div>
        )}
      </div>

      {/* Composer always stays accessible — never hide the chat box behind an internal tool form */}
      <MinimalComposer
          sessionId={activeSession?.id}
          input={input}
          onInputChange={onInputChange}
          attachments={attachments}
          uploading={uploadingFiles}
          onAddFiles={onAddFiles}
          onRemoveAttachment={onRemoveAttachment}
          providers={providers}
          modelOrder={modelOrder}
          selectedProviderId={selectedProviderId}
          selectedModel={selectedModel}
          effort={turnEffort}
          effortByModel={effortByModel}
          onEffort={onTurnEffort}
          onSelectModel={onSelectModel}
          permissionProfile={permissionProfile}
          onChangePermission={onChangePermission}
          contextStats={contextStats}
          lastCompactSavings={lastCompactSavings}
          key={activeSession?.id}
          compressAt={activeSession?.compressAt}
          onCompressAt={onCompressAt}
          savingCompressAt={savingCompressAt}
          canCompact={!!contextStats?.compactorEnabled && contextStats.activeMessageCount > 0 && !activeSession?.activeBranchId}
          compacting={compacting}
          onCompact={onCompact}
          streaming={streaming}
          onSend={() => onSend()}
          onStop={onStop}
          onSteer={onSteer}
          onUpdateSteer={onUpdateSteer}
          onDeleteSteer={onDeleteSteer}
          onPromoteInterruptSteer={onPromoteInterruptSteer}
          pendingSteering={pendingSteering}
          workspaceFiles={workspaceFiles}
          workspaceContext={workspaceContext}
          notes={notes}
          runtimeKind={runtimeKind}
          onRunSlashCommand={onRunSlashCommand}
        />
    </div>
  );
}
