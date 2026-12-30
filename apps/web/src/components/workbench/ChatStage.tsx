import { MessageHistory } from './MessageHistory';
import { ConversationRail } from './ConversationRail';
import { useCallback, useLayoutEffect, useRef, useState } from 'react';
import { AlertTriangle, ChevronDown, ChevronRight, Compass, KeyRound, Play, Sparkles } from 'lucide-react';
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
  WorkspaceFile,
} from '../../api';
import type { CompactSavingsView, PendingEffect } from '../../state/useActiveSession';
import type { WorkspaceProjectContextView } from '../../services/workbenchApi';
import { ChatMessageCard, type MessagePluginHostContext } from '../ChatMessageCard';
import { ApprovalCard } from '../ApprovalCard';
import { AskUserCard } from '../AskUserCard';
import { MinimalComposer } from './MinimalComposer';

const STARTER_PROMPTS = [
  {
    title: '理解代码并立契约',
    prompt: '查看当前工作区结构，帮我梳理架构并制定下一步改造验收契约',
  },
  {
    title: '开发与浏览器自测',
    prompt: '帮我在工作区实现一个带测试的页面功能，启动服务并用浏览器自查修复',
  },
  {
    title: '自举可复用工具',
    prompt: '写一个分析 CSV 异常值与均值的工具并挂载到工具工坊，然后测试验证',
  },
];

export function ChatStage({
  initialLoaded,
  providers,
  modelOrder,
  activeSession,
  messages,
  streaming,
  streamingMsg,
  pendingApprovals,
  pendingQuestions,
  effects,
  resolvingEffect,
  input,
  onInputChange,
  attachments,
  uploadingFiles,
  onAddFiles,
  onRemoveAttachment,
  selectedProviderId,
  selectedModel,
  turnEffort,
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
  pendingSteerCount,
  onEditResend,
  onRewind,
  onFork,
  onSaveNote,
  onResolveApproval,
  onAnswerQuestion,
  onResolveEffect,
  workspaceFiles,
  workspaceContext,
  notes,
  runtimeKind,
  pluginCtx,
  onGoSettings,
  onOpenOnboarding,
  onRunSlashCommand,
}: {
  initialLoaded: boolean;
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
  onAddFiles: (files: File[]) => void;
  onRemoveAttachment: (id: string) => void;
  selectedProviderId: string;
  selectedModel: string;
  turnEffort: string;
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
  onSteer: (content: string, mode: 'steer' | 'follow_up') => Promise<void>;
  pendingSteerCount: number;
  onEditResend: (messageId: string, newContent: string) => void;
  onRewind: (messageId: string) => void;
  onFork: (messageId: string) => void;
  onSaveNote: () => void;
  onResolveApproval: (id: string, decision: 'allow' | 'allow_auto' | 'deny') => Promise<void>;
  onAnswerQuestion: (id: string, answer: string) => Promise<void>;
  onResolveEffect: (sessionId: string, invocation: string, outcome: string, note: string) => Promise<void>;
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
  const bottomRef = useRef<HTMLDivElement | null>(null);
  const stickToBottomRef = useRef(true);
  const [showCompactedSummary, setShowCompactedSummary] = useState(false);
  const [jumpTarget, setJumpTarget] = useState<{ id: string; nonce: number } | null>(null);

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

  return (
    <div className="flex-1 flex flex-col min-h-0">
      <div className="relative flex-1 min-h-0 flex flex-col">
        <ConversationRail
          messages={messages}
          scrollRef={scrollRef}
          onJumpToMessage={handleJumpToMessage}
        />
        <div
          ref={scrollRef}
          onScroll={(e) => {
            const el = e.currentTarget;
            stickToBottomRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
          }}
          className="flex-1 overflow-y-auto px-4 md:pl-11 py-6"
        >
        <div className="max-w-3xl mx-auto space-y-6">
          {activeSession?.compactedSummary && (
            <div className="rounded-xl border border-zinc-200/80 dark:border-zinc-800 bg-zinc-50/80 dark:bg-zinc-900/60 text-xs text-zinc-500 dark:text-zinc-400 overflow-hidden">
              <button
                type="button"
                onClick={() => setShowCompactedSummary((v) => !v)}
                className="w-full px-3.5 py-2.5 flex items-center justify-between gap-2 text-left hover:bg-zinc-100/70 dark:hover:bg-zinc-800/40 transition"
              >
                <div className="min-w-0 truncate">
                  <span className="font-medium text-zinc-700 dark:text-zinc-300">早期上下文已摘要压缩：</span>
                  <span className="ml-1">
                    {activeSession.compactedSummary.replace(/\s+/g, ' ').slice(0, 120)}
                    {activeSession.compactedSummary.length > 120 ? '…' : ''}
                  </span>
                </div>
                <span className="inline-flex items-center gap-1 text-[11px] text-zinc-400 shrink-0">
                  {showCompactedSummary ? '收起' : '展开详情'}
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

          {messages.length === 0 && !streamingMsg ? (
            <div className="pt-14 pb-6 space-y-8 text-center">
              <div className="space-y-2.5">
                <div className="w-10 h-10 rounded-2xl bg-zinc-900 dark:bg-zinc-100 text-white dark:text-zinc-900 flex items-center justify-center mx-auto shadow-xs">
                  <Sparkles className="w-5 h-5" />
                </div>
                <h1 className="text-2xl font-semibold tracking-tight text-zinc-900 dark:text-zinc-100">
                  今天想交付什么任务？
                </h1>
                <p className="text-sm text-zinc-500 dark:text-zinc-400 max-w-lg mx-auto leading-relaxed">
                  输入 <code className="font-mono text-xs px-1 py-0.5 rounded bg-zinc-100 dark:bg-zinc-800">@</code> 引用文件与技能，输入 <code className="font-mono text-xs px-1 py-0.5 rounded bg-zinc-100 dark:bg-zinc-800">/</code> 唤起工作台面板，按 <code className="font-mono text-xs px-1 py-0.5 rounded bg-zinc-100 dark:bg-zinc-800">Ctrl+K</code> 全局跳转。
                </p>
              </div>

              {initialLoaded && providers.length === 0 ? (
                <div className="max-w-md mx-auto rounded-2xl border border-amber-200 dark:border-amber-500/30 bg-amber-50/70 dark:bg-amber-950/20 p-5 text-left space-y-3">
                  <div className="flex items-center gap-2 text-sm font-medium text-amber-900 dark:text-amber-200">
                    <KeyRound className="w-4 h-4" />
                    连接第一个大模型即可开始
                  </div>
                  <p className="text-xs text-amber-800/80 dark:text-amber-300/80 leading-relaxed">
                    尚未检测到已配置的模型 API Key 或本机 Ollama / LM Studio 实例。
                  </p>
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      onClick={onGoSettings}
                      className="px-3.5 py-1.5 rounded-xl bg-zinc-900 dark:bg-zinc-100 text-white dark:text-zinc-900 text-xs font-medium"
                    >
                      配置模型供应商
                    </button>
                    <button
                      type="button"
                      onClick={onOpenOnboarding}
                      className="inline-flex items-center gap-1 px-3 py-1.5 rounded-xl border border-amber-300 dark:border-amber-700 text-xs text-amber-900 dark:text-amber-200"
                    >
                      <Compass className="w-3.5 h-3.5" />
                      3 步引导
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
              <MessageHistory
                key={activeSession?.id}
                scrollRef={scrollRef}
                messages={messages}
                jumpTarget={jumpTarget}
                pluginCtx={pluginCtx}
                onEditResend={onEditResend}
                onRewind={onRewind}
                onFork={onFork}
                onSaveNote={onSaveNote}
              />
              {streamingMsg && <ChatMessageCard message={streamingMsg} isStreaming pluginCtx={pluginCtx} />}
              {pendingApprovals.map((appr) => (
                <ApprovalCard allowSwitch={permissionProfile === 'ask_every_time'} key={appr.id} approval={appr} onResolve={onResolveApproval} />
              ))}
              {pendingQuestions.map((q) => (
                <AskUserCard key={q.id} question={q} onAnswer={onAnswerQuestion} />
              ))}
            </>
          )}
          <div ref={bottomRef} />
        </div>
        </div>
      </div>

      {/* Budget / Interrupted Resume Strip */}
      {activeSession &&
        !streaming &&
        (activeSession.status === 'budget_exhausted' || activeSession.status === 'interrupted') && (
          <div className="px-4 pt-2 shrink-0">
            <div className="max-w-3xl mx-auto rounded-xl border border-amber-200 dark:border-amber-800/70 bg-amber-50/80 dark:bg-amber-950/30 px-3.5 py-2.5 flex items-center justify-between gap-3 text-xs">
              <div className="flex items-center gap-2 text-amber-900 dark:text-amber-200 min-w-0">
                <AlertTriangle className="w-4 h-4 text-amber-600 dark:text-amber-400 shrink-0" />
                <span className="truncate">
                  {activeSession.status === 'budget_exhausted'
                    ? activeSession.lastPauseReason || '本轮执行已自动暂停（检查点已保留），点击可继续恢复。'
                    : '检测到上次执行意外中断，已保留全部轨迹与检查点，可一键续跑。'}
                </span>
              </div>
              <button
                type="button"
                onClick={() =>
                  onSend('请基于已有执行轨迹、工作区现状和检查点，从中断处继续完成剩余任务。', {
                    taskMode: 'continue',
                  })
                }
                className="shrink-0 inline-flex items-center gap-1 px-3 py-1.5 rounded-lg bg-amber-600 hover:bg-amber-500 text-white font-medium transition"
              >
                <Play className="w-3 h-3 fill-current" />
                继续恢复
              </button>
            </div>
          </div>
        )}

      {/* Irreversible External Effect Reconciliation Gate */}
      {activeSession?.status === 'needs_reconciliation' &&
        effects?.session === activeSession.id &&
        effects.rows.slice(0, 1).map((item) => (
          <form
            key={item.id}
            className="mx-auto w-full max-w-3xl px-4 pb-4"
            onSubmit={(e) => {
              e.preventDefault();
              const data = new FormData(e.currentTarget);
              void onResolveEffect(
                activeSession.id,
                item.id,
                String(data.get('outcome')),
                String(data.get('note')),
              );
            }}
          >
            <div className="rounded-2xl border border-amber-300 dark:border-amber-700 bg-amber-50/70 dark:bg-amber-950/30 p-4 text-xs space-y-2.5">
              <div className="font-semibold text-sm text-amber-900 dark:text-amber-200">
                请先核实不可逆外部操作 ({item.toolName})
              </div>
              <p className="text-amber-800/90 dark:text-amber-300/90">
                请在目标系统查询执行结果。未核实前请勿重试；确认已生效后本会话将阻止同参数重复调用。
              </p>
              <p className="text-[11px] font-mono text-amber-700/80 dark:text-amber-400/80 break-all">
                {new Date(item.startedAt).toLocaleString()} | {item.id} | {item.argsDigest}
              </p>
              <input
                name="note"
                aria-label="核实依据"
                className="w-full rounded-xl border border-amber-300 dark:border-amber-700 bg-white dark:bg-zinc-900 px-3 py-2"
                required
                maxLength={1000}
                pattern=".*\S.*"
                placeholder="填写核实依据，例如外部系统流水号或目标页状态"
              />
              <div className="flex items-center gap-2.5">
                <select
                  required
                  name="outcome"
                  aria-label="操作结果"
                  defaultValue=""
                  className="rounded-xl border border-amber-300 dark:border-amber-700 bg-white dark:bg-zinc-900 px-3 py-2"
                >
                  <option value="" disabled>
                    选择核实结果
                  </option>
                  <option value="confirmed_success">已生效，禁止重复</option>
                  <option value="confirmed_failure">未生效，允许重试</option>
                </select>
                <button
                  type="submit"
                  disabled={resolvingEffect}
                  className="rounded-xl bg-amber-700 hover:bg-amber-600 text-white px-4 py-2 font-medium disabled:opacity-40"
                >
                  保存核实结果
                </button>
              </div>
            </div>
          </form>
        ))}

      {activeSession?.status !== 'needs_reconciliation' && (
        <MinimalComposer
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
          pendingSteerCount={pendingSteerCount}
          workspaceFiles={workspaceFiles}
          workspaceContext={workspaceContext}
          notes={notes}
          runtimeKind={runtimeKind}
          onRunSlashCommand={onRunSlashCommand}
        />
      )}
    </div>
  );
}
