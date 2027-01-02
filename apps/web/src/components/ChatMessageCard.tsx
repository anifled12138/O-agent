import { messageTimeline } from './messageTimeline';
import { AttachmentPreview } from './AttachmentPreview';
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
  Sparkles,
  Pencil,
  Brain,
  FileClock,
  AlertTriangle,
} from 'lucide-react';
import type { MountedUiPanelView } from '@harness/api-contracts';
import type { ChatMessageItem, StructuredDiff, ToolCallTrace, UiArtifactPayload } from '../api';
import { memoryApi } from '../services/workbenchApi';
import { CheckpointFileUndoPopover } from './CheckpointFileUndoPopover';
import { copyTextToClipboard } from '../utils/clipboard';
import { DiffViewer } from './DiffViewer';
import { UiArtifactCard, type ArtifactAction } from './UiArtifactCard';
import { PluginSlotHost } from './plugins/PluginSlotHost';
import { MessageDecorators } from '../extensions/MessageDecorators';

function ExecutionTime({ start }: { start?: string }) {
  if (!start || !Number.isFinite(Date.parse(start))) return null;
  const date = new Date(start);
  return <time dateTime={start} title={date.toLocaleString()}
    className="text-[13px] leading-none text-zinc-500 dark:text-zinc-300 tabular-nums shrink-0">
    {date.toDateString() === new Date().toDateString() ? '' : date.toLocaleDateString() + ' '}
    {date.toLocaleTimeString(undefined, { hour12: false, hour: '2-digit', minute: '2-digit' })}
  </time>;
}

function formatDurationCompact(ms?: number): string {
  if (ms === undefined || ms < 0) return '';
  if (ms < 1000) return `${ms}ms`;
  const sec = ms / 1000;
  if (sec < 60) return `${sec.toFixed(sec < 10 ? 1 : 0)}s`;
  const min = Math.floor(Math.round(sec) / 60);
  const rem = Math.round(sec) % 60;
  return rem > 0 ? `${min}分${rem}秒` : `${min}分钟`;
}

function CodeFenceBlock({ language, code }: { language: string; code: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <div className="my-2.5 rounded-xl overflow-hidden border border-zinc-200/90 dark:border-zinc-800 bg-zinc-50 dark:bg-zinc-900/90 text-zinc-800 dark:text-zinc-100">
      <div className="px-3 py-1.5 bg-zinc-100/80 dark:bg-zinc-800/70 border-b border-zinc-200/80 dark:border-zinc-800 flex items-center justify-between text-[11px] text-zinc-500 dark:text-zinc-400">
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
          className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded hover:bg-zinc-200/70 dark:hover:bg-zinc-700/70 hover:text-zinc-900 dark:hover:text-zinc-100 transition"
          title="复制代码"
        >
          {copied ? <Check className="w-3 h-3 text-emerald-600 dark:text-emerald-400" /> : <Copy className="w-3 h-3" />}
          <span>{copied ? '已复制' : '复制'}</span>
        </button>
      </div>
      <pre className="p-3 m-0 overflow-x-auto text-[12.5px] leading-relaxed font-mono bg-transparent border-0 text-zinc-800 dark:text-zinc-100">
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
    manage_client_extension: '管理开放前端实时扩展',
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
    <div className="rounded-xl border border-zinc-200/80 dark:border-zinc-800 bg-zinc-50/70 dark:bg-zinc-900/50 text-xs overflow-hidden">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className="w-full px-3 py-1.5 flex items-center justify-between gap-2 text-zinc-600 dark:text-zinc-300 hover:bg-zinc-100/70 dark:hover:bg-zinc-800/50 transition"
      >
        <span className="inline-flex items-center gap-1.5 font-medium">
          <Brain className="w-3.5 h-3.5 text-zinc-500" />
          {summary.zeroRecallOnly ? '记忆零召回' : `使用 ${summary.count} 条记忆`}
        </span>
        {summary.items.length > 0 &&
          (open ? <ChevronDown className="w-3.5 h-3.5" /> : <ChevronRight className="w-3.5 h-3.5" />)}
      </button>
      {open && summary.items.length > 0 && (
        <div className="border-t border-zinc-200/80 dark:border-zinc-800 px-3 py-2 space-y-1.5 bg-white/80 dark:bg-zinc-950/60">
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
  expanded,
  onClick,
  children,
}: {
  label: string;
  expanded?: boolean;
  onClick: () => void;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-label={label}
      aria-expanded={expanded}
      data-oa-tip=""
      className="inline-flex items-center justify-center p-1.5 rounded-lg text-zinc-500 dark:text-zinc-300 hover:bg-zinc-100 dark:hover:bg-zinc-800 hover:text-zinc-800 dark:hover:text-zinc-100 transition"
    >
      {children}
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

function fields(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' ? value as Record<string, unknown> : {};
}

export function hasWriteGuard(value: unknown): boolean {
  const data = fields(value);
  return data.forbidWriteConstraint === true ||
    (typeof data.forbidWriteConstraint === 'string' && !!data.forbidWriteConstraint.trim()) ||
    data.intent === 'forbid_constraint' || data.reason === 'forbid_constraint' ||
    (typeof data.error === 'string' && data.error.startsWith('用户已禁止写入：'));
}

function blockedWrite(tool: ToolCallTrace) {
  return hasWriteGuard(tool) || hasWriteGuard(tool.output) ||
    hasWriteGuard(fields(tool).metadata) || hasWriteGuard(fields(tool.output).metadata);
}

function routingLabels(tool: ToolCallTrace): string[] {
  if (tool.name !== 'spawn_subagent') return [];
  const output = fields(tool.output);
  const trace = fields(tool);
  const tasks = Array.isArray(output.tasks) ? output.tasks : [output];
  return tasks.flatMap(task => {
    const result = fields(task);
    const sources = [result, fields(result.metadata), trace, fields(trace.metadata)];
    const routing = fields(sources.find(source => source.routing)?.routing);
    const reason = routing.routingReason ?? sources.find(source => source.routingReason)?.routingReason;
    const fast = reason === 'fast_tier_auto';
    const model = routing.selectedModel ?? routing.model ?? sources.find(source => source.selectedModel)?.selectedModel;
    const name = typeof model === 'string' ? model.trim() : '';
    if (!fast && !name) return [];
    return [(fast ? '快速模型' : '子代理模型') + (name ? ' ' + name : '')];
  });
}

function TracePill({ label }: { label: string }) {
  return (
    <span title={label} className="max-w-full truncate rounded-full bg-zinc-100 px-2 py-0.5 text-[11px] font-normal text-zinc-600 dark:bg-zinc-800 dark:text-zinc-300">
      {label}
    </span>
  );
}

const deliveryLabels = {
  verified: '已验证',
  partially_verified: '部分验证',
  failed: '验收未通过',
};

const assertionLabels = {
  file_exists: '文件存在',
  json_valid: 'JSON 有效',
  file_deleted: '文件已删除',
  command_passed: '命令通过',
};

// Only the display fields from the runtime report cross this untyped message boundary.
interface DeliveryEvidenceView {
  honestStatus: keyof typeof deliveryLabels;
  verifiedAssertions: { kind: keyof typeof assertionLabels; target: string; ok: true }[];
  unverifiedFiles: string[];
  failedAssertions: { target: string; detail: string }[];
  suggestedVerificationCommands?: { command: string }[];
}

function isDeliveryEvidence(value: unknown): value is DeliveryEvidenceView {
  const { honestStatus, verifiedAssertions, unverifiedFiles, failedAssertions, suggestedVerificationCommands } = fields(value);
  const nonempty = (text: unknown) => typeof text === 'string' && !!text.trim();
  if (Array.isArray(value) ||
    !Array.isArray(verifiedAssertions) || !verifiedAssertions.every(a => a?.ok === true && nonempty(a.target) &&
      typeof a.kind === 'string' && Object.hasOwn(assertionLabels, a.kind)) ||
    !Array.isArray(unverifiedFiles) || !unverifiedFiles.every(nonempty) ||
    !Array.isArray(failedAssertions) || !failedAssertions.every(a => nonempty(a?.target) && typeof a.detail === 'string') ||
    (suggestedVerificationCommands !== undefined && (!Array.isArray(suggestedVerificationCommands) ||
      !suggestedVerificationCommands.every(item => nonempty(item?.command))))) return false;

  // Never show a success label alongside unresolved failures or unchecked files.
  if (failedAssertions.length) return honestStatus === 'failed';
  return honestStatus === (unverifiedFiles.length ? 'partially_verified' : 'verified');
}

function extractDeliveryEvidence(message: ChatMessageItem): DeliveryEvidenceView | null {
  const data = fields(message);
  const metadata = fields(data.metadata);
  const evidence = fields(data.verification).deliveryEvidence ?? fields(data.verificationReport).deliveryEvidence ??
    fields(metadata.verification).deliveryEvidence ?? metadata.deliveryEvidence ?? data.deliveryEvidence;
  return isDeliveryEvidence(evidence) ? evidence : null;
}

function DeliveryEvidenceDetails({ evidence, open }: { evidence: DeliveryEvidenceView; open: boolean }) {
  const { verifiedAssertions, unverifiedFiles, failedAssertions, suggestedVerificationCommands } = evidence;
  return (
    <div
      data-oa-region="delivery-evidence"
      aria-hidden={!open}
      className={`grid text-xs text-zinc-600 dark:text-zinc-300 motion-safe:transition-[grid-template-rows,visibility] ${open ? 'grid-rows-[1fr]' : 'invisible grid-rows-[0fr]'}`}
    >
      <div className="min-h-0 overflow-hidden">
        <div className="mt-1.5 space-y-1.5 rounded-lg bg-zinc-50 px-3 py-2 leading-relaxed [overflow-wrap:anywhere] dark:bg-zinc-900">
          <div>
            已验证 {verifiedAssertions.length} 项
            {verifiedAssertions.map(({ kind, target }, i) => <div key={i}>{assertionLabels[kind]}：{target}</div>)}
          </div>
          {unverifiedFiles.length > 0 && (
            <div>未验证文件{unverifiedFiles.map(file => <div key={file}>{file}</div>)}</div>
          )}
          {failedAssertions.length > 0 && (
            <div>未通过的检查{failedAssertions.map(({ target, detail }, i) => (
              <div key={i}>{target}：{detail}</div>
            ))}</div>
          )}
          {!!suggestedVerificationCommands?.length && (
            <div>建议验证命令{suggestedVerificationCommands.map(({ command }, i) => (
              <code key={i} className="block whitespace-pre-wrap font-mono">{command}</code>
            ))}</div>
          )}
        </div>
      </div>
    </div>
  );
}

function RoutingPill({ labels }: { labels: string[] }) {
  const unique = [...new Set(labels)];
  return unique.length ? <TracePill label={unique.join('、')} /> : null;
}

/**
 * Level 2 -> Level 3 individual tool/command step row.
 * Always collapsed by default so command outputs never flood the conversation stream.
 */
function ToolStepRow({ tool }: { tool: ToolCallTrace }) {
  const blocked = blockedWrite(tool);
  const labels = routingLabels(tool);
  const diff = extractDiff(tool.output);
  const cmdOut = extractCommandOutput(tool.name, tool.output);
  const liveStream = tool.status === 'running' ? tool.streamOutput ?? '' : '';
  const [open, setOpen] = useState(false);
  const livePreRef = useRef<HTMLPreElement | null>(null);

  useEffect(() => {
    const el = livePreRef.current;
    if (el && open) el.scrollTop = el.scrollHeight;
  }, [liveStream, open]);

  return (
    <div className="text-xs">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        className={`w-full px-2.5 py-1.5 rounded-lg flex items-center justify-between gap-2 text-left transition ${
          open
            ? 'bg-zinc-100/90 dark:bg-zinc-800/80 text-zinc-900 dark:text-zinc-100'
            : 'text-zinc-600 dark:text-zinc-300 hover:bg-zinc-100/75 dark:hover:bg-zinc-800/55'
        }`}
      >
        <div className={`flex items-center gap-x-2 gap-y-1 min-w-0 ${blocked || labels.length ? 'flex-wrap' : ''}`}>
          {tool.status === 'running' ? (
            <Loader2 className="w-3.5 h-3.5 text-zinc-500 dark:text-zinc-400 animate-spin shrink-0" />
          ) : blocked ? (
            <AlertCircle className="w-3.5 h-3.5 shrink-0" />
          ) : tool.status === 'error' ? (
            <AlertCircle className="w-3.5 h-3.5 text-rose-500 shrink-0" />
          ) : labels.length ? (
            <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />
          ) : (
            <CheckCircle2 className="w-3.5 h-3.5 text-emerald-600/90 dark:text-emerald-400/90 shrink-0" />
          )}
          <span className="truncate font-normal text-zinc-700 dark:text-zinc-200">
            {blocked ? toolFriendlyLabel(tool.name) : tool.summary || toolFriendlyLabel(tool.name)}
          </span>
          <RoutingPill labels={labels} />
          {blocked && <TracePill label="已拦截写入" />}
          {liveStream.length > 0 && (
            <span className="text-[10px] px-1.5 py-0.5 rounded-full bg-zinc-200/80 dark:bg-zinc-700/80 text-zinc-600 dark:text-zinc-300 shrink-0">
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

          {tool.durationMs !== undefined && (
            <span className="font-mono text-[11px] tabular-nums">{formatDurationCompact(tool.durationMs)}</span>
          )}
          {open ? <ChevronDown className="w-3.5 h-3.5" /> : <ChevronRight className="w-3.5 h-3.5" />}
        </div>
      </button>

      {/* Level 3: Detailed command output / diff / JSON (soft light & dark neutral surface) */}
      {open && (
        <div className="mt-1.5 mb-2 ml-2 space-y-2">
          {liveStream.length > 0 && (
            <div className="rounded-xl border border-zinc-200/90 dark:border-zinc-800 bg-zinc-50 dark:bg-zinc-900/90 text-zinc-800 dark:text-zinc-100 overflow-hidden">
              <div className="px-2.5 py-1.5 bg-zinc-100/80 dark:bg-zinc-800/70 border-b border-zinc-200/80 dark:border-zinc-800 flex items-center justify-between text-[11px] font-mono text-zinc-600 dark:text-zinc-400">
                <span className="truncate">
                  {typeof tool.args.command === 'string' ? `$ ${tool.args.command}` : tool.name}
                </span>
                <span className="text-zinc-500 dark:text-zinc-400 shrink-0 ml-2">streaming</span>
              </div>
              <pre
                ref={livePreRef}
                className="p-2.5 m-0 max-h-56 overflow-auto font-mono text-[11.5px] leading-relaxed whitespace-pre-wrap break-all text-zinc-700 dark:text-zinc-200"
              >
                {liveStream}
              </pre>
            </div>
          )}
          {diff && <DiffViewer diff={diff} />}
          {cmdOut && liveStream.length === 0 && (
            <div className="rounded-xl border border-zinc-200/90 dark:border-zinc-800 bg-zinc-50 dark:bg-zinc-900/90 text-zinc-800 dark:text-zinc-100 overflow-hidden">
              <div className="px-2.5 py-1.5 bg-zinc-100/80 dark:bg-zinc-800/70 border-b border-zinc-200/80 dark:border-zinc-800 flex items-center justify-between gap-2 text-[11px] font-mono">
                <span className="text-zinc-700 dark:text-zinc-300 truncate">
                  $ {cmdOut.command || String(tool.args.command ?? '')}
                </span>
                <span className="flex items-center gap-1.5 shrink-0">
                  {cmdOut.timedOut && (
                    <span className="px-1.5 py-0.5 rounded bg-amber-500/15 text-amber-700 dark:text-amber-300 text-[10px]">
                      超时 {cmdOut.timeoutMs ? `${cmdOut.timeoutMs}ms` : ''}
                    </span>
                  )}
                  {cmdOut.truncated && (
                    <span className="px-1.5 py-0.5 rounded bg-zinc-200/90 dark:bg-zinc-700 text-zinc-600 dark:text-zinc-300 text-[10px]">
                      已截断
                    </span>
                  )}
                  <span
                    className={`px-1.5 py-0.5 rounded text-[10px] ${
                      cmdOut.exitCode === 0
                        ? 'bg-emerald-500/12 text-emerald-700 dark:bg-emerald-500/18 dark:text-emerald-300'
                        : 'bg-rose-500/12 text-rose-700 dark:bg-rose-500/18 dark:text-rose-300'
                    }`}
                  >
                    exit {cmdOut.exitCode ?? '?'}
                  </span>
                </span>
              </div>
              {cmdOut.stdout || cmdOut.stderr ? (
                <pre className="p-2.5 m-0 max-h-60 overflow-auto font-mono text-[11.5px] leading-relaxed whitespace-pre-wrap break-all text-zinc-700 dark:text-zinc-200">
                  {[cmdOut.stdout, cmdOut.stderr ? `[stderr]\n${cmdOut.stderr}` : '']
                    .filter(Boolean)
                    .join('\n')}
                </pre>
              ) : (
                <div className="px-2.5 py-2 text-[11px] font-mono text-zinc-400">(无标准输出)</div>
              )}
            </div>
          )}
          {!diff && !cmdOut && liveStream.length === 0 && (
            <div className="rounded-xl border border-zinc-200/80 dark:border-zinc-800 bg-zinc-50/80 dark:bg-zinc-900/70 p-2.5 space-y-2">
              <div>
                <div className="text-[11px] text-zinc-400 mb-1">参数</div>
                <pre className="text-[11px] font-mono text-zinc-700 dark:text-zinc-300 overflow-x-auto max-h-40 whitespace-pre-wrap">
                  {JSON.stringify(tool.args, null, 2)}
                </pre>
              </div>
              {tool.output !== undefined && (
                <div>
                  <div className="text-[11px] text-zinc-400 mb-1">返回结果</div>
                  <pre className="text-[11px] font-mono text-zinc-700 dark:text-zinc-300 overflow-x-auto max-h-56 whitespace-pre-wrap">
                    {typeof tool.output === 'string' ? tool.output : JSON.stringify(tool.output, null, 2)}
                  </pre>
                </div>
              )}
            </div>
          )}
          {tool.error && (
            <div className="rounded-lg bg-rose-50/90 dark:bg-rose-950/30 border border-rose-200/80 dark:border-rose-900/50 px-2.5 py-2 text-rose-700 dark:text-rose-300 text-[11px] font-mono whitespace-pre-wrap break-words">
              {tool.error}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

/**
 * Level 1 -> Level 2 -> Level 3 progressive disclosure container for a turn's tool calls.
 * Level 1 is collapsed by default to keep conversation focus clean.
 */
function ToolExecutionGroup({
  toolCalls,
  writeGuard,
  pluginCtx,
  onArtifactAction,
}: {
  toolCalls: ToolCallTrace[];
  writeGuard?: boolean;
  pluginCtx?: MessagePluginHostContext;
  onArtifactAction?: ArtifactAction;
}) {
  const [groupOpen, setGroupOpen] = useState(false);

  const runningCall = toolCalls.find((tc) => tc.status === 'running');
  const blocked = toolCalls.some(blockedWrite);
  const labels = groupOpen ? [] : toolCalls.flatMap(routingLabels);
  const showGuard = writeGuard || (blocked && !groupOpen);
  const errorCount = toolCalls.filter((tc) => tc.status === 'error' && !blockedWrite(tc)).length;
  const doneCount = toolCalls.filter((tc) => tc.status !== 'running').length;
  const totalDurationMs = toolCalls.reduce((sum, tc) => sum + (tc.durationMs ?? 0), 0);
  const durationLabel = toolCalls.some(t => t.durationMs !== undefined) ? formatDurationCompact(totalDurationMs) : '';
  const command = toolCalls.length === 1 && toolCalls[0].name === 'run_command' &&
    typeof toolCalls[0].args.command === 'string' && !blocked ? toolCalls[0].args.command : undefined;


  return (
    <div className="space-y-2">
      <MemoryRecallPill toolCalls={toolCalls} onToast={pluginCtx?.onToast} />

      <div>
        {/* Level 1: Quiet outer task execution summary bar (collapsed by default) */}
        <button
          type="button"
          aria-expanded={groupOpen}
          onClick={() => setGroupOpen((v) => !v)}
          className={`inline-flex items-center gap-x-2 gap-y-1 py-1 px-1.5 -ml-1.5 rounded-lg text-xs text-zinc-500 dark:text-zinc-400 hover:text-zinc-900 dark:hover:text-zinc-100 hover:bg-zinc-100/80 dark:hover:bg-zinc-800/60 transition max-w-full ${showGuard || labels.length ? 'flex-wrap' : ''}`}
        >
          {runningCall ? (
            <Loader2 className="w-3.5 h-3.5 animate-spin text-zinc-500 dark:text-zinc-400 shrink-0" />
          ) : errorCount > 0 ? (
            <AlertCircle className="w-3.5 h-3.5 text-rose-500 shrink-0" />
          ) : blocked ? (
            <AlertCircle className="w-3.5 h-3.5 shrink-0" />
          ) : (
            <CheckCircle2 className="w-3.5 h-3.5 text-zinc-400 dark:text-zinc-500 shrink-0" />
          )}
          <span className="truncate font-medium">
            {runningCall
              ? `正在执行 ${runningCall.summary || toolFriendlyLabel(runningCall.name)}`
              : toolCalls.length === 1 ? toolFriendlyLabel(toolCalls[0].name) : `已执行 ${toolCalls.length} 个步骤`}
          </span>
          {command && <code className="min-w-0 truncate text-[11px]">{command}</code>}
          <RoutingPill labels={labels} />
          {showGuard && <TracePill label={writeGuard ? '只读保护中' : '已拦截写入'} />}
          {runningCall && (
            <span className="font-mono text-[11px] text-zinc-400 tabular-nums shrink-0">
              {doneCount}/{toolCalls.length}
            </span>
          )}

          {!runningCall && durationLabel && (
            <span className="font-mono text-[11px] text-zinc-400 tabular-nums shrink-0">
              {toolCalls.length > 1 ? '累计 ' : ''}{durationLabel}
            </span>
          )}
          {errorCount > 0 && (
            <span className="text-[11px] text-rose-500 shrink-0">{errorCount} 失败</span>
          )}
          {groupOpen ? (
            <ChevronDown className="w-3.5 h-3.5 text-zinc-400 shrink-0" />
          ) : (
            <ChevronRight className="w-3.5 h-3.5 text-zinc-400 shrink-0" />
          )}
        </button>

        {/* Level 2: Compact list of individual steps (each row collapsed by default) */}
        {groupOpen && (
          <div className="mt-1.5 pl-2.5 ml-1 border-l border-zinc-200/90 dark:border-zinc-800 space-y-0.5">
            {toolCalls.map((tc) => (
              <ToolStepRow key={tc.id} tool={tc} />
            ))}
          </div>
        )}
      </div>

      <ToolSurfaces toolCalls={toolCalls} pluginCtx={pluginCtx} onArtifactAction={onArtifactAction} />
    </div>
  );
}

function ToolSurfaces({ toolCalls, pluginCtx, onArtifactAction }: {
  toolCalls: ToolCallTrace[];
  pluginCtx?: MessagePluginHostContext;
  onArtifactAction?: ArtifactAction;
}) {
  // Surface explicit interactive UI artifacts & mounted plugin tool-cards outside the collapsed trace
  const surfacedArtifacts: Array<{ key: string; artifact: UiArtifactPayload }> = [];
  const surfacedPanels: Array<{ key: string; panel: MountedUiPanelView; payload: unknown }> = [];
  for (const tc of toolCalls) {
    const artifact = extractUiArtifact(tc.output);
    if (artifact) surfacedArtifacts.push({ key: `${tc.id}:artifact`, artifact });
    if (tc.status === 'done' && pluginCtx?.matchToolCards) {
      for (const panel of pluginCtx.matchToolCards(tc.name)) {
        surfacedPanels.push({
          key: `${tc.id}:${panel.pluginId}:${panel.panelId}`,
          panel,
          payload: tc.output,
        });
      }
    }
  }

  return (
    <>
      {/* Interactive UI cards remain directly accessible */}
      {surfacedArtifacts.map(({ key, artifact }) => (
        <UiArtifactCard key={key} artifact={artifact} onArtifactAction={onArtifactAction} />
      ))}
      {surfacedPanels.map(({ key, panel, payload }) => (
        <div
          key={key}
          className="rounded-xl border border-zinc-200/80 dark:border-zinc-800 overflow-hidden"
        >
          <PluginSlotHost
            panel={panel}
            dark={Boolean(pluginCtx?.dark)}
            sessionId={pluginCtx?.sessionId}
            sessionTitle={pluginCtx?.sessionTitle}
            workspaceName={pluginCtx?.workspaceName}
            inlineAutoHeight
            toolPayload={payload}
            onToast={pluginCtx?.onToast ?? (() => {})}
            onOpenWorkspaceFile={pluginCtx?.onOpenWorkspaceFile}
            onRequestChatPrompt={pluginCtx?.onRequestChatPrompt}
            onReportCrash={pluginCtx?.onReportPanelCrash ?? (() => {})}
            onResetQuarantine={pluginCtx?.onResetPanelQuarantine ?? (() => {})}
          />
        </div>
      ))}
    </>
  );
}

const Thought = memo(function Thought({ value }: { value: string }) {
  const [showThinking, setShowThinking] = useState(false);
  return (
    <div className="rounded-xl border border-zinc-200/80 dark:border-zinc-800 bg-zinc-50/75 dark:bg-zinc-900/50 text-xs">
      <button
        type="button"
        aria-expanded={showThinking}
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
          {value}
        </div>
      )}
    </div>
  );
});

const Prose = memo(function Prose({ value }: { value: string }) {
  return (
    <div className="prose-chat text-[14.5px] text-zinc-800 dark:text-zinc-100 [&_:not(pre)>code]:bg-zinc-100 dark:[&_:not(pre)>code]:bg-zinc-800">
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
            return (
              <pre className="p-3 rounded-xl border border-zinc-200/90 dark:border-zinc-800 bg-zinc-50 dark:bg-zinc-900/90 text-zinc-800 dark:text-zinc-100 overflow-x-auto">
                {children}
              </pre>
            );
          },
        }}
      >
        {value}
      </ReactMarkdown>
    </div>
  );
});

export const ChatMessageCard = memo(function ChatMessageCard({
  message,
  isStreaming,
  steeringGuard,
  pluginCtx,
  onArtifactAction,
  onAddFiles,
  onEditResend,
  onRewind,
  onFork,
  onSaveNote,
}: {
  message: ChatMessageItem;
  isStreaming?: boolean;
  steeringGuard?: boolean;
  pluginCtx?: MessagePluginHostContext;
  onArtifactAction?: ArtifactAction;
  onAddFiles?: (files: File[], replaceId?: string) => Promise<boolean>;
  onEditResend?: (messageId: string, newContent: string) => void;
  onRewind?: (messageId: string) => void;
  onFork?: (messageId: string) => void;
  onSaveNote?: () => void;
}) {
  const [copied, setCopied] = useState(false);
  const [processOpen, setProcessOpen] = useState(false);
  const [undoOpen, setUndoOpen] = useState(false);
  const [evidenceOpen, setEvidenceOpen] = useState(false);
  const [editing, setEditing] = useState(false);
  const [editText, setEditText] = useState(message.content);
  const writeGuard = isStreaming && (steeringGuard || hasWriteGuard(message) || message.toolCalls.some(blockedWrite));

  if (message.role === 'user') {
    const attachments = message.attachments ?? [];
    return (
      <div data-oa-region="chat-message" data-role="user" className="group flex flex-col items-end gap-1.5">
        <MessageDecorators message={message} position="before-content" dark={Boolean(pluginCtx?.dark)} />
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
                {attachments.map(att => (
                  <AttachmentPreview key={att.id} history attachment={att} sessionId={message.sessionId}
                    onAddFiles={onAddFiles} />
                ))}
              </div>
            )}
            <div className="oa-user-bubble max-w-[82%] rounded-2xl rounded-tr-sm bg-zinc-100/95 dark:bg-zinc-800/85 border border-zinc-200/80 dark:border-zinc-700/70 text-zinc-900 dark:text-zinc-100 px-4 py-2.5 text-[14px] leading-relaxed shadow-2xs whitespace-pre-wrap">
              {message.content}
            </div>
            <MessageDecorators message={message} position="after-content" dark={Boolean(pluginCtx?.dark)} />
            <div className="flex items-center justify-end gap-1.5">
              <ExecutionTime start={message.createdAt} />
              <div className="oa-hover-actions flex items-center gap-0.5 transition-opacity">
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
            </div>
          </>
        )}
      </div>
    );
  }

  const stopped = !isStreaming && /_（(?:已由用户手动停止生成|已停止生成)）_\s*$/.test(message.content);
  const body = stopped ? message.content.slice(0, message.content.lastIndexOf('_（')).trimEnd() : message.content;
  const { parts, final } = messageTimeline({ content: body, toolCalls: message.toolCalls }, isStreaming);
  const progress = !isStreaming && !final && (message.intermediate || stopped) && message.toolCalls.length > 0;
  const latest = progress ? parts.filter(p => p.type === 'text').at(-1)?.value : undefined;
  const collapsible = Boolean(final || progress);
  const failures = message.toolCalls.filter(t => t.status === 'error').length;
  const deliveryEvidence = !isStreaming ? extractDeliveryEvidence(message) : null;
  return (
    <div data-oa-region="chat-message" data-role="assistant" className="group flex flex-col gap-2.5">
      <MessageDecorators message={message} position="before-content" dark={Boolean(pluginCtx?.dark)} />
      {message.reasoning && <Thought value={message.reasoning} />}
      {collapsible && (
        <button type="button" aria-expanded={processOpen} onClick={() => setProcessOpen(open => !open)}
          className="inline-flex self-start items-center gap-2 rounded-lg px-2 py-1.5 text-xs text-zinc-600 dark:text-zinc-300 hover:bg-zinc-500/10 transition-colors">
          {processOpen ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
          <span>执行过程</span>
          <span className="tabular-nums text-zinc-500 dark:text-zinc-400">{message.toolCalls.length} 个步骤</span>
          {failures > 0 && <span className="text-rose-500">{failures} 次失败</span>}
        </button>
      )}
      {(!collapsible || processOpen) && parts.map((part, i) => {
        if (part.type === 'tools') return (
          <ToolExecutionGroup key={'tools-' + part.calls[0].id} toolCalls={part.calls}
            writeGuard={writeGuard} pluginCtx={pluginCtx} onArtifactAction={onArtifactAction} />
        );
        return <Prose key={'text-' + i} value={part.value} />;
      })}
      {collapsible && !processOpen && (
        <ToolSurfaces toolCalls={message.toolCalls} pluginCtx={pluginCtx} onArtifactAction={onArtifactAction} />
      )}
      {final && <Prose value={final} />}
      {!processOpen && latest && <Prose value={latest} />}
      {message.intermediate && !body.trim() && !message.toolCalls.length && (
        <span className="text-xs opacity-75">已与下一条输入合并处理</span>
      )}
      {stopped && <span className="text-xs opacity-75">已停止生成</span>}
      {writeGuard && !message.toolCalls.length && <div className="flex"><TracePill label="只读保护中" /></div>}
      {isStreaming && !message.content && !message.toolCalls.length && (
        <span className="inline-flex items-center gap-2 text-zinc-400 text-sm">
          <Loader2 className="w-4 h-4 animate-spin" />正在思考...
        </span>
      )}

      <MessageDecorators message={message} position="after-content" dark={Boolean(pluginCtx?.dark)} />

      {!isStreaming && (
        <div className="flex flex-wrap items-center gap-2 min-h-[28px]">
          <div className="flex items-center gap-0.5 opacity-75 group-hover:opacity-100 focus-within:opacity-100 transition-opacity">
            <ActionIconButton
              label={copied ? '已复制' : '复制'}
              onClick={() => {
                void copyTextToClipboard(!processOpen ? final || latest || body : body).then((ok) => {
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
            {message.checkpointId && message.sessionId && (
              <ActionIconButton label="按文件精准撤回" expanded={undoOpen} onClick={() => setUndoOpen(open => !open)}>
                <FileClock className="w-3.5 h-3.5" />
              </ActionIconButton>
            )}
            {onSaveNote && (
              <ActionIconButton label="总结为经验笔记" onClick={onSaveNote}>
                <BookmarkPlus className="w-3.5 h-3.5" />
              </ActionIconButton>
            )}
            {deliveryEvidence?.honestStatus === 'verified' && (
              <ActionIconButton
                label="已验证"
                expanded={evidenceOpen}
                onClick={() => setEvidenceOpen(open => !open)}
              >
                <CheckCircle2 className="w-3.5 h-3.5" />
              </ActionIconButton>
            )}
          </div>
          {deliveryEvidence && deliveryEvidence.honestStatus !== 'verified' && (
            <button
              type="button"
              aria-expanded={evidenceOpen}
              onClick={() => setEvidenceOpen(open => !open)}
              className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium transition ${
                deliveryEvidence.honestStatus === 'failed'
                  ? 'bg-rose-50 text-rose-700 hover:bg-rose-100 dark:bg-rose-950/60 dark:text-rose-300 dark:hover:bg-rose-900/60'
                  : 'bg-amber-50 text-amber-700 hover:bg-amber-100 dark:bg-amber-950/60 dark:text-amber-300 dark:hover:bg-amber-900/60'
              }`}
            >
              {deliveryLabels[deliveryEvidence.honestStatus]}
              <ChevronDown aria-hidden className={`size-3 motion-safe:transition-transform ${evidenceOpen ? 'rotate-180' : ''}`} />
            </button>
          )}
          {message.elapsedMs !== undefined && message.elapsedMs > 0 && (
            <span className="text-[13px] leading-none text-zinc-500 dark:text-zinc-300 tabular-nums shrink-0">
              用时 {formatDurationCompact(message.elapsedMs)}
            </span>
          )}
          {message.usage && message.usage.totalTokens > 0 && (
            <span className="ml-auto font-mono text-[12px] leading-none text-zinc-500 dark:text-zinc-400 whitespace-nowrap shrink-0">
              {message.usage.totalTokens.toLocaleString()} tokens
              {message.usage.cachedPromptTokens > 0
                ? ` | 缓存命中 ${message.usage.cachedPromptTokens.toLocaleString()}`
                : ''}
            </span>
          )}
        </div>
      )}
      {deliveryEvidence && <DeliveryEvidenceDetails evidence={deliveryEvidence} open={evidenceOpen} />}
      {!isStreaming && undoOpen && message.checkpointId && message.sessionId && (
        <CheckpointFileUndoPopover
          key={message.checkpointId}
          sessionId={message.sessionId}
          checkpointId={message.checkpointId}
          onClose={() => setUndoOpen(false)}
          onToast={pluginCtx?.onToast}
        />
      )}
    </div>
  );
});
