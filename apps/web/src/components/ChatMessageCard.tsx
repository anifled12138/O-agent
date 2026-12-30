import { memo, useEffect, useRef, useState, type ReactNode } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import {
  ChevronDown,
  ChevronRight,
  CheckCircle2,
  Loader2,
  AlertCircle,
  Copy,
  Check,
  RotateCcw,
  GitFork,
  BookmarkPlus,
  Wrench,
  Sparkles,
  Pencil,
  FileText,
  Image as ImageIcon,
  Brain,
  AlertTriangle,
} from 'lucide-react';
import type { MountedUiPanelView } from '@harness/api-contracts';
import type { ChatMessageItem, StructuredDiff, ToolCallTrace, UiArtifactPayload } from '../api';
import { memoryApi } from '../services/workbenchApi';
import { copyTextToClipboard } from '../utils/clipboard';
import { DiffViewer } from './DiffViewer';
import { UiArtifactCard } from './UiArtifactCard';
import { PluginSlotHost } from './plugins/PluginSlotHost';

function CodeFenceBlock({ language, code }: { language: string; code: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <div className="my-2.5 rounded-xl overflow-hidden border border-zinc-800 bg-zinc-950 text-zinc-100">
      <div className="px-3 py-1.5 bg-zinc-900/90 border-b border-zinc-800 flex items-center justify-between text-[11px] text-zinc-400">
        <span className="font-mono uppercase tracking-wider">{language || 'code'}</span>
        <button
          type="button"
          onClick={() => {
            void copyTextToClipboard(code).then((ok) => {
              if (!ok) return;
              setCopied(true);
              setTimeout(() => setCopied(false), 1600);
            });
          }}
          className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded hover:bg-zinc-800 hover:text-zinc-100 transition"
          title="复制代码"
        >
          {copied ? <Check className="w-3 h-3 text-emerald-400" /> : <Copy className="w-3 h-3" />}
          <span>{copied ? '已复制' : '复制'}</span>
        </button>
      </div>
      <pre className="p-3 m-0 overflow-x-auto text-[12.5px] leading-relaxed font-mono bg-transparent border-0">
        <code>{code}</code>
      </pre>
    </div>
  );
}

function toolFriendlyLabel(name: string): string {
  const map: Record<string, string> = {
    list_files: '浏览工作区目录',
    read_file: '读取文件',
    write_file: '写入文件',
    edit_file: '修改文件',
    grep_search: '搜索代码内容',
    glob_files: '查找工作区文件',
    run_command: '运行终端命令',
    start_background_command: '启动后台进程',
    read_background_output: '查看后台日志',
    stop_background_command: '停止后台进程',
    web_search: '联网搜索',
    web_fetch: '抓取网页正文',
    ask_user: '向用户确认选项',
    render_ui: '渲染交互式视图卡片',
    spawn_subagent: '派生只读调研子代理',
    update_plan: '更新任务步骤',
    create_tool: '现场自举并挂载新工具',
    inspect_tool: '检查已有自举工具',
    update_tool: '自主修复并热更新工具',
    promote_tool: '固化升级自举工具',
    save_skill: '沉淀可复用项目技能',
    register_automation: '注册定时自动化任务',
    recall_memory: '检索长期记忆',
    compact_context: '压缩对话上下文',
    tool_search: '按需发现扩展工具',
    manage_process: '管理后台进程',
    manage_plugin: '管理版本化插件包',
    delegate_codex_worker: '派发 Codex CLI 隔离编码',
    delegate_a2a_task: '委派远端 A2A 代理任务',
    lsp_diagnostics: 'LSP 静态诊断检查',
    git_status: '查看 Git 变更状态',
    git_diff: '查看 Git 差异',
    apply_patch: '应用结构化代码补丁',
    browser_control: '浏览器自动化与视觉交互',
  };
  return map[name] ?? `调用工具 ${name}`;
}

interface RecalledMemorySummaryItem {
  id: string;
  title: string;
  kind?: string;
}

function extractMemoryRecalls(toolCalls: ToolCallTrace[]): {
  count: number;
  zeroRecallOnly: boolean;
  items: RecalledMemorySummaryItem[];
} {
  const recallCalls = toolCalls.filter((tc) => tc.name === 'recall_memory' && tc.status === 'done');
  if (recallCalls.length === 0) return { count: 0, zeroRecallOnly: false, items: [] };
  const map = new Map<string, RecalledMemorySummaryItem>();
  let allZero = true;
  for (const tc of recallCalls) {
    const out = tc.output as { zeroRecall?: boolean; items?: Array<{ id?: string; title?: string; kind?: string }> } | null;
    if (!out || typeof out !== 'object') continue;
    if (!out.zeroRecall) allZero = false;
    if (Array.isArray(out.items)) {
      for (const item of out.items) {
        if (typeof item?.id === 'string' && typeof item?.title === 'string' && !map.has(item.id)) {
          map.set(item.id, { id: item.id, title: item.title, kind: item.kind });
        }
      }
    }
  }
  const items = [...map.values()];
  return { count: items.length, zeroRecallOnly: allZero && items.length === 0, items };
}

function MemoryRecallPill({
  toolCalls,
  onToast,
}: {
  toolCalls: ToolCallTrace[];
  onToast?: (msg: string, err?: boolean) => void;
}) {
  const [open, setOpen] = useState(false);
  const [flaggedIds, setFlaggedIds] = useState<Record<string, boolean>>({});
  const summary = extractMemoryRecalls(toolCalls);
  if (summary.count === 0 && !summary.zeroRecallOnly) return null;

  async function handleFlag(id: string) {
    try {
      await memoryApi.reportCounterexample(id);
      setFlaggedIds((prev) => ({ ...prev, [id]: true }));
      onToast?.('已将该记忆标记为反例，后续召回权重将自动下降');
    } catch (err) {
      onToast?.(err instanceof Error ? err.message : '标记反例失败', true);
    }
  }

  return (
    <div className="rounded-xl border border-zinc-200 dark:border-zinc-800 bg-zinc-50/80 dark:bg-zinc-900/50 text-xs overflow-hidden">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className="w-full px-3 py-1.5 flex items-center justify-between gap-2 text-zinc-600 dark:text-zinc-300 hover:bg-zinc-100/70 dark:hover:bg-zinc-800/50 transition"
      >
        <span className="inline-flex items-center gap-1.5 font-medium">
          <Brain className="w-3.5 h-3.5 text-zinc-500" />
          {summary.zeroRecallOnly
            ? '记忆零召回'
            : `使用 ${summary.count} 条记忆`}
        </span>
        {summary.items.length > 0 &&
          (open ? <ChevronDown className="w-3.5 h-3.5" /> : <ChevronRight className="w-3.5 h-3.5" />)}
      </button>
      {open && summary.items.length > 0 && (
        <div className="border-t border-zinc-200/80 dark:border-zinc-800 px-3 py-2 space-y-1.5 bg-white dark:bg-zinc-950/60">
          {summary.items.map((item) => (
            <div key={item.id} className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-1.5 min-w-0">
                {item.kind && (
                  <span className="px-1.5 py-0.5 rounded bg-zinc-100 dark:bg-zinc-800 text-zinc-500 text-[10px]">
                    {item.kind}
                  </span>
                )}
                <span className="text-zinc-700 dark:text-zinc-200 truncate">{item.title}</span>
              </div>
              <button
                type="button"
                disabled={flaggedIds[item.id]}
                onClick={() => void handleFlag(item.id)}
                className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md border border-zinc-200 dark:border-zinc-700 text-[11px] text-zinc-500 hover:text-amber-600 disabled:opacity-40 shrink-0"
              >
                <AlertTriangle className="w-3 h-3" />
                {flaggedIds[item.id] ? '已记反例' : '内容有误'}
              </button>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

function extractDiff(output: unknown): StructuredDiff | null {
  if (!output || typeof output !== 'object') return null;
  const candidate = (output as { diff?: unknown }).diff;
  if (!candidate || typeof candidate !== 'object') return null;
  const d = candidate as Partial<StructuredDiff>;
  if (typeof d.path === 'string' && Array.isArray(d.lines)) {
    return d as StructuredDiff;
  }
  return null;
}

function ActionIconButton({
  label,
  onClick,
  children,
}: {
  label: string;
  onClick: () => void;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-label={label}
      className="relative group/tip inline-flex items-center justify-center p-1.5 rounded-lg text-zinc-400 hover:bg-zinc-100 dark:hover:bg-zinc-800 hover:text-zinc-700 dark:hover:text-zinc-200 transition"
    >
      {children}
      <span className="pointer-events-none absolute bottom-full left-1/2 -translate-x-1/2 mb-1.5 px-2 py-1 rounded-md bg-zinc-900 dark:bg-zinc-100 text-white dark:text-zinc-900 text-[11px] font-medium whitespace-nowrap opacity-0 group-hover/tip:opacity-100 group-focus-visible/tip:opacity-100 transition-opacity shadow-sm z-20">
        {label}
      </span>
    </button>
  );
}

function extractUiArtifact(output: unknown): UiArtifactPayload | null {
  if (!output || typeof output !== 'object') return null;
  const candidate = (output as { uiArtifact?: unknown }).uiArtifact;
  if (!candidate || typeof candidate !== 'object') return null;
  const a = candidate as Partial<UiArtifactPayload>;
  if (typeof a.title === 'string' && typeof a.html === 'string') {
    return { title: a.title, html: a.html, height: Number(a.height) || 340 };
  }
  return null;
}

export interface MessagePluginHostContext {
  matchToolCards?: (toolName: string) => MountedUiPanelView[];
  dark?: boolean;
  sessionId?: string | null;
  sessionTitle?: string | null;
  workspaceName?: string | null;
  onToast?: (msg: string, err?: boolean) => void;
  onOpenWorkspaceFile?: (relPath: string) => void;
  onRequestChatPrompt?: (prompt: string) => void;
  onReportPanelCrash?: (pluginId: string, panelId: string, reason: string) => void;
  onResetPanelQuarantine?: (pluginId: string, panelId: string) => void;
}

interface CommandOutputSummary {
  command?: string;
  exitCode?: number | null;
  timedOut?: boolean;
  timeoutMs?: number;
  truncated?: boolean;
  stdout?: string;
  stderr?: string;
  sandboxBackend?: string;
}

function extractCommandOutput(name: string, output: unknown): CommandOutputSummary | null {
  if (name !== 'run_command' || !output || typeof output !== 'object') return null;
  const o = output as Record<string, unknown>;
  if (typeof o.stdout !== 'string' && typeof o.stderr !== 'string' && o.exitCode === undefined) {
    return null;
  }
  return {
    command: typeof o.command === 'string' ? o.command : undefined,
    exitCode: typeof o.exitCode === 'number' || o.exitCode === null ? o.exitCode : undefined,
    timedOut: o.timedOut === true,
    timeoutMs: typeof o.timeoutMs === 'number' ? o.timeoutMs : undefined,
    truncated: o.truncated === true,
    stdout: typeof o.stdout === 'string' ? o.stdout : '',
    stderr: typeof o.stderr === 'string' ? o.stderr : '',
    sandboxBackend: typeof o.sandboxBackend === 'string' ? o.sandboxBackend : undefined,
  };
}

function ToolCallRow({
  tool,
  pluginCtx,
}: {
  tool: ToolCallTrace;
  pluginCtx?: MessagePluginHostContext;
}) {
  const diff = extractDiff(tool.output);
  const uiArtifact = extractUiArtifact(tool.output);
  const cmdOut = extractCommandOutput(tool.name, tool.output);
  const liveStream = tool.status === 'running' ? tool.streamOutput ?? '' : '';
  const matchedPanels =
    tool.status === 'done' && pluginCtx?.matchToolCards ? pluginCtx.matchToolCards(tool.name) : [];
  const hasRichCard = Boolean(diff || uiArtifact || matchedPanels.length > 0 || liveStream.length > 0);
  const [open, setOpen] = useState(hasRichCard);
  const livePreRef = useRef<HTMLPreElement | null>(null);

  // Auto-expand when diff, UI artifact, or live command stream arrives asynchronously
  useEffect(() => {
    if (hasRichCard) setOpen(true);
  }, [hasRichCard]);

  // Keep live terminal output pinned to tail without scrolling outer chat container
  useEffect(() => {
    const el = livePreRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [liveStream]);

  return (
    <div className="rounded-xl border border-zinc-200 dark:border-zinc-800 bg-zinc-50/80 dark:bg-zinc-900/60 overflow-hidden text-xs">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className="w-full px-3 py-2 flex items-center justify-between gap-2 text-left hover:bg-zinc-100/70 dark:hover:bg-zinc-800/50 transition"
      >
        <div className="flex items-center gap-2 min-w-0">
          {tool.status === 'running' ? (
            <Loader2 className="w-3.5 h-3.5 text-zinc-600 dark:text-zinc-300 animate-spin shrink-0" />
          ) : tool.status === 'error' ? (
            <AlertCircle className="w-3.5 h-3.5 text-rose-500 shrink-0" />
          ) : (
            <CheckCircle2 className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400 shrink-0" />
          )}
          <Wrench className="w-3 h-3 text-zinc-400 shrink-0" />
          <span className="font-medium text-zinc-800 dark:text-zinc-200 truncate">
            {tool.summary || toolFriendlyLabel(tool.name)}
          </span>
          {liveStream.length > 0 && (
            <span className="text-[10px] px-1.5 py-0.5 rounded-full bg-zinc-200/80 dark:bg-zinc-800 text-zinc-700 dark:text-zinc-300 font-medium shrink-0">
              输出中
            </span>
          )}
        </div>
        <div className="flex items-center gap-2 shrink-0 text-zinc-400">
          {diff && (
            <span className="font-mono text-[11px] flex items-center gap-1">
              <span className="text-emerald-600 dark:text-emerald-400">+{diff.added}</span>
              <span className="text-rose-600 dark:text-rose-400">-{diff.removed}</span>
            </span>
          )}
          {tool.durationMs !== undefined && <span className="font-mono text-[11px]">{tool.durationMs}ms</span>}
          {open ? <ChevronDown className="w-3.5 h-3.5" /> : <ChevronRight className="w-3.5 h-3.5" />}
        </div>
      </button>

      {open && (
        <div className="border-t border-zinc-200 dark:border-zinc-800 px-3 py-2.5 space-y-2.5 bg-white dark:bg-zinc-950/70">
          {liveStream.length > 0 && (
            <div className="rounded-lg border border-zinc-800 bg-zinc-950 text-zinc-100 overflow-hidden">
              <div className="px-2.5 py-1 bg-zinc-900 border-b border-zinc-800 flex items-center justify-between text-[10px] font-mono text-zinc-400">
                <span className="truncate">
                  {typeof tool.args.command === 'string' ? `$ ${tool.args.command}` : tool.name}
                </span>
                <span className="text-zinc-400 shrink-0 ml-2">streaming</span>
              </div>
              <pre
                ref={livePreRef}
                className="p-2.5 m-0 max-h-48 overflow-auto font-mono text-[11px] leading-relaxed whitespace-pre-wrap break-all text-zinc-200"
              >
                {liveStream}
              </pre>
            </div>
          )}
          {diff && <DiffViewer diff={diff} />}
          {uiArtifact && <UiArtifactCard artifact={uiArtifact} />}
          {matchedPanels.map((panel) => (
            <div
              key={`${panel.pluginId}:${panel.panelId}`}
              className="rounded-xl border border-zinc-200/80 dark:border-zinc-800 overflow-hidden"
            >
              <PluginSlotHost
                panel={panel}
                dark={Boolean(pluginCtx?.dark)}
                sessionId={pluginCtx?.sessionId}
                sessionTitle={pluginCtx?.sessionTitle}
                workspaceName={pluginCtx?.workspaceName}
                inlineAutoHeight
                toolPayload={tool.output}
                onToast={pluginCtx?.onToast ?? (() => {})}
                onOpenWorkspaceFile={pluginCtx?.onOpenWorkspaceFile}
                onRequestChatPrompt={pluginCtx?.onRequestChatPrompt}
                onReportCrash={pluginCtx?.onReportPanelCrash ?? (() => {})}
                onResetQuarantine={pluginCtx?.onResetPanelQuarantine ?? (() => {})}
              />
            </div>
          ))}
          {cmdOut && liveStream.length === 0 && (
            <div className="rounded-lg border border-zinc-200 dark:border-zinc-800 bg-zinc-950 text-zinc-100 overflow-hidden">
              <div className="px-2.5 py-1.5 bg-zinc-900 border-b border-zinc-800 flex items-center justify-between gap-2 text-[11px] font-mono">
                <span className="text-zinc-300 truncate">
                  $ {cmdOut.command || String(tool.args.command ?? '')}
                </span>
                <span className="flex items-center gap-1.5 shrink-0">
                  {cmdOut.timedOut && (
                    <span className="px-1.5 py-0.5 rounded bg-amber-500/20 text-amber-300 text-[10px]">
                      超时 {cmdOut.timeoutMs ? `${cmdOut.timeoutMs}ms` : ''}
                    </span>
                  )}
                  {cmdOut.truncated && (
                    <span className="px-1.5 py-0.5 rounded bg-zinc-700 text-zinc-300 text-[10px]">
                      已截断
                    </span>
                  )}
                  <span
                    className={`px-1.5 py-0.5 rounded text-[10px] ${
                      cmdOut.exitCode === 0
                        ? 'bg-emerald-500/20 text-emerald-300'
                        : 'bg-rose-500/20 text-rose-300'
                    }`}
                  >
                    exit {cmdOut.exitCode ?? '?'}
                  </span>
                </span>
              </div>
              {(cmdOut.stdout || cmdOut.stderr) ? (
                <pre className="p-2.5 m-0 max-h-56 overflow-auto font-mono text-[11px] leading-relaxed whitespace-pre-wrap break-all text-zinc-200">
                  {[cmdOut.stdout, cmdOut.stderr ? `[stderr]\n${cmdOut.stderr}` : '']
                    .filter(Boolean)
                    .join('\n')}
                </pre>
              ) : (
                <div className="px-2.5 py-2 text-[11px] font-mono text-zinc-500">(无标准输出)</div>
              )}
            </div>
          )}
          {!diff && !uiArtifact && !cmdOut && matchedPanels.length === 0 && liveStream.length === 0 && (
            <div>
              <div className="text-[11px] text-zinc-400 mb-1">参数</div>
              <pre className="text-[11px] font-mono text-zinc-700 dark:text-zinc-300 overflow-x-auto max-h-40 whitespace-pre-wrap">
                {JSON.stringify(tool.args, null, 2)}
              </pre>
            </div>
          )}
          {tool.error && (
            <div className="text-rose-600 dark:text-rose-400 text-[11px] font-mono whitespace-pre-wrap break-words">
              {tool.error}
            </div>
          )}
          {!diff && !uiArtifact && !cmdOut && matchedPanels.length === 0 && tool.output !== undefined && (
            <div>
              <div className="text-[11px] text-zinc-400 mb-1">返回结果</div>
              <pre className="text-[11px] font-mono text-zinc-700 dark:text-zinc-300 overflow-x-auto max-h-56 whitespace-pre-wrap">
                {typeof tool.output === 'string' ? tool.output : JSON.stringify(tool.output, null, 2)}
              </pre>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

export const ChatMessageCard = memo(function ChatMessageCard({
  message,
  isStreaming,
  pluginCtx,
  onEditResend,
  onRewind,
  onFork,
  onSaveNote,
}: {
  message: ChatMessageItem;
  isStreaming?: boolean;
  pluginCtx?: MessagePluginHostContext;
  onEditResend?: (messageId: string, newContent: string) => void;
  onRewind?: (messageId: string) => void;
  onFork?: (messageId: string) => void;
  onSaveNote?: () => void;
}) {
  const [copied, setCopied] = useState(false);
  const [showThinking, setShowThinking] = useState(false);
  const [editing, setEditing] = useState(false);
  const [editText, setEditText] = useState(message.content);

  if (message.role === 'user') {
    const attachments = message.attachments ?? [];
    return (
      <div className="group flex flex-col items-end gap-1.5">
        {editing ? (
          <div className="w-full max-w-[85%] rounded-2xl border border-zinc-400 dark:border-zinc-600 bg-white dark:bg-zinc-900 p-3 space-y-2 shadow-sm">
            <textarea
              value={editText}
              onChange={(e) => setEditText(e.target.value)}
              rows={3}
              autoFocus
              className="w-full resize-none bg-transparent text-sm text-zinc-900 dark:text-zinc-100 focus:outline-none"
            />
            <div className="flex items-center justify-between text-xs">
              <span className="text-[11px] text-zinc-400">重发将回退此步文件快照</span>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => {
                    setEditing(false);
                    setEditText(message.content);
                  }}
                  className="px-2.5 py-1 rounded-lg text-zinc-500 hover:bg-zinc-100 dark:hover:bg-zinc-800"
                >
                  取消
                </button>
                <button
                  type="button"
                  disabled={!editText.trim()}
                  onClick={() => {
                    setEditing(false);
                    onEditResend?.(message.id, editText.trim());
                  }}
                  className="px-3 py-1 rounded-lg bg-zinc-900 dark:bg-zinc-100 text-white dark:text-zinc-900 font-medium disabled:opacity-40"
                >
                  保存并重发
                </button>
              </div>
            </div>
          </div>
        ) : (
          <>
            {attachments.length > 0 && (
              <div className="flex flex-wrap justify-end gap-2 max-w-[82%]">
                {attachments.map((att) =>
                  att.kind === 'image' && att.dataUrl ? (
                    <img
                      key={att.id}
                      src={att.dataUrl}
                      alt={att.name}
                      className="max-h-36 rounded-xl border border-zinc-200 dark:border-zinc-800 object-cover shadow-2xs"
                    />
                  ) : (
                    <span
                      key={att.id}
                      className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-xl border border-zinc-200 dark:border-zinc-800 bg-zinc-50 dark:bg-zinc-900 text-xs text-zinc-600 dark:text-zinc-300"
                    >
                      {att.kind === 'image' ? (
                        <ImageIcon className="w-3.5 h-3.5 text-zinc-500" />
                      ) : (
                        <FileText className="w-3.5 h-3.5 text-zinc-500" />
                      )}
                      <span className="truncate max-w-[180px]">{att.name}</span>
                    </span>
                  ),
                )}
              </div>
            )}
            <div className="max-w-[82%] rounded-2xl rounded-tr-sm bg-zinc-900 dark:bg-zinc-100 text-white dark:text-zinc-900 px-4 py-2.5 text-[14px] leading-relaxed shadow-sm whitespace-pre-wrap">
              {message.content}
            </div>
            <div className="flex items-center gap-0.5 sm:opacity-0 sm:group-hover:opacity-100 focus-within:opacity-100 transition-opacity">
              <ActionIconButton
                label={copied ? '已复制' : '复制'}
                onClick={() => {
                  void copyTextToClipboard(message.content).then((ok) => {
                    if (!ok) return;
                    setCopied(true);
                    setTimeout(() => setCopied(false), 1600);
                  });
                }}
              >
                {copied ? <Check className="w-3.5 h-3.5 text-emerald-500" /> : <Copy className="w-3.5 h-3.5" />}
              </ActionIconButton>
              {onEditResend && (
                <ActionIconButton
                  label="编辑重发"
                  onClick={() => {
                    setEditText(message.content);
                    setEditing(true);
                  }}
                >
                  <Pencil className="w-3.5 h-3.5" />
                </ActionIconButton>
              )}
            </div>
          </>
        )}
      </div>
    );
  }

  return (
    <div className="group flex flex-col gap-2.5">
      {message.reasoning && (
        <div className="rounded-xl border border-zinc-200 dark:border-zinc-800 bg-zinc-50 dark:bg-zinc-900/50 text-xs">
          <button
            type="button"
            onClick={() => setShowThinking((v) => !v)}
            className="w-full px-3 py-2 flex items-center justify-between text-zinc-500 dark:text-zinc-400 hover:text-zinc-800 dark:hover:text-zinc-200"
          >
            <span className="inline-flex items-center gap-1.5 font-medium">
              <Sparkles className="w-3.5 h-3.5 text-zinc-500" />
              思考过程
            </span>
            {showThinking ? <ChevronDown className="w-3.5 h-3.5" /> : <ChevronRight className="w-3.5 h-3.5" />}
          </button>
          {showThinking && (
            <div className="px-3 pb-3 pt-1 text-zinc-600 dark:text-zinc-400 whitespace-pre-wrap leading-relaxed border-t border-zinc-200/70 dark:border-zinc-800/70">
              {message.reasoning}
            </div>
          )}
        </div>
      )}

      {message.toolCalls.length > 0 && (
        <div className="space-y-1.5">
          <MemoryRecallPill toolCalls={message.toolCalls} onToast={pluginCtx?.onToast} />
          {message.toolCalls.map((tc) => (
            <ToolCallRow key={tc.id} tool={tc} pluginCtx={pluginCtx} />
          ))}
        </div>
      )}

      <div className="prose-chat text-[14.5px] text-zinc-800 dark:text-zinc-100 [&_:not(pre)>code]:bg-zinc-100 dark:[&_:not(pre)>code]:bg-zinc-800">
        {message.content ? (
          <ReactMarkdown
            remarkPlugins={[remarkGfm]}
            components={{
              a({ href, children, ...rest }) {
                return (
                  <a
                    {...rest}
                    href={href}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="text-zinc-900 dark:text-zinc-100 underline decoration-zinc-400 underline-offset-2 hover:decoration-zinc-900 dark:hover:decoration-zinc-100"
                  >
                    {children}
                  </a>
                );
              },
              table({ children, ...rest }) {
                return (
                  <div className="overflow-x-auto my-2">
                    <table {...rest}>{children}</table>
                  </div>
                );
              },
              img({ src, alt }) {
                const safeSrc =
                  typeof src === 'string' &&
                  (src.startsWith('data:image/') || src.startsWith('blob:') || src.startsWith('/'))
                    ? src
                    : null;
                if (!safeSrc) {
                  return <span className="text-xs text-zinc-400">[外部图片已屏蔽: {alt || src}]</span>;
                }
                return <img src={safeSrc} alt={alt || ''} className="max-w-full rounded-xl my-2" />;
              },
              pre({ children }) {
                const child = Array.isArray(children) ? children[0] : children;
                if (child && typeof child === 'object' && 'props' in child) {
                  const props = (child as { props?: { className?: string; children?: unknown } }).props;
                  const match = /language-([^\s]+)/.exec(props?.className ?? '');
                  const rawCode = String(props?.children ?? '').replace(/\n$/, '');
                  return <CodeFenceBlock language={match?.[1] ?? ''} code={rawCode} />;
                }
                return <pre className="p-3 rounded-xl bg-zinc-900 text-zinc-100 overflow-x-auto">{children}</pre>;
              },
            }}
          >
            {message.content}
          </ReactMarkdown>
        ) : isStreaming ? (
          <span className="inline-flex items-center gap-2 text-zinc-400 text-sm">
            <Loader2 className="w-4 h-4 animate-spin" />
            正在思考...
          </span>
        ) : null}
      </div>

      {!isStreaming && (
        <div className="flex items-center gap-0.5 sm:opacity-0 sm:group-hover:opacity-100 focus-within:opacity-100 transition-opacity text-xs text-zinc-400">
          <ActionIconButton
            label={copied ? '已复制' : '复制'}
            onClick={() => {
              void copyTextToClipboard(message.content).then((ok) => {
                if (!ok) return;
                setCopied(true);
                setTimeout(() => setCopied(false), 1600);
              });
            }}
          >
            {copied ? <Check className="w-3.5 h-3.5 text-emerald-500" /> : <Copy className="w-3.5 h-3.5" />}
          </ActionIconButton>
          {onFork && (
            <ActionIconButton label="从此分叉" onClick={() => onFork(message.id)}>
              <GitFork className="w-3.5 h-3.5" />
            </ActionIconButton>
          )}
          {onRewind && message.checkpointId && (
            <ActionIconButton label="撤回此步并恢复文件" onClick={() => onRewind(message.id)}>
              <RotateCcw className="w-3.5 h-3.5" />
            </ActionIconButton>
          )}
          {onSaveNote && (
            <ActionIconButton label="总结为经验笔记" onClick={onSaveNote}>
              <BookmarkPlus className="w-3.5 h-3.5" />
            </ActionIconButton>
          )}
          {message.usage && message.usage.totalTokens > 0 && (
            <span className="ml-auto font-mono text-[11px] text-zinc-400 whitespace-nowrap shrink-0">
              {message.usage.totalTokens.toLocaleString()} tokens
              {message.usage.cachedPromptTokens > 0
                ? ` | 缓存命中 ${message.usage.cachedPromptTokens.toLocaleString()}`
                : ''}
            </span>
          )}
        </div>
      )}
    </div>
  );
});
