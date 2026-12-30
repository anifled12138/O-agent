import { PermissionSelector } from '../PermissionSelector';
import { ModelEffortPopover } from './ModelEffortPopover';
import { useEffect, useMemo, useRef, useState, type ClipboardEvent, type KeyboardEvent } from 'react';
import {
  ArrowUp,
  BookOpen,
  CornerDownRight,
  FileCode2,
  FileText,
  Image as ImageIcon,
  ListPlus,
  Loader2,
  Minimize2,
  Paperclip,
  Sparkles,
  Square,
  Terminal,
  X,
} from 'lucide-react';
import {
  buildOrderedEnabledModels,
  effortChoices,
  type ContextStats,
  type ExperienceNote,
  type MessageAttachment,
  type PermissionProfile,
  type ProviderItem,
  type WorkspaceFile,
} from '../../api';
import type { WorkspaceProjectContextView } from '../../services/workbenchApi';
import type { CompactSavingsView } from '../../state/useActiveSession';

const BUDGET_PRESETS = [
  { id: 'economy', label: '经济', ratio: 65, title: '65% 时自动压缩，优先控制 Token 消耗' },
  { id: 'balanced', label: '均衡', ratio: 75, title: '75% 时自动压缩，兼顾上下文与成本' },
  { id: 'performance', label: '性能', ratio: 85, title: '85% 时自动压缩，最大化上下文记忆' },
] as const;

interface MentionOption {
  kind: 'file' | 'skill' | 'note';
  label: string;
  detail: string;
  insertText: string;
}

export interface SlashCommandItem {
  id: string;
  command: string;
  label: string;
  description: string;
}

const SLASH_COMMANDS: SlashCommandItem[] = [
  { id: 'diff', command: '/diff', label: '变更审阅', description: '打开右侧 Git 变更审阅与文件面板' },
  { id: 'browser', command: '/browser', label: '浏览器预览', description: '打开右侧实时浏览器与接管控制面板' },
  { id: 'tasks', command: '/tasks', label: '进程与代理', description: '查看后台异步命令、子代理与工作区预设' },
  { id: 'insights', command: '/insights', label: '契约与洞察', description: '查看任务验收契约、分支隔离与待审沉淀队列' },
  { id: 'compact', command: '/compact', label: '压缩上下文', description: '压缩早期对话，可在命令后加空格和保留重点' },
  { id: 'new', command: '/new', label: '新建任务', description: '开启一个干净的新对话工作台' },
  { id: 'onboarding', command: '/onboarding', label: '新手引导', description: '重新打开 3 步工作台快速上手向导' },
];

function formatK(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`;
  return String(n);
}

export function MinimalComposer({
  input,
  onInputChange,
  attachments,
  uploading,
  onAddFiles,
  onRemoveAttachment,
  providers,
  modelOrder,
  selectedProviderId,
  selectedModel,
  effort,
  onEffort,
  onSelectModel,
  permissionProfile,
  onChangePermission,
  contextStats,
  lastCompactSavings,
  compressAt,
  canCompact,
  compacting,
  onCompact,
  onCompressAt,
  savingCompressAt,
  streaming,
  onSend,
  onStop,
  onSteer,
  pendingSteerCount = 0,
  workspaceFiles,
  workspaceContext,
  notes,
  runtimeKind,
  onRunSlashCommand,
}: {
  input: string;
  onInputChange: (val: string) => void;
  attachments: MessageAttachment[];
  uploading: boolean;
  onAddFiles: (files: File[]) => void;
  onRemoveAttachment: (id: string) => void;
  providers: ProviderItem[];
  modelOrder: string[];
  selectedProviderId: string;
  selectedModel: string;
  effort: string;
  onEffort: (value: string) => void;
  onSelectModel: (providerId: string, modelId: string) => void;
  permissionProfile: PermissionProfile;
  onChangePermission: (profile: PermissionProfile) => void;
  contextStats: ContextStats | null;
  lastCompactSavings?: CompactSavingsView | null;
  compressAt?: number | null;
  canCompact: boolean;
  compacting: boolean;
  onCompact: (focus?: string) => void;
  onCompressAt: (value: number | null) => void;
  savingCompressAt: boolean;
  streaming: boolean;
  onSend: () => void;
  onStop: () => void;
  onSteer?: (content: string, mode: 'steer' | 'follow_up') => Promise<void>;
  pendingSteerCount?: number;
  workspaceFiles: WorkspaceFile[];
  workspaceContext: WorkspaceProjectContextView;
  notes: ExperienceNote[];
  runtimeKind: 'cloud' | 'local';
  onRunSlashCommand: (commandId: string) => void;
}) {
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const compactMenuRef = useRef<HTMLDivElement | null>(null);
  const [highlightIdx, setHighlightIdx] = useState(0);
  const [compactFocus, setCompactFocus] = useState('');
  const [compactOpen, setCompactOpen] = useState(false);

  const orderedModels = useMemo(
    () => buildOrderedEnabledModels(providers, modelOrder),
    [providers, modelOrder],
  );
  const currentModel = orderedModels.find((e) => e.key === `${selectedProviderId}::${selectedModel}`)?.model;
  const modelThreshold = currentModel?.compressAt ?? contextStats?.compressAt ?? 85;
  const threshold = compressAt ?? contextStats?.compressAt ?? modelThreshold;
  const [draftThreshold, setDraftThreshold] = useState<number>(threshold);

  useEffect(() => {
    setDraftThreshold(threshold);
  }, [threshold]);

  useEffect(() => {
    if (!compactOpen) return;
    const onPointerDown = (e: MouseEvent) => {
      if (compactMenuRef.current && !compactMenuRef.current.contains(e.target as Node)) {
        setCompactOpen(false);
      }
    };
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.key === 'Escape') setCompactOpen(false);
    };
    document.addEventListener('mousedown', onPointerDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onPointerDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [compactOpen]);
  const compactCommand = input.trim().match(/^\/compact(?:\s+([\s\S]+))?$/i);
  function submitCompact() {
    if (!streaming && !compacting) onInputChange('');
    onCompact(compactCommand?.[1]?.trim());
  }
  const efforts = currentModel?.supportsReasoning ? effortChoices(currentModel.limits?.efforts) : undefined;

  useEffect(() => {
    if (effort && !efforts?.includes(effort)) onEffort('');
  }, [effort, efforts, onEffort]);

  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(Math.max(el.scrollHeight, 44), 180)}px`;
  }, [input]);

  // Detect "/" slash command mode when input starts with "/" and has no whitespace
  const slashMatches = useMemo(() => {
    if (!input.startsWith('/') || /\s/.test(input)) return [];
    const q = input.slice(1).toLowerCase();
    return SLASH_COMMANDS.filter(
      (c) =>
        c.id.includes(q) ||
        c.command.toLowerCase().includes(q) ||
        c.label.toLowerCase().includes(q),
    );
  }, [input]);

  // Detect "@" mention token at the end of input
  const mentionQuery = useMemo(() => {
    if (slashMatches.length > 0) return null;
    const m = input.match(/(?:^|\s)@([^\s@]*)$/);
    return m ? m[1] : null;
  }, [input, slashMatches.length]);

  const mentionMatches = useMemo<MentionOption[]>(() => {
    if (mentionQuery === null) return [];
    const q = mentionQuery.toLowerCase();
    const out: MentionOption[] = [];

    for (const f of workspaceFiles) {
      if (!q || f.path.toLowerCase().includes(q)) {
        out.push({
          kind: 'file',
          label: f.path,
          detail: '工作区文件',
          insertText: `@${f.path} `,
        });
      }
      if (out.length >= 6) break;
    }

    for (const sk of workspaceContext.skills) {
      if (!q || sk.name.toLowerCase().includes(q) || sk.description.toLowerCase().includes(q)) {
        out.push({
          kind: 'skill',
          label: `skill:${sk.name}`,
          detail: sk.description.slice(0, 40),
          insertText: `@skill:${sk.name} `,
        });
      }
      if (out.length >= 9) break;
    }

    for (const n of notes.filter((item) => item.enabled)) {
      if (!q || n.title.toLowerCase().includes(q) || n.tags.some((t) => t.toLowerCase().includes(q))) {
        out.push({
          kind: 'note',
          label: `note:${n.title}`,
          detail: '已启用经验知识',
          insertText: `@note:${n.title} `,
        });
      }
      if (out.length >= 12) break;
    }

    return out;
  }, [mentionQuery, workspaceFiles, workspaceContext.skills, notes]);

  const popupMode = slashMatches.length > 0 ? 'slash' : mentionMatches.length > 0 ? 'mention' : null;
  const popupCount = popupMode === 'slash' ? slashMatches.length : mentionMatches.length;

  useEffect(() => {
    setHighlightIdx(0);
  }, [popupMode, mentionQuery, input]);

  function applyMention(option: MentionOption) {
    const replaced = input.replace(/(^|\s)@[^\s@]*$/, `$1${option.insertText}`);
    onInputChange(replaced);
    textareaRef.current?.focus();
  }

  function applySlash(cmd: SlashCommandItem) {
    onInputChange('');
    onRunSlashCommand(cmd.id);
    textareaRef.current?.focus();
  }

  function handlePaste(e: ClipboardEvent<HTMLTextAreaElement>) {
    const items = Array.from(e.clipboardData?.items ?? []);
    const pastedFiles: File[] = [];
    for (const item of items) {
      if (item.kind === 'file') {
        const f = item.getAsFile();
        if (f) pastedFiles.push(f);
      }
    }
    if (pastedFiles.length > 0) {
      e.preventDefault();
      onAddFiles(pastedFiles);
    }
  }

  function handleKeyDown(e: KeyboardEvent<HTMLTextAreaElement>) {
    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
    if (compactCommand && e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      submitCompact();
      return;
    }
    if (popupMode && popupCount > 0) {
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        setHighlightIdx((i) => (i + 1) % popupCount);
        return;
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault();
        setHighlightIdx((i) => (i - 1 + popupCount) % popupCount);
        return;
      }
      if (e.key === 'Tab' || (e.key === 'Enter' && !e.shiftKey)) {
        e.preventDefault();
        if (popupMode === 'slash') applySlash(slashMatches[highlightIdx] ?? slashMatches[0]);
        else applyMention(mentionMatches[highlightIdx] ?? mentionMatches[0]);
        return;
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        onInputChange(input.replace(/(?:^|\s)[@/][^\s]*$/, ''));
        return;
      }
    }

    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      if (streaming) {
        const text = input.trim();
        if (text && onSteer) {
          onInputChange('');
          void onSteer(text, 'steer');
        }
      } else {
        onSend();
      }
    }
  }

  const ratio =
    contextStats && contextStats.contextWindow > 0
      ? Math.min(1, contextStats.estimatedTokens / contextStats.contextWindow)
      : 0;
  const pct = Math.round(ratio * 100);

  return (
    <div className="px-4 pb-4 pt-1.5 shrink-0">
      <div className="relative max-w-3xl mx-auto">
        {/* Floating @ Mention / Slash Command Menu */}
        {popupMode && (
          <div className="absolute bottom-full left-0 right-0 mb-2 z-30 rounded-xl border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 shadow-lg overflow-hidden py-1">
            <div className="px-3 py-1 text-[10px] font-medium uppercase tracking-wider text-zinc-400 border-b border-zinc-100 dark:border-zinc-800">
              {popupMode === 'slash' ? '工作台快捷指令' : '引用工作区文件、技能或知识'}
            </div>
            <div className="max-h-56 overflow-y-auto py-1">
              {popupMode === 'slash'
                ? slashMatches.map((cmd, idx) => (
                    <button
                      key={cmd.id}
                      type="button"
                      onMouseDown={(e) => {
                        e.preventDefault();
                        applySlash(cmd);
                      }}
                      className={`w-full flex items-center justify-between gap-3 px-3 py-1.5 text-left text-xs transition ${
                        idx === highlightIdx
                          ? 'bg-indigo-50 dark:bg-indigo-500/15 text-indigo-700 dark:text-indigo-200'
                          : 'text-zinc-700 dark:text-zinc-200 hover:bg-zinc-50 dark:hover:bg-zinc-800/60'
                      }`}
                    >
                      <span className="inline-flex items-center gap-2 font-medium">
                        <Terminal className="w-3.5 h-3.5 opacity-60" />
                        <span className="font-mono">{cmd.command}</span>
                        <span>{cmd.label}</span>
                      </span>
                      <span className="text-[11px] text-zinc-400 truncate">{cmd.description}</span>
                    </button>
                  ))
                : mentionMatches.map((opt, idx) => (
                    <button
                      key={`${opt.kind}-${opt.label}`}
                      type="button"
                      onMouseDown={(e) => {
                        e.preventDefault();
                        applyMention(opt);
                      }}
                      className={`w-full flex items-center justify-between gap-3 px-3 py-1.5 text-left text-xs transition ${
                        idx === highlightIdx
                          ? 'bg-indigo-50 dark:bg-indigo-500/15 text-indigo-700 dark:text-indigo-200'
                          : 'text-zinc-700 dark:text-zinc-200 hover:bg-zinc-50 dark:hover:bg-zinc-800/60'
                      }`}
                    >
                      <span className="inline-flex items-center gap-2 min-w-0 truncate">
                        {opt.kind === 'file' ? (
                          <FileCode2 className="w-3.5 h-3.5 text-indigo-500 shrink-0" />
                        ) : opt.kind === 'skill' ? (
                          <Sparkles className="w-3.5 h-3.5 text-amber-500 shrink-0" />
                        ) : (
                          <BookOpen className="w-3.5 h-3.5 text-emerald-500 shrink-0" />
                        )}
                        <span className="font-mono truncate">{opt.label}</span>
                      </span>
                      <span className="text-[11px] text-zinc-400 shrink-0 max-w-[180px] truncate">
                        {opt.detail}
                      </span>
                    </button>
                  ))}
            </div>
          </div>
        )}

        {/* Composer Card */}
        <div className="rounded-2xl border border-zinc-200/90 dark:border-zinc-800 bg-white dark:bg-[#17171b] shadow-sm focus-within:border-zinc-400 dark:focus-within:border-zinc-600 transition p-3">
          {(attachments.length > 0 || uploading) && (
            <div className="flex flex-wrap items-center gap-2 pb-2.5 mb-2 border-b border-zinc-100 dark:border-zinc-800/80">
              {attachments.map((att) => (
                <div
                  key={att.id}
                  className="inline-flex items-center gap-2 rounded-xl border border-zinc-200 dark:border-zinc-700 bg-zinc-50 dark:bg-zinc-950 px-2.5 py-1.5 text-xs"
                >
                  {att.kind === 'image' && att.dataUrl ? (
                    <img src={att.dataUrl} alt={att.name} className="w-6 h-6 rounded-md object-cover" />
                  ) : att.kind === 'image' ? (
                    <ImageIcon className="w-4 h-4 text-sky-500 shrink-0" />
                  ) : (
                    <FileText className="w-4 h-4 text-indigo-500 shrink-0" />
                  )}
                  <div className="min-w-0 max-w-[150px]">
                    <div className="truncate text-zinc-800 dark:text-zinc-200 font-medium">{att.name}</div>
                    <div className="text-[10px] text-zinc-400 font-mono tabular-nums">
                      {att.size < 1024 ? `${att.size}B` : `${(att.size / 1024).toFixed(1)}KB`}
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={() => onRemoveAttachment(att.id)}
                    className="p-0.5 rounded-full text-zinc-400 hover:text-zinc-900 dark:hover:text-zinc-100"
                  >
                    <X className="w-3 h-3" />
                  </button>
                </div>
              ))}
              {uploading && (
                <span className="inline-flex items-center gap-1.5 text-xs text-zinc-400 px-2">
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  上传中...
                </span>
              )}
            </div>
          )}

          <textarea
            ref={textareaRef}
            value={input}
            onChange={(e) => onInputChange(e.target.value)}
            onPaste={handlePaste}
            onKeyDown={handleKeyDown}
            rows={2}
            placeholder={
              streaming
                ? '运行中：输入补充约束按 Enter 插话引导，或点击排队稍后续跑...'
                : '描述你的工程任务（支持 @ 引用文件/技能，/ 快捷指令，粘贴截图）...'
            }
            className="w-full resize-none bg-transparent text-sm text-zinc-900 dark:text-zinc-100 placeholder:text-zinc-400 focus:outline-none px-1 overflow-y-auto leading-relaxed"
          />

          <div className="flex flex-wrap items-center justify-between gap-2 pt-2 mt-1 border-t border-zinc-100 dark:border-zinc-800/80">
            <div className="flex flex-wrap items-center gap-1.5">
              <input
                ref={fileInputRef}
                type="file"
                multiple
                className="hidden"
                onChange={(e) => {
                  const picked = Array.from(e.target.files ?? []);
                  if (picked.length > 0) onAddFiles(picked);
                  e.target.value = '';
                }}
              />
              <button
                type="button"
                onClick={() => fileInputRef.current?.click()}
                className="p-1.5 rounded-lg text-zinc-500 hover:text-zinc-900 dark:hover:text-zinc-100 hover:bg-zinc-100 dark:hover:bg-zinc-800 transition"
                title="附加文件或图片"
              >
                <Paperclip className="w-4 h-4" />
              </button>

              <ModelEffortPopover
                orderedModels={orderedModels}
                selectedProviderId={selectedProviderId}
                selectedModel={selectedModel}
                effort={effort}
                promptText={input}
                disabled={streaming}
                onSelectModel={onSelectModel}
                onEffort={onEffort}
              />

              <PermissionSelector value={permissionProfile} onChange={onChangePermission} />
            </div>

            <div className="flex items-center gap-1.5">
              {streaming ? (
                <>
                  {input.trim() && !compactCommand && onSteer && (
                    <>
                      <button
                        type="button"
                        onClick={() => {
                          const t = input.trim();
                          if (!t) return;
                          onInputChange('');
                          void onSteer(t, 'steer');
                        }}
                        className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-indigo-600 hover:bg-indigo-500 text-white text-xs font-medium transition"
                      >
                        <CornerDownRight className="w-3.5 h-3.5" />
                        插话
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          const t = input.trim();
                          if (!t) return;
                          onInputChange('');
                          void onSteer(t, 'follow_up');
                        }}
                        className="inline-flex items-center gap-1 px-2 py-1.5 rounded-lg bg-zinc-100 dark:bg-zinc-800 text-zinc-700 dark:text-zinc-200 text-xs font-medium transition"
                      >
                        <ListPlus className="w-3.5 h-3.5" />
                        排队
                      </button>
                    </>
                  )}
                  {pendingSteerCount > 0 && (
                    <span className="text-[11px] tabular-nums text-indigo-500 font-medium px-1">
                      待注入 {pendingSteerCount}
                    </span>
                  )}
                  <button
                    type="button"
                    onClick={onStop}
                    aria-label="停止生成"
                    title="停止生成"
                    className="relative inline-flex items-center justify-center w-8 h-8 rounded-full bg-zinc-900 dark:bg-zinc-100 text-white dark:text-zinc-900 hover:opacity-90 active:scale-95 transition shadow-xs"
                  >
                    <span
                      aria-hidden="true"
                      className="absolute inset-0 rounded-full ring-2 ring-zinc-900/20 dark:ring-zinc-100/25 animate-pulse"
                    />
                    <Square className="w-3 h-3 fill-current rounded-[2px]" />
                  </button>
                </>
              ) : (
                <button
                  type="button"
                  onClick={compactCommand ? submitCompact : onSend}
                  disabled={compacting || (!input.trim() && attachments.length === 0)}
                  aria-label={compactCommand ? '压缩上下文' : '发送消息'}
                  title={compactCommand ? '压缩上下文 (Enter)' : '发送消息 (Enter)'}
                  className="inline-flex items-center justify-center w-8 h-8 rounded-full bg-zinc-900 dark:bg-zinc-100 text-white dark:text-zinc-900 hover:opacity-90 active:scale-95 disabled:opacity-30 disabled:scale-100 transition shadow-xs"
                >
                  {compactCommand ? (
                    <Minimize2 className="w-4 h-4" />
                  ) : (
                    <ArrowUp className="w-4 h-4 stroke-[2.25]" />
                  )}
                </button>
              )}
            </div>
          </div>
        </div>

        {/* Clean Micro Telemetry Strip (zero middle dots) */}
        <div className="flex flex-wrap items-center justify-between gap-2 px-1.5 pt-1.5 text-[11px] text-zinc-400">
          <div className="flex items-center gap-3 tabular-nums">
            <span>{runtimeKind === 'cloud' ? '云端服务模式' : '桌面本机模式'}</span>
            {workspaceContext.rulesFile && (
              <span
                className="text-zinc-500 dark:text-zinc-400"
                title={
                  workspaceContext.rulesTruncated
                    ? `规则文件共 ${workspaceContext.rulesBytes ?? 0} 字节，已附带文件路径指针供 Agent 按需分段读取`
                    : undefined
                }
              >
                规范: {workspaceContext.rulesFile}
                {workspaceContext.rulesTruncated ? ' (超长指针)' : ''}
              </span>
            )}
          </div>

          <div className="flex items-center gap-2.5 tabular-nums">
            {contextStats && (
              <div ref={compactMenuRef} className="relative">
                <button
                  type="button"
                  onClick={() => setCompactOpen((v) => !v)}
                  aria-expanded={compactOpen}
                  className="inline-flex cursor-pointer select-none items-center gap-1.5 hover:text-zinc-700 dark:hover:text-zinc-200"
                  title="查看上下文占用和压缩设置"
                >
                  <span className="w-12 h-1.5 rounded-full bg-zinc-200 dark:bg-zinc-800 overflow-hidden">
                    <span className={`block h-full rounded-full ${pct >= threshold ? 'bg-amber-500' : 'bg-indigo-500'}`}
                      style={{ width: `${pct}%` }} />
                  </span>
                  上下文 {formatK(contextStats.estimatedTokens)} / {formatK(contextStats.contextWindow)} ({pct}%)
                  <Minimize2 className={`w-3 h-3 ${compacting ? 'animate-spin' : ''}`} />
                </button>
                {compactOpen && (
                <div className="absolute bottom-full right-0 z-30 mb-2 w-72 rounded-2xl border border-zinc-200/90 bg-white p-3.5 text-xs text-zinc-700 shadow-2xl dark:border-zinc-700/80 dark:bg-[#18181d] dark:text-zinc-200 space-y-3">
                  {/* 3-Tier Context Budget Presets */}
                  <div className="space-y-1.5">
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-medium">上下文预算预设</span>
                      {compressAt != null && (
                        <button
                          type="button"
                          disabled={savingCompressAt}
                          onClick={() => onCompressAt(null)}
                          className="text-[11px] text-zinc-400 hover:text-zinc-700 dark:hover:text-zinc-200"
                        >
                          恢复默认
                        </button>
                      )}
                    </div>
                    <div className="grid grid-cols-3 gap-1.5">
                      {BUDGET_PRESETS.map((preset) => {
                        const active = draftThreshold === preset.ratio;
                        return (
                          <button
                            key={preset.id}
                            type="button"
                            disabled={savingCompressAt}
                            aria-pressed={active}
                            title={preset.title}
                            onClick={() => {
                              setDraftThreshold(preset.ratio);
                              onCompressAt(preset.ratio);
                            }}
                            className={`rounded-xl py-1.5 px-2 text-center font-medium transition border ${
                              active
                                ? 'bg-indigo-600 text-white border-indigo-600 shadow-2xs'
                                : 'bg-zinc-50 dark:bg-zinc-900 text-zinc-600 dark:text-zinc-300 border-zinc-200 dark:border-zinc-800 hover:bg-zinc-100 dark:hover:bg-zinc-800'
                            } disabled:opacity-40`}
                          >
                            <div>{preset.label}</div>
                            <div className={`text-[10px] font-mono ${active ? 'text-indigo-100' : 'text-zinc-400'}`}>
                              {preset.ratio}%
                            </div>
                          </button>
                        );
                      })}
                    </div>
                  </div>

                  {/* Fine-grained Slider (commits on release to avoid PATCH spam) */}
                  <div className="space-y-1.5">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-zinc-500 dark:text-zinc-400">精细压缩阈值</span>
                      <span className="font-semibold text-indigo-600 dark:text-indigo-400 tabular-nums">
                        {draftThreshold}%
                      </span>
                    </div>
                    <input
                      type="range"
                      aria-label="当前会话压缩阈值"
                      min={10}
                      max={99}
                      step={1}
                      disabled={savingCompressAt}
                      value={draftThreshold}
                      onChange={e => setDraftThreshold(Number(e.target.value))}
                      onPointerUp={() => { if (draftThreshold !== threshold) onCompressAt(draftThreshold); }}
                      onKeyUp={() => { if (draftThreshold !== threshold) onCompressAt(draftThreshold); }}
                      onBlur={() => { if (draftThreshold !== threshold) onCompressAt(draftThreshold); }}
                      className="w-full accent-indigo-600 cursor-pointer"
                    />
                    <div className="flex justify-between text-[10px] text-zinc-400 tabular-nums">
                      <span>10%</span>
                      <span>默认 {modelThreshold}%</span>
                      <span>99%</span>
                    </div>
                  </div>

                  {lastCompactSavings && (
                    <div className="rounded-xl bg-emerald-50/70 dark:bg-emerald-950/30 border border-emerald-200/70 dark:border-emerald-800/50 px-2.5 py-1.5 text-[11px] text-emerald-800 dark:text-emerald-300 tabular-nums">
                      上次压缩: {formatK(lastCompactSavings.beforeTokens)} -&gt; {formatK(lastCompactSavings.afterTokens)} (节省 {lastCompactSavings.savedPercent}%)
                    </div>
                  )}

                  <div className="space-y-1.5 pt-0.5 border-t border-zinc-100 dark:border-zinc-800">
                    <input
                      type="text"
                      value={compactFocus}
                      onChange={(e) => setCompactFocus(e.target.value)}
                      placeholder="可选: /compact 保留重点（如报错与待办）"
                      className="w-full rounded-lg border border-zinc-200 dark:border-zinc-700 bg-zinc-50 dark:bg-zinc-900 px-2.5 py-1.5 text-[11px] focus:outline-none focus:border-indigo-500"
                    />
                    <button
                      type="button"
                      disabled={!canCompact || compacting || streaming}
                      onClick={() => {
                        const f = compactFocus.trim() || undefined;
                        setCompactFocus('');
                        setCompactOpen(false);
                        onCompact(f);
                      }}
                      className="w-full rounded-xl bg-zinc-100 py-2 font-medium hover:bg-zinc-200 disabled:opacity-50 dark:bg-zinc-800 dark:hover:bg-zinc-700 transition"
                    >
                      {compacting ? '压缩中…' : '立即执行 /compact'}
                    </button>
                  </div>
                </div>
                )}
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
