import { PermissionSelector } from '../PermissionSelector';
import { ModelEffortPopover } from './ModelEffortPopover';
import { useEffect, useMemo, useRef, useState, type ClipboardEvent, type KeyboardEvent } from 'react';
import {
  ArrowUp,
  BookOpen,
  Check,
  CornerDownRight,
  FileCode2,
  FileText,
  Image as ImageIcon,
  ListPlus,
  Loader2,
  Minimize2,
  Paperclip,
  Pencil,
  Sparkles,
  Square,
  Terminal,
  Trash2,
  X,
  Zap,
} from 'lucide-react';
import {
  buildOrderedEnabledModels,
  type ContextStats,
  type ExperienceNote,
  type MessageAttachment,
  type PermissionProfile,
  type ProviderItem,
  type SteeringMessageView,
  type WorkspaceFile,
} from '../../api';
import { memoryApi, type WorkspaceProjectContextView } from '../../services/workbenchApi';
import { appendBullet } from '../memory/markdown';
import type { CompactSavingsView } from '../../state/useActiveSession';
import { ExtensionOutlet } from '../../extensions/ExtensionOutlet';
import { useExtensionRegistry } from '../../extensions/useExtensionRegistry';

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
  { id: 'diff', command: '/diff', label: '变更', description: 'Git 变更与文件' },
  { id: 'browser', command: '/browser', label: '浏览器', description: '实时预览与接管' },
  { id: 'tasks', command: '/tasks', label: '进程', description: '后台命令与子代理' },
  { id: 'insights', command: '/insights', label: '洞察', description: '契约、分支与沉淀' },
  { id: 'compact', command: '/compact', label: '压缩', description: '压缩早期上下文' },
  { id: 'remember', command: '/remember', label: '记住', description: '记住偏好或项目约定，直接写入 USER.md' },
  { id: 'new', command: '/new', label: '新任务', description: '新建会话' },
  { id: 'onboarding', command: '/onboarding', label: '引导', description: '快速上手向导' },
];

function formatK(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`;
  return String(n);
}

function formatTotalWindow(n: number): string {
  if (n >= 950_000) {
    const m = n / 1_000_000;
    return Math.abs(m - Math.round(m)) < 0.08 ? `${Math.round(m)}M` : `${m.toFixed(1)}M`;
  }
  if (n >= 1_000) return `${Math.round(n / 1_000)}K`;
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
  effortByModel,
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
  pendingSteering = [],
  onUpdateSteer,
  onDeleteSteer,
  onPromoteInterruptSteer,
  workspaceFiles,
  workspaceContext,
  notes,
  runtimeKind: _runtimeKind,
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
  effortByModel?: Record<string, string>;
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
  onSteer?: (content: string, mode: 'steer' | 'follow_up' | 'interrupt') => Promise<boolean>;
  pendingSteering?: SteeringMessageView[];
  onUpdateSteer?: (
    steerId: string,
    patch: { content?: string; mode?: 'steer' | 'follow_up'; expectedRevision?: number },
  ) => Promise<boolean>;
  onDeleteSteer?: (steerId: string) => Promise<boolean>;
  onPromoteInterruptSteer?: (steerId: string, expectedRevision?: number) => Promise<boolean>;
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
  const [submittingSteer, setSubmittingSteer] = useState(false);
  const [editingSteerId, setEditingSteerId] = useState<string | null>(null);
  const [editingSteerText, setEditingSteerText] = useState('');
  const [busySteerId, setBusySteerId] = useState<string | null>(null);
  const extSnapshot = useExtensionRegistry();

  useEffect(() => {
    if (editingSteerId && !pendingSteering.some((item) => item.id === editingSteerId)) {
      setEditingSteerId(null);
      setEditingSteerText('');
    }
  }, [editingSteerId, pendingSteering]);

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
  const rememberCommand = input.trim().match(/^\/remember(?:\s+([\s\S]+))?$/i);
  const [remembering, setRemembering] = useState(false);
  const [rememberError, setRememberError] = useState('');
  const [remembered, setRemembered] = useState(false);

  useEffect(() => {
    if (!remembered) return;
    // Match useWorkbenchUI's toast duration.
    const timer = window.setTimeout(() => setRemembered(false), 3800);
    return () => window.clearTimeout(timer);
  }, [remembered]);

  async function submitRemember() {
    if (remembering) return;
    const text = rememberCommand?.[1]?.trim();
    if (!text) {
      onInputChange('/remember ');
      textareaRef.current?.focus();
      return;
    }
    setRemembering(true);
    setRememberError('');
    setRemembered(false);
    try {
      const { user } = await memoryApi.getMemoryFiles();
      const saved = await memoryApi.saveMemoryFile('user', { content: appendBullet(user.content, text) });
      if (saved.filePath !== user.filePath) throw new Error('USER.md 路径发生变化，请核对文件');
      if (textareaRef.current?.value === input) onInputChange('');
      setRemembered(true);
    } catch (err) {
      setRememberError(err instanceof Error ? err.message : String(err));
    } finally {
      setRemembering(false);
    }
  }

  function submitCompact() {
    if (!streaming && !compacting) onInputChange('');
    onCompact(compactCommand?.[1]?.trim());
  }

  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(Math.max(el.scrollHeight, 44), 180)}px`;
  }, [input]);

  // Detect "/" slash command mode when input starts with "/" and has no whitespace
  const allSlashCommands = useMemo<Array<SlashCommandItem & { extRun?: () => void | Promise<void> }>>(() => {
    const extItems = extSnapshot.slashCommands.map((c) => ({
      id: `ext:${c.key}`,
      command: c.command.startsWith('/') ? c.command : `/${c.command}`,
      label: c.label,
      description: c.description,
      extRun: () => c.run(),
    }));
    return [...SLASH_COMMANDS, ...extItems];
  }, [extSnapshot.slashCommands]);

  const slashMatches = useMemo(() => {
    if (!input.startsWith('/') || /\s/.test(input)) return [];
    const q = input.slice(1).toLowerCase();
    return allSlashCommands.filter(
      (c) =>
        c.id.includes(q) ||
        c.command.toLowerCase().includes(q) ||
        c.label.toLowerCase().includes(q),
    );
  }, [input, allSlashCommands]);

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

  function applySlash(cmd: SlashCommandItem & { extRun?: () => void | Promise<void> }) {
    if (cmd.id === 'remember') {
      onInputChange('/remember ');
      textareaRef.current?.focus();
      return;
    }
    onInputChange('');
    if (cmd.extRun) {
      void cmd.extRun();
    } else {
      onRunSlashCommand(cmd.id);
    }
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

  async function submitSteering(mode: 'steer' | 'follow_up' | 'interrupt') {
    const text = input.trim();
    if (!text || !onSteer || submittingSteer) return;
    setSubmittingSteer(true);
    try {
      const ok = await onSteer(text, mode);
      if (ok) {
        onInputChange('');
      }
    } finally {
      setSubmittingSteer(false);
    }
  }

  async function saveSteerEdit(item: SteeringMessageView) {
    const nextText = editingSteerText.trim();
    if (!nextText || !onUpdateSteer || busySteerId) return;
    if (nextText === item.content) {
      setEditingSteerId(null);
      setEditingSteerText('');
      return;
    }
    setBusySteerId(item.id);
    try {
      const ok = await onUpdateSteer(item.id, {
        content: nextText,
        expectedRevision: item.revision,
      });
      if (ok) {
        setEditingSteerId(null);
        setEditingSteerText('');
      }
    } finally {
      setBusySteerId(null);
    }
  }

  function handleKeyDown(e: KeyboardEvent<HTMLTextAreaElement>) {
    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
    if (rememberCommand && e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      void submitRemember();
      return;
    }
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
        void submitSteering(e.ctrlKey || e.metaKey ? 'interrupt' : 'steer');
      } else {
        onSend();
      }
    }
  }

  const totalWindow = contextStats?.contextWindow || currentModel?.contextWindow || 0;
  const estimatedUsed = contextStats?.estimatedTokens ?? 0;
  const ratio = totalWindow > 0 ? Math.min(1, Math.max(0, estimatedUsed / totalWindow)) : 0;
  const remainingRatio = Math.max(0, Math.min(1, 1 - ratio));
  const remainingPct = Math.round(remainingRatio * 100);
  const ringRadius = 13.5;
  const ringCircumference = 2 * Math.PI * ringRadius;
  // Open-bottom 270-degree circular gauge (90-degree gap at the bottom)
  const ringArcLen = ringCircumference * 0.75;
  const remainingArcLen = ringArcLen * remainingRatio;
  const ringStrokeClass =
    remainingPct <= 10
      ? 'stroke-rose-500'
      : remainingPct <= 25
        ? 'stroke-amber-500'
        : 'stroke-zinc-900 dark:stroke-zinc-100';

  return (
    <div className="oa-chat-gutter oa-chat-footer pb-[5px] shrink-0">
      <div className="relative max-w-3xl mx-auto">
        {/* Floating @ Mention / Slash Command Menu */}
        {popupMode && (
          <div className="absolute bottom-full left-0 right-0 mb-2 z-30 rounded-xl border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 shadow-lg overflow-hidden py-1">
            <div className="px-3 py-1 text-[10px] font-medium uppercase tracking-wider text-zinc-400 border-b border-zinc-100 dark:border-zinc-800">
              {popupMode === 'slash' ? '指令' : '引用'}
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
                          ? 'bg-zinc-100 dark:bg-zinc-800 text-zinc-900 dark:text-zinc-100'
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
                          ? 'bg-zinc-100 dark:bg-zinc-800 text-zinc-900 dark:text-zinc-100'
                          : 'text-zinc-700 dark:text-zinc-200 hover:bg-zinc-50 dark:hover:bg-zinc-800/60'
                      }`}
                    >
                      <span className="inline-flex items-center gap-2 min-w-0 truncate">
                        {opt.kind === 'file' ? (
                          <FileCode2 className="w-3.5 h-3.5 text-zinc-500 shrink-0" />
                        ) : opt.kind === 'skill' ? (
                          <Sparkles className="w-3.5 h-3.5 text-zinc-500 shrink-0" />
                        ) : (
                          <BookOpen className="w-3.5 h-3.5 text-zinc-500 shrink-0" />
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

        {/* Pending Steering Queue Card */}
        {pendingSteering.length > 0 && (
          <div
            data-oa-region="composer-steering-queue"
            className="mb-2 rounded-2xl border border-zinc-200/90 dark:border-zinc-800 bg-white/95 dark:bg-[#17171b]/95 shadow-xs overflow-hidden"
          >
            <div className="flex items-center justify-between gap-2 px-3 py-1.5 border-b border-zinc-100 dark:border-zinc-800/80 text-[11px] text-zinc-500 dark:text-zinc-400">
              <span className="font-medium text-zinc-700 dark:text-zinc-200 tabular-nums">
                待执行队列 ({pendingSteering.length})
              </span>
              <span className="truncate">
                插话将在当前工具步结束后注入，点击标签可切换模式
              </span>
            </div>
            <div className="divide-y divide-zinc-100 dark:divide-zinc-800/70 max-h-44 overflow-y-auto">
              {pendingSteering.map((item) => {
                const isEditing = editingSteerId === item.id;
                const isBusy = busySteerId === item.id;
                const isSteerMode = item.mode === 'steer';
                return (
                  <div
                    key={item.id}
                    className="flex items-center gap-2 px-3 py-2 text-xs text-zinc-700 dark:text-zinc-200"
                  >
                    <button
                      type="button"
                      disabled={isBusy || !onUpdateSteer}
                      onClick={async () => {
                        if (!onUpdateSteer || busySteerId) return;
                        setBusySteerId(item.id);
                        try {
                          await onUpdateSteer(item.id, {
                            mode: isSteerMode ? 'follow_up' : 'steer',
                            expectedRevision: item.revision,
                          });
                        } finally {
                          setBusySteerId(null);
                        }
                      }}
                      title={
                        isSteerMode
                          ? '当前：插话（下个检查点注入），点击切换为排队'
                          : '当前：排队（本轮完成后执行），点击切换为插话'
                      }
                      className={`shrink-0 inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[11px] font-medium border transition ${
                        isSteerMode
                          ? 'bg-zinc-900 text-white border-zinc-900 dark:bg-zinc-100 dark:text-zinc-900 dark:border-zinc-100'
                          : 'bg-zinc-100 text-zinc-700 border-zinc-200 dark:bg-zinc-800 dark:text-zinc-200 dark:border-zinc-700'
                      } disabled:opacity-50`}
                    >
                      {isSteerMode ? (
                        <CornerDownRight className="w-3 h-3" />
                      ) : (
                        <ListPlus className="w-3 h-3" />
                      )}
                      {isSteerMode ? '插话' : '排队'}
                    </button>

                    <div className="min-w-0 flex-1">
                      {isEditing ? (
                        <input
                          type="text"
                          value={editingSteerText}
                          autoFocus
                          disabled={isBusy}
                          onChange={(e) => setEditingSteerText(e.target.value)}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter' && !e.shiftKey) {
                              e.preventDefault();
                              void saveSteerEdit(item);
                            } else if (e.key === 'Escape') {
                              e.preventDefault();
                              setEditingSteerId(null);
                              setEditingSteerText('');
                            }
                          }}
                          className="w-full rounded-md border border-zinc-300 dark:border-zinc-600 bg-zinc-50 dark:bg-zinc-900 px-2 py-1 text-xs text-zinc-900 dark:text-zinc-100 focus:outline-none focus:border-zinc-500"
                        />
                      ) : (
                        <p className="truncate leading-snug text-zinc-800 dark:text-zinc-100" title={item.content}>
                          {item.content}
                        </p>
                      )}
                    </div>

                    <div className="shrink-0 flex items-center gap-1">
                      {isEditing ? (
                        <>
                          <button
                            type="button"
                            disabled={isBusy || !editingSteerText.trim()}
                            onClick={() => void saveSteerEdit(item)}
                            aria-label="保存修改"
                            title="保存修改"
                            className="p-1 rounded-md text-zinc-700 dark:text-zinc-200 hover:bg-zinc-100 dark:hover:bg-zinc-800 disabled:opacity-40 transition"
                          >
                            <Check className="w-3.5 h-3.5" />
                          </button>
                          <button
                            type="button"
                            disabled={isBusy}
                            onClick={() => {
                              setEditingSteerId(null);
                              setEditingSteerText('');
                            }}
                            aria-label="取消编辑"
                            title="取消编辑"
                            className="p-1 rounded-md text-zinc-500 hover:text-zinc-800 dark:hover:text-zinc-100 hover:bg-zinc-100 dark:hover:bg-zinc-800 transition"
                          >
                            <X className="w-3.5 h-3.5" />
                          </button>
                        </>
                      ) : (
                        <>
                          {streaming && onPromoteInterruptSteer && (
                            <button
                              type="button"
                              disabled={isBusy}
                              onClick={async () => {
                                if (busySteerId) return;
                                setBusySteerId(item.id);
                                try {
                                  await onPromoteInterruptSteer(item.id, item.revision);
                                } finally {
                                  setBusySteerId(null);
                                }
                              }}
                              title="打断当前步骤并立即执行这条消息"
                              className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[11px] font-medium text-zinc-700 dark:text-zinc-200 bg-zinc-100 dark:bg-zinc-800 hover:bg-zinc-200 dark:hover:bg-zinc-700 disabled:opacity-40 transition"
                            >
                              <Zap className="w-3 h-3" />
                              立即执行
                            </button>
                          )}
                          {onUpdateSteer && (
                            <button
                              type="button"
                              disabled={isBusy}
                              onClick={() => {
                                setEditingSteerId(item.id);
                                setEditingSteerText(item.content);
                              }}
                              aria-label="编辑队列消息"
                              title="编辑"
                              className="p-1 rounded-md text-zinc-400 hover:text-zinc-800 dark:hover:text-zinc-100 hover:bg-zinc-100 dark:hover:bg-zinc-800 disabled:opacity-40 transition"
                            >
                              <Pencil className="w-3.5 h-3.5" />
                            </button>
                          )}
                          {onDeleteSteer && (
                            <button
                              type="button"
                              disabled={isBusy}
                              onClick={async () => {
                                if (busySteerId) return;
                                setBusySteerId(item.id);
                                try {
                                  await onDeleteSteer(item.id);
                                } finally {
                                  setBusySteerId(null);
                                }
                              }}
                              aria-label="撤回队列消息"
                              title="撤回"
                              className="p-1 rounded-md text-zinc-400 hover:text-rose-600 dark:hover:text-rose-400 hover:bg-zinc-100 dark:hover:bg-zinc-800 disabled:opacity-40 transition"
                            >
                              <Trash2 className="w-3.5 h-3.5" />
                            </button>
                          )}
                        </>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        )}

        {remembered && (
          <div role="status" className="absolute bottom-full right-0 mb-2 rounded-xl bg-zinc-900 px-4 py-2 text-xs text-white shadow-sm dark:bg-zinc-100 dark:text-zinc-900">
            已写入 USER.md，下轮会话自动生效
          </div>
        )}
        {/* Composer Card */}
        <div
          data-oa-region="composer"
          className="rounded-2xl border border-zinc-200/90 dark:border-zinc-800 bg-white dark:bg-[#17171b] shadow-sm focus-within:border-zinc-400 dark:focus-within:border-zinc-600 transition p-3"
        >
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
                    <ImageIcon className="w-4 h-4 text-zinc-500 shrink-0" />
                  ) : (
                    <FileText className="w-4 h-4 text-zinc-500 shrink-0" />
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

          {rememberCommand && !rememberCommand[1] && (
            <p className="px-1 pb-2 text-xs text-zinc-500">请输入要记住的内容，例如 /remember 以后默认用 pnpm</p>
          )}
          {rememberError && <p role="alert" className="px-1 pb-2 text-xs">{rememberError}</p>}
          <textarea
            ref={textareaRef}
            value={input}
            readOnly={remembering}
            onChange={(e) => {
              setRememberError('');
              setRemembered(false);
              onInputChange(e.target.value);
            }}
            onPaste={handlePaste}
            onKeyDown={handleKeyDown}
            rows={2}
            placeholder={
              streaming
                ? '输入补充说明，Enter 插话，Ctrl+Enter 立即打断...'
                : '输入任务，@ 引用，/ 指令...'
            }
            className="w-full resize-none bg-transparent text-sm text-zinc-900 dark:text-zinc-100 placeholder:text-zinc-400 focus:outline-none px-1 overflow-y-auto leading-relaxed"
          />

          <div className="flex flex-wrap items-center justify-between gap-2 pt-2 mt-1 border-t border-zinc-100 dark:border-zinc-800/80">
            <div data-oa-region="composer-toolbar" className="flex flex-wrap items-center gap-1.5">
              <ExtensionOutlet region="composer-toolbar" position="before" />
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
                effortByModel={effortByModel}
                disabled={streaming}
                onSelectModel={onSelectModel}
                onEffort={onEffort}
              />

              <PermissionSelector value={permissionProfile} onChange={onChangePermission} />
              <ExtensionOutlet region="composer-toolbar" position="after" />
            </div>

            <div className="flex items-center gap-2">
              {totalWindow > 0 && (
                <div ref={compactMenuRef} className="relative flex items-center">
                  <button
                    type="button"
                    onClick={() => setCompactOpen((v) => !v)}
                    aria-expanded={compactOpen}
                    aria-label={`上下文总量 ${formatTotalWindow(totalWindow)}，剩余 ${remainingPct}%`}
                    title={`上下文剩余 ${remainingPct}%（已用 ${formatK(estimatedUsed)} / 总计 ${formatTotalWindow(totalWindow)}），点击管理压缩`}
                    className={`relative inline-flex items-center justify-center w-8 h-8 rounded-full hover:bg-zinc-100 dark:hover:bg-zinc-800/80 transition ${
                      compacting ? 'animate-pulse' : ''
                    }`}
                  >
                    <svg
                      viewBox="0 0 36 36"
                      className="w-8 h-8 overflow-visible"
                      aria-hidden="true"
                    >
                      <circle
                        cx="18"
                        cy="18"
                        r={ringRadius}
                        fill="none"
                        strokeWidth="2.6"
                        strokeLinecap="round"
                        strokeDasharray={`${ringArcLen} ${ringCircumference}`}
                        transform="rotate(135 18 18)"
                        className="stroke-zinc-200 dark:stroke-zinc-700/80"
                      />
                      <circle
                        cx="18"
                        cy="18"
                        r={ringRadius}
                        fill="none"
                        strokeWidth="2.6"
                        strokeLinecap="round"
                        strokeDasharray={`${remainingArcLen} ${ringCircumference}`}
                        transform="rotate(135 18 18)"
                        className={`${ringStrokeClass} transition-[stroke-dasharray] duration-300`}
                      />
                    </svg>
                    <span className="pointer-events-none absolute inset-0 flex items-center justify-center text-[8.5px] font-semibold font-mono tracking-tighter text-zinc-700 dark:text-zinc-200 select-none">
                      {formatTotalWindow(totalWindow)}
                    </span>
                  </button>
                  {compactOpen && (
                    <div className="absolute bottom-full right-0 z-30 mb-2 w-72 rounded-2xl border border-zinc-200/90 bg-white p-3.5 text-xs text-zinc-700 shadow-2xl dark:border-zinc-700/80 dark:bg-[#18181d] dark:text-zinc-200 space-y-3">
                      <div className="flex items-center justify-between text-[11px] tabular-nums">
                        <span className="text-zinc-500 dark:text-zinc-400">
                          剩余 {remainingPct}%
                        </span>
                        <span className="font-mono text-zinc-700 dark:text-zinc-200">
                          {formatK(estimatedUsed)} / {formatTotalWindow(totalWindow)}
                        </span>
                      </div>

                      {/* 3-Tier Context Budget Presets */}
                      <div className="space-y-1.5">
                        <div className="flex items-center justify-between gap-2">
                          <span className="font-medium">自动压缩</span>
                          {compressAt != null && (
                            <button
                              type="button"
                              disabled={savingCompressAt}
                              onClick={() => onCompressAt(null)}
                              className="text-[11px] text-zinc-400 hover:text-zinc-700 dark:hover:text-zinc-200"
                            >
                              重置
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
                                    ? 'bg-zinc-900 text-white border-zinc-900 dark:bg-zinc-100 dark:text-zinc-900 dark:border-zinc-100 shadow-2xs'
                                    : 'bg-zinc-50 dark:bg-zinc-900 text-zinc-600 dark:text-zinc-300 border-zinc-200 dark:border-zinc-800 hover:bg-zinc-100 dark:hover:bg-zinc-800'
                                } disabled:opacity-40`}
                              >
                                <div>{preset.label}</div>
                                <div className={`text-[10px] font-mono ${active ? 'opacity-75' : 'text-zinc-400'}`}>
                                  {preset.ratio}%
                                </div>
                              </button>
                            );
                          })}
                        </div>
                      </div>

                      {/* Fine-grained Slider */}
                      <div className="space-y-1.5">
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-zinc-500 dark:text-zinc-400">阈值</span>
                          <span className="font-semibold text-zinc-900 dark:text-zinc-100 tabular-nums">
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
                          className="w-full accent-zinc-900 dark:accent-zinc-100 cursor-pointer"
                        />
                        <div className="flex justify-between text-[10px] text-zinc-400 tabular-nums">
                          <span>10%</span>
                          <span>默认 {modelThreshold}%</span>
                          <span>99%</span>
                        </div>
                      </div>

                      {lastCompactSavings && (
                        <div className="rounded-xl bg-zinc-50 dark:bg-zinc-900 border border-zinc-200/80 dark:border-zinc-800 px-2.5 py-1.5 text-[11px] text-zinc-600 dark:text-zinc-300 tabular-nums">
                          上次节省 {lastCompactSavings.savedPercent}% ({formatK(lastCompactSavings.beforeTokens)} -&gt; {formatK(lastCompactSavings.afterTokens)})
                        </div>
                      )}

                      <div className="space-y-1.5 pt-0.5 border-t border-zinc-100 dark:border-zinc-800">
                        <input
                          type="text"
                          value={compactFocus}
                          onChange={(e) => setCompactFocus(e.target.value)}
                          placeholder="保留重点（可选）"
                          className="w-full rounded-lg border border-zinc-200 dark:border-zinc-700 bg-zinc-50 dark:bg-zinc-900 px-2.5 py-1.5 text-[11px] focus:outline-none focus:border-zinc-400 dark:focus:border-zinc-500"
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
                          className="w-full rounded-xl bg-zinc-900 dark:bg-zinc-100 text-white dark:text-zinc-900 py-2 font-medium hover:opacity-90 disabled:opacity-40 transition"
                        >
                          {compacting ? '压缩中…' : '立即压缩'}
                        </button>
                      </div>
                    </div>
                  )}
                </div>
              )}

              {rememberCommand && (
                <button type="button" disabled={remembering} onClick={() => void submitRemember()}
                  className="rounded-lg bg-zinc-900 px-3 py-2 text-xs text-white dark:bg-zinc-100 dark:text-zinc-900 disabled:opacity-50">
                  {remembering ? '正在验读…' : '记住'}
                </button>
              )}
              {streaming ? (
                <>
                  {input.trim() && !rememberCommand && !compactCommand && onSteer && (
                    <>
                      <button
                        type="button"
                        disabled={submittingSteer}
                        onClick={() => void submitSteering('interrupt')}
                        title="打断当前生成并立即处理新问题 (Ctrl+Enter)"
                        className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-zinc-900 hover:bg-zinc-800 dark:bg-zinc-100 dark:hover:bg-zinc-200 text-white dark:text-zinc-900 text-xs font-medium disabled:opacity-40 transition"
                      >
                        <Zap className="w-3.5 h-3.5" />
                        立即打断
                      </button>
                      <button
                        type="button"
                        disabled={submittingSteer}
                        onClick={() => void submitSteering('steer')}
                        title="在当前工具步结束后插话注入 (Enter)"
                        className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-zinc-100 hover:bg-zinc-200 dark:bg-zinc-800 dark:hover:bg-zinc-700 text-zinc-800 dark:text-zinc-100 text-xs font-medium disabled:opacity-40 transition"
                      >
                        <CornerDownRight className="w-3.5 h-3.5" />
                        插话
                      </button>
                      <button
                        type="button"
                        disabled={submittingSteer}
                        onClick={() => void submitSteering('follow_up')}
                        title="等待本轮完成后再顺序执行"
                        className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-zinc-100/80 hover:bg-zinc-200/80 dark:bg-zinc-800/70 dark:hover:bg-zinc-700 text-zinc-600 dark:text-zinc-300 text-xs font-medium disabled:opacity-40 transition"
                      >
                        <ListPlus className="w-3.5 h-3.5" />
                        排队
                      </button>
                    </>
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
              ) : !rememberCommand && (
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
      </div>
    </div>
  );
}
