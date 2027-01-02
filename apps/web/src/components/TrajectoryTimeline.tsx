import { LoadStatus } from './LoadStatus';
import { getDomain, type DomainState } from '../services/httpClient';
import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  X,
  RefreshCw,
  Search,
  MessageSquare,
  Sparkles,
  Wrench,
  GitBranch,
  ShieldCheck,
  ShieldAlert,
  AlertTriangle,
  Clock,
  ChevronDown,
  ChevronRight,
  GitFork,
  FileCode2,
  CheckCircle2,
  XCircle,
  Cpu,
  History,
} from 'lucide-react';
import {
  type AsyncTaskView,
  type BranchDetailView,
  type ChatMessageItem,
  type ChatSession,
  type KernelEventRecord,
  type RunArtifactView,
  type RunRecordView,
  type ToolInvocationView,
  type VerificationReportView,
} from '../api';

type TimelineCategory = 'all' | 'conversation' | 'tools' | 'branches' | 'verification';

interface TimelineNode {
  id: string;
  timestamp: string;
  category: Exclude<TimelineCategory, 'all'>;
  kind:
    | 'user'
    | 'assistant'
    | 'tool_ok'
    | 'tool_err'
    | 'branch'
    | 'verification'
    | 'async_task'
    | 'event';
  title: string;
  subtitle: string;
  statusLabel?: string;
  statusTone?: 'emerald' | 'indigo' | 'amber' | 'rose' | 'zinc' | 'violet' | 'sky';
  durationMs?: number;
  branchId?: string | null;
  isSupersededBranch?: boolean;
  messageId?: string;
  artifactRelPath?: string;
  checks?: VerificationReportView['checks'];
  detailText?: string;
  rawPayload: unknown;
}

function formatTime(iso: string): string {
  try {
    return new Date(iso).toLocaleTimeString('zh-CN', {
      hour12: false,
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
  } catch {
    return '';
  }
}

function formatTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`;
  return String(n);
}

const TONE_BADGE: Record<NonNullable<TimelineNode['statusTone']>, string> = {
  emerald: 'bg-emerald-500/12 text-emerald-700 dark:text-emerald-300',
  indigo: 'bg-zinc-200/80 dark:bg-zinc-800 text-zinc-700 dark:text-zinc-300',
  amber: 'bg-amber-500/12 text-amber-700 dark:text-amber-300',
  rose: 'bg-rose-500/12 text-rose-700 dark:text-rose-300',
  violet: 'bg-zinc-200/80 dark:bg-zinc-800 text-zinc-700 dark:text-zinc-300',
  sky: 'bg-zinc-200/80 dark:bg-zinc-800 text-zinc-700 dark:text-zinc-300',
  zinc: 'bg-zinc-200/80 dark:bg-zinc-800 text-zinc-600 dark:text-zinc-300',
};

function NodeIcon({ node }: { node: TimelineNode }) {
  const base = 'w-7 h-7 rounded-full flex items-center justify-center shrink-0 ring-4 ring-white dark:ring-[#141417]';
  switch (node.kind) {
    case 'user':
      return (
        <span className={`${base} bg-zinc-900 dark:bg-zinc-100 text-white dark:text-zinc-900`}>
          <MessageSquare className="w-3.5 h-3.5" />
        </span>
      );
    case 'assistant':
      return (
        <span className={`${base} bg-zinc-200/90 dark:bg-zinc-800 text-zinc-700 dark:text-zinc-200`}>
          <Sparkles className="w-3.5 h-3.5" />
        </span>
      );
    case 'tool_ok':
      return (
        <span className={`${base} bg-zinc-100 dark:bg-zinc-800 text-emerald-600 dark:text-emerald-400`}>
          <Wrench className="w-3.5 h-3.5" />
        </span>
      );
    case 'tool_err':
      return (
        <span className={`${base} bg-rose-500/12 text-rose-600 dark:text-rose-400`}>
          <AlertTriangle className="w-3.5 h-3.5" />
        </span>
      );
    case 'branch':
      return (
        <span className={`${base} bg-zinc-100 dark:bg-zinc-800 text-zinc-700 dark:text-zinc-200`}>
          <GitBranch className="w-3.5 h-3.5" />
        </span>
      );
    case 'verification':
      return node.statusTone === 'emerald' ? (
        <span className={`${base} bg-emerald-500/12 text-emerald-600 dark:text-emerald-400`}>
          <ShieldCheck className="w-3.5 h-3.5" />
        </span>
      ) : (
        <span className={`${base} bg-rose-500/12 text-rose-600 dark:text-rose-400`}>
          <ShieldAlert className="w-3.5 h-3.5" />
        </span>
      );
    case 'async_task':
      return (
        <span className={`${base} bg-zinc-100 dark:bg-zinc-800 text-zinc-700 dark:text-zinc-200`}>
          <Cpu className="w-3.5 h-3.5" />
        </span>
      );
    default:
      return (
        <span className={`${base} bg-zinc-200 dark:bg-zinc-800 text-zinc-600 dark:text-zinc-300`}>
          <Clock className="w-3.5 h-3.5" />
        </span>
      );
  }
}

export function TrajectoryTimeline({
  session,
  messages,
  onForkMessage,
  onOpenArtifactFile,
  onClose,
}: {
  session: ChatSession;
  messages: ChatMessageItem[];
  onForkMessage: (messageId: string) => Promise<void>;
  onOpenArtifactFile: (relPath: string) => void;
  onClose: () => void;
}) {
  const [loading, setLoading] = useState(false);
  const [failure, setFailure] = useState<DomainState>();
  const [runs, setRuns] = useState<RunRecordView[]>([]);
  const [invocations, setInvocations] = useState<ToolInvocationView[]>([]);
  const [verifications, setVerifications] = useState<VerificationReportView[]>([]);
  const [artifacts, setArtifacts] = useState<RunArtifactView[]>([]);
  const [branches, setBranches] = useState<BranchDetailView[]>([]);
  const [asyncTasks, setAsyncTasks] = useState<AsyncTaskView[]>([]);
  const [events, setEvents] = useState<KernelEventRecord[]>([]);

  const [category, setCategory] = useState<TimelineCategory>('all');
  const [query, setQuery] = useState('');
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [showRawJson, setShowRawJson] = useState(false);
  const [showTechnicalEvents, setShowTechnicalEvents] = useState(false);

  const loadData = useCallback(async () => {
    setLoading(true);
    try {
      const [runRes, branchRes, asyncRes, evRes] = await Promise.all([
        getDomain<{
          runs: RunRecordView[];
          latestInvocations: ToolInvocationView[];
          latestVerifications: VerificationReportView[];
          artifacts: RunArtifactView[];
        }>(`/api/v2/sessions/${session.id}/runs`),
        getDomain<{ branches: BranchDetailView[] }>(
          `/api/v2/sessions/${session.id}/branches`,
        ),
        getDomain<{ tasks: AsyncTaskView[] }>(
          `/api/v2/sessions/${session.id}/async-tasks`,
        ),
        getDomain<{ events: KernelEventRecord[]; nextCursor?: string; hasMore?: boolean }>(
          `/api/v2/events?afterId=start&taskId=${encodeURIComponent(session.id)}&limit=500`,
        ),
      ]);
      let partialFailure = [runRes, branchRes, asyncRes, evRes].find(result => result.source !== 'live');
      setRuns(runRes.data?.runs ?? []);
      setInvocations(runRes.data?.latestInvocations ?? []);
      setVerifications(runRes.data?.latestVerifications ?? []);
      setArtifacts(runRes.data?.artifacts ?? []);
      setBranches(branchRes.data?.branches ?? []);
      setAsyncTasks(asyncRes.data?.tasks ?? []);
      const seenEventIds = new Set<string>();
      const allEvents: KernelEventRecord[] = [];
      for (const ev of evRes.data?.events ?? []) {
        if (!seenEventIds.has(ev.id)) {
          seenEventIds.add(ev.id);
          allEvents.push(ev);
        }
      }
      let cursor = evRes.data?.hasMore ? evRes.data.nextCursor : undefined;
      while (cursor && evRes.source === 'live') {
        const nextPage = await getDomain<{ events: KernelEventRecord[]; nextCursor?: string; hasMore?: boolean }>(
          `/api/v2/events?afterId=${encodeURIComponent(cursor)}&taskId=${encodeURIComponent(session.id)}&limit=500`,
        );
        if (nextPage.source !== 'live') {
          partialFailure = partialFailure ?? nextPage;
          break;
        }
        const batch = nextPage.data?.events ?? [];
        if (batch.length === 0) break;
        for (const ev of batch) {
          if (!seenEventIds.has(ev.id)) {
            seenEventIds.add(ev.id);
            allEvents.push(ev);
          }
        }
        cursor = nextPage.data?.hasMore && nextPage.data.nextCursor && nextPage.data.nextCursor !== cursor
          ? nextPage.data.nextCursor
          : undefined;
      }
      setFailure(partialFailure);
      setEvents(allEvents);
    } finally {
      setLoading(false);
    }
  }, [session.id]);

  useEffect(() => {
    void loadData();
  }, [loadData, session.updatedAt]);

  // Escape key closes drawer cleanly
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  const abortedBranchIds = useMemo(
    () => new Set(branches.filter((b) => b.status === 'aborted').map((b) => b.id)),
    [branches],
  );

  // Synthesize a unified, human-readable chronological timeline
  const allNodes = useMemo<TimelineNode[]>(() => {
    const nodes: TimelineNode[] = [];

    // 1. Messages (User prompts & Assistant deliverables — forkable!)
    for (const m of messages) {
      nodes.push({
        id: `msg:${m.id}`,
        timestamp: m.createdAt,
        category: 'conversation',
        kind: m.role === 'user' ? 'user' : 'assistant',
        title: m.role === 'user' ? '用户下达任务' : '助手响应与结论',
        subtitle: m.content.replace(/\s+/g, ' ').trim().slice(0, 120) || '（含附件或工具操作）',
        statusLabel:
          m.role === 'assistant' && m.usage
            ? `${formatTokens(m.usage.totalTokens)} tok`
            : m.checkpointId
              ? '含检查点'
              : undefined,
        statusTone: m.role === 'user' ? 'zinc' : 'indigo',
        messageId: m.id,
        detailText: m.content,
        rawPayload: {
          messageId: m.id,
          role: m.role,
          checkpointId: m.checkpointId,
          usage: m.usage,
          toolCallCount: m.toolCalls.length,
        },
      });
    }

    // 2. Durable tool invocations
    for (const inv of invocations) {
      const ok = inv.status === 'done';
      nodes.push({
        id: `inv:${inv.id}`,
        timestamp: inv.startedAt,
        category: ok ? 'tools' : 'verification',
        kind: ok ? 'tool_ok' : 'tool_err',
        title: `调用工具 / ${inv.toolName}`,
        subtitle: inv.error || inv.summary || `状态：${inv.status}`,
        statusLabel: ok ? '成功' : inv.status === 'denied' ? '已拦截' : '失败',
        statusTone: ok ? 'emerald' : 'rose',
        durationMs: inv.durationMs,
        branchId: inv.branchId,
        isSupersededBranch: Boolean(inv.branchId && abortedBranchIds.has(inv.branchId)),
        artifactRelPath: inv.resultArtifactPath,
        detailText: inv.error ? `错误详情：${inv.error}` : inv.summary,
        rawPayload: inv,
      });
    }

    // 3. Verification reports
    for (const ver of verifications) {
      const passed = ver.status === 'passed';
      nodes.push({
        id: `ver:${ver.id}`,
        timestamp: ver.createdAt,
        category: 'verification',
        kind: 'verification',
        title: `交付验证（第 ${ver.attempt} 次）`,
        subtitle: ver.summary,
        statusLabel:
          ver.status === 'passed'
            ? '验证通过'
            : ver.status === 'failed'
              ? '验证失败'
              : ver.status === 'skipped'
                ? '已跳过'
                : '无法验证',
        statusTone: passed ? 'emerald' : ver.status === 'failed' ? 'rose' : 'amber',
        checks: ver.checks,
        detailText: ver.summary,
        rawPayload: ver,
      });
    }

    // 4. Exploration Branches (MVCC Staging open / Squash commit / Abort rollback)
    for (const br of branches) {
      nodes.push({
        id: `br:open:${br.id}`,
        timestamp: br.createdAt,
        category: 'branches',
        kind: 'branch',
        title: `开启探索分支 / ${br.title}`,
        subtitle: `隔离暂存 ${br.stagedTools.length} 个工具 / ${br.stagedAutomations.length} 个待激活定时任务`,
        statusLabel: br.status === 'active' ? '隔离中' : br.status === 'committed' ? '已合并' : '已回滚支线',
        statusTone: br.status === 'committed' ? 'emerald' : br.status === 'aborted' ? 'zinc' : 'violet',
        branchId: br.id,
        isSupersededBranch: br.status === 'aborted',
        detailText: br.summary,
        rawPayload: br,
      });
      if (br.closedAt) {
        nodes.push({
          id: `br:close:${br.id}`,
          timestamp: br.closedAt,
          category: 'branches',
          kind: 'branch',
          title: br.status === 'committed' ? `Squash 合并分支 / ${br.title}` : `放弃并回滚分支 / ${br.title}`,
          subtitle: br.summary || (br.status === 'committed' ? '资产已转正并合入主分支' : '已原子回收工作区与暂存能力，保留审计日志'),
          statusLabel: br.status === 'committed' ? 'Squash 合并' : '原子回滚',
          statusTone: br.status === 'committed' ? 'emerald' : 'amber',
          branchId: br.id,
          isSupersededBranch: br.status === 'aborted',
          detailText: br.summary,
          rawPayload: br,
        });
      }
    }

    // 5. Async background tasks & parallel subagents
    for (const t of asyncTasks) {
      nodes.push({
        id: `async:${t.id}`,
        timestamp: t.createdAt,
        category: 'tools',
        kind: 'async_task',
        title: `${t.kind === 'subagent' ? '并行子代理' : t.kind === 'timer' ? '定时唤醒' : '后台命令'} / ${t.title}`,
        subtitle: t.error || t.resultSummary?.slice(0, 120) || (t.command ? `命令：${t.command}` : `状态：${t.status}`),
        statusLabel:
          t.status === 'completed'
            ? '已完成'
            : t.status === 'running'
              ? '运行中'
              : t.status === 'failed'
                ? '失败'
                : '已终止',
        statusTone:
          t.status === 'completed'
            ? 'emerald'
            : t.status === 'running'
              ? 'sky'
              : t.status === 'failed'
                ? 'rose'
                : 'zinc',
        branchId: t.branchId,
        isSupersededBranch: Boolean(t.branchId && abortedBranchIds.has(t.branchId)),
        artifactRelPath: t.logRelPath,
        detailText: t.resultSummary || t.error,
        rawPayload: t,
      });
    }

    // 6. Notable Audit Events (alerts always visible; routine lifecycle chatter hidden unless technical toggle is on)
    for (const ev of events) {
      const isAlert =
        ev.kind.includes('hook_failed') ||
        ev.kind.includes('failed') ||
        ev.kind.includes('exhausted') ||
        ev.kind.includes('interrupted') ||
        ev.kind.includes('needs_reconciliation');
      const isCompaction = ev.kind.includes('context.compacted');
      const isTechnicalLifecycle =
        ev.kind.includes('recovery') ||
        ev.kind.includes('task.') ||
        ev.kind.includes('capability.');
      if (!isAlert && !isCompaction && !(showTechnicalEvents && isTechnicalLifecycle)) continue;
      const epochNum = typeof ev.payload.epoch === 'number'
        ? ev.payload.epoch
        : typeof ev.epoch === 'number'
          ? ev.epoch
          : undefined;
      const detail =
        String(
          ev.payload.errorMessage ??
            ev.payload.reason ??
            ev.payload.summary ??
            ev.payload.status ??
            '',
        ).trim();
      const hookLabel = typeof ev.payload.hookId === 'string' ? `${ev.payload.hookId}` : '';
      const subtitle = detail
        ? (hookLabel ? `${hookLabel}: ${detail}` : detail)
        : [
            hookLabel,
            epochNum !== undefined ? `Epoch #${epochNum}` : '',
            `Seq #${ev.seq}`,
            ev.originRuntimeId ? `节点 ${ev.originRuntimeId}` : '',
          ]
            .filter(Boolean)
            .join(' / ');
      const title = isCompaction
        ? '上下文整理完成'
        : ev.kind === 'run.hook_failed'
          ? `钩子异常 / ${hookLabel || 'hook'}`
          : `运行事件 / ${ev.kind}`;
      nodes.push({
        id: `ev:${ev.id}`,
        timestamp: ev.timestamp,
        category: ev.kind.includes('recovery') ? 'branches' : isAlert ? 'verification' : 'conversation',
        kind: isAlert ? 'tool_err' : 'event',
        title,
        subtitle,
        statusLabel: `Seq #${ev.seq}`,
        statusTone: isAlert ? 'amber' : 'zinc',
        detailText: detail || subtitle,
        rawPayload: ev,
      });
    }

    return nodes.sort((a, b) => a.timestamp.localeCompare(b.timestamp));
  }, [messages, invocations, verifications, branches, asyncTasks, events, abortedBranchIds, showTechnicalEvents]);

  const filteredNodes = useMemo(() => {
    const q = query.trim().toLowerCase();
    return allNodes.filter((n) => {
      if (category !== 'all' && n.category !== category) return false;
      if (!q) return true;
      return (
        n.title.toLowerCase().includes(q) ||
        n.subtitle.toLowerCase().includes(q) ||
        (n.detailText ?? '').toLowerCase().includes(q)
      );
    });
  }, [allNodes, category, query]);

  const selectedNode = useMemo(
    () => filteredNodes.find((n) => n.id === selectedId) ?? filteredNodes[filteredNodes.length - 1] ?? null,
    [filteredNodes, selectedId],
  );

  // Aggregate executive KPI metrics
  const kpi = useMemo(() => {
    let steps = 0;
    let totalTok = 0;
    let promptTok = 0;
    let cachedTok = 0;
    for (const r of runs) {
      steps += r.usage?.steps ?? 0;
      totalTok += r.usage?.totalTokens ?? 0;
      promptTok += r.usage?.promptTokens ?? 0;
      cachedTok += r.usage?.cachedPromptTokens ?? 0;
    }
    const cacheRate = promptTok > 0 ? Math.round((cachedTok / promptTok) * 100) : 0;
    return {
      runs: runs.length,
      steps,
      totalTok,
      cacheRate,
      branches: branches.length,
      artifacts: artifacts.length,
    };
  }, [runs, branches.length, artifacts.length]);

  const counts = useMemo(
    () => ({
      all: allNodes.length,
      conversation: allNodes.filter((n) => n.category === 'conversation').length,
      tools: allNodes.filter((n) => n.category === 'tools').length,
      branches: allNodes.filter((n) => n.category === 'branches').length,
      verification: allNodes.filter((n) => n.category === 'verification').length,
    }),
    [allNodes],
  );

  return (
    <div
      data-oa-overlay-surface="trajectory-timeline"
      className="oa-overlay-surface fixed inset-x-0 bottom-0 z-50 bg-black/35 backdrop-blur-[1px] flex justify-end"
      onClick={onClose}
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className="w-[94vw] max-w-5xl h-full bg-white dark:bg-[#141417] border-l border-zinc-200 dark:border-zinc-800 shadow-2xl flex flex-col"
      >
        {/* Header + Executive Metrics Strip */}
        <div className="px-5 py-3.5 border-b border-zinc-200 dark:border-zinc-800 flex items-center justify-between gap-3 shrink-0">
          <div className="flex items-center gap-2.5 min-w-0">
            <span className="w-8 h-8 rounded-xl bg-zinc-900 dark:bg-zinc-100 text-white dark:text-zinc-900 flex items-center justify-center shrink-0">
              <History className="w-4 h-4" />
            </span>
            <div className="min-w-0">
              <h2 className="text-sm font-semibold text-zinc-900 dark:text-zinc-100 truncate">
                执行轨迹时间轴 / {session.title}
              </h2>
              <div className="flex flex-wrap items-center gap-3 text-[11px] text-zinc-500 dark:text-zinc-400">
                <span>运行 {kpi.runs} 轮 / {kpi.steps} 步</span>
                <span className="font-mono">总计 {formatTokens(kpi.totalTok)} tok</span>
                {kpi.cacheRate > 0 && (
                  <span className="font-mono text-emerald-600 dark:text-emerald-400">
                    缓存命中 {kpi.cacheRate}%
                  </span>
                )}
                <span>分支 {kpi.branches} / 产物 {kpi.artifacts}</span>
              </div>
            </div>
          </div>

          <div className="flex items-center gap-1.5 shrink-0">
            <button
              type="button"
              onClick={() => setShowTechnicalEvents((v) => !v)}
              aria-pressed={showTechnicalEvents}
              className={`inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg border text-xs transition ${
                showTechnicalEvents
                  ? 'border-zinc-900 bg-zinc-900 text-white dark:border-zinc-100 dark:bg-zinc-100 dark:text-zinc-900'
                  : 'border-zinc-200 dark:border-zinc-800 text-zinc-600 dark:text-zinc-300 hover:bg-zinc-100 dark:hover:bg-zinc-800'
              }`}
              title="显示或隐藏底层任务状态切换等技术事件"
            >
              技术事件
            </button>
            <button
              type="button"
              onClick={() => void loadData()}
              className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg border border-zinc-200 dark:border-zinc-800 text-xs text-zinc-600 dark:text-zinc-300 hover:bg-zinc-100 dark:hover:bg-zinc-800 transition"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
              刷新
            </button>
            <button
              type="button"
              onClick={onClose}
              aria-label="关闭执行轨迹"
              className="p-1.5 rounded-lg text-zinc-400 hover:text-zinc-800 dark:hover:text-zinc-100 hover:bg-zinc-100 dark:hover:bg-zinc-800 transition"
              data-oa-tip="关闭 (Esc)"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>

        {failure && <LoadStatus label="部分轨迹数据" state={failure} retry={loadData} />}
        <div className="px-5 py-2.5 border-b border-zinc-200/80 dark:border-zinc-800/80 bg-zinc-50/70 dark:bg-zinc-950/50 flex flex-wrap items-center justify-between gap-2.5 shrink-0">
          <div className="flex flex-wrap items-center gap-1">
            {(
              [
                ['all', '全部'],
                ['conversation', '对话与决策'],
                ['tools', '工具与异步'],
                ['branches', '分支与恢复'],
                ['verification', '验证与异常'],
              ] as Array<[TimelineCategory, string]>
            ).map(([key, label]) => (
              <button
                key={key}
                type="button"
                onClick={() => setCategory(key)}
                className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg text-xs font-medium transition ${
                  category === key
                    ? 'bg-zinc-900 dark:bg-zinc-100 text-white dark:text-zinc-900'
                    : 'text-zinc-600 dark:text-zinc-400 hover:bg-zinc-200/60 dark:hover:bg-zinc-800'
                }`}
              >
                {label}
                <span className="text-[10px] opacity-75 font-mono">{counts[key]}</span>
              </button>
            ))}
          </div>

          <div className="relative w-full sm:w-64">
            <Search className="w-3.5 h-3.5 text-zinc-400 absolute left-2.5 top-1/2 -translate-y-1/2" />
            <input
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="搜索工具、文件或分支..."
              className="w-full pl-8 pr-3 py-1.5 rounded-lg border border-zinc-200 dark:border-zinc-700 bg-white dark:bg-zinc-900 text-xs focus:outline-none focus:border-zinc-400 dark:focus:border-zinc-500"
            />
          </div>
        </div>

        {/* Main Split Pane: Narrative Timeline (Left) + Progressive Evidence Inspector (Right) */}
        <div className="flex-1 flex min-h-0">
          {/* Left: Narrative Chronological Spine */}
          <div className="w-full md:w-[56%] overflow-y-auto px-5 py-4 border-r border-zinc-200 dark:border-zinc-800">
            {filteredNodes.length === 0 ? (
              <div className="text-center py-16 text-xs text-zinc-400">
                当前筛选条件下暂无轨迹节点
              </div>
            ) : (
              <div className="relative pl-5 space-y-2.5 before:content-[''] before:absolute before:left-[13px] before:top-3 before:bottom-3 before:w-px before:bg-zinc-200 dark:before:bg-zinc-800">
                {filteredNodes.map((node) => {
                  const isSelected = selectedNode?.id === node.id;
                  return (
                    <div
                      key={node.id}
                      onClick={() => {
                        setSelectedId(node.id);
                        setShowRawJson(false);
                      }}
                      className={`relative flex items-start gap-3 cursor-pointer group ${
                        node.isSupersededBranch ? 'opacity-65' : ''
                      }`}
                    >
                      <div className="-ml-5 z-10 mt-1">
                        <NodeIcon node={node} />
                      </div>
                      <div
                        className={`flex-1 min-w-0 rounded-xl border p-3 transition ${
                          isSelected
                            ? 'border-zinc-900 dark:border-zinc-200 bg-zinc-50 dark:bg-zinc-800/70 shadow-2xs'
                            : 'border-zinc-200/80 dark:border-zinc-800 bg-white dark:bg-zinc-900/70 hover:border-zinc-300 dark:hover:border-zinc-700'
                        }`}
                      >
                        <div className="flex items-center justify-between gap-2">
                          <span
                            className={`text-xs font-medium truncate ${
                              node.isSupersededBranch
                                ? 'line-through text-zinc-500 dark:text-zinc-400'
                                : 'text-zinc-900 dark:text-zinc-100'
                            }`}
                          >
                            {node.title}
                          </span>
                          <div className="flex items-center gap-1.5 shrink-0">
                            {node.statusLabel && (
                              <span
                                className={`text-[10px] px-1.5 py-0.5 rounded-full font-medium ${
                                  TONE_BADGE[node.statusTone ?? 'zinc']
                                }`}
                              >
                                {node.statusLabel}
                              </span>
                            )}
                            <span className="text-[10px] font-mono text-zinc-400">
                              {formatTime(node.timestamp)}
                            </span>
                          </div>
                        </div>

                        <p className="mt-1 text-[11px] text-zinc-500 dark:text-zinc-400 line-clamp-2 leading-relaxed">
                          {node.subtitle}
                        </p>

                        {(node.durationMs !== undefined || node.branchId || node.artifactRelPath) && (
                          <div className="mt-1.5 flex flex-wrap items-center gap-2 text-[10px] text-zinc-400 font-mono">
                            {node.durationMs !== undefined && <span>{node.durationMs}ms</span>}
                            {node.branchId && node.branchId !== 'main' && (
                              <span className="px-1.5 py-0.5 rounded bg-zinc-100 dark:bg-zinc-800 text-zinc-600 dark:text-zinc-300">
                                分支 {node.branchId.slice(0, 10)}
                              </span>
                            )}
                            {node.artifactRelPath && (
                              <span className="text-zinc-500 dark:text-zinc-400">含产物</span>
                            )}
                          </div>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>

          {/* Right: Progressive Evidence Inspector */}
          <div className="hidden md:flex md:w-[44%] flex-col min-h-0 bg-zinc-50/60 dark:bg-zinc-950/40">
            {!selectedNode ? (
              <div className="flex-1 flex items-center justify-center text-xs text-zinc-400 p-6 text-center">
                点击左侧任意时间轴节点，查看完整执行证据、验证明细或从此节点分叉探索。
              </div>
            ) : (
              <div className="flex-1 overflow-y-auto p-5 space-y-4">
                <div className="space-y-1.5">
                  <div className="flex items-center justify-between gap-2">
                    <h3 className="text-sm font-semibold text-zinc-900 dark:text-zinc-100">
                      {selectedNode.title}
                    </h3>
                    {selectedNode.statusLabel && (
                      <span
                        className={`text-[10px] px-2 py-0.5 rounded-full font-medium shrink-0 ${
                          TONE_BADGE[selectedNode.statusTone ?? 'zinc']
                        }`}
                      >
                        {selectedNode.statusLabel}
                      </span>
                    )}
                  </div>
                  <div className="text-[11px] font-mono text-zinc-400 flex flex-wrap gap-3">
                    <span>时间：{new Date(selectedNode.timestamp).toLocaleString('zh-CN', { hour12: false })}</span>
                    {selectedNode.durationMs !== undefined && <span>耗时：{selectedNode.durationMs}ms</span>}
                  </div>
                </div>

                {/* Contextual Time-Travel Actions */}
                {(selectedNode.messageId || selectedNode.artifactRelPath) && (
                  <div className="flex flex-wrap items-center gap-2">
                    {selectedNode.messageId && (
                      <button
                        type="button"
                        onClick={() => {
                          void onForkMessage(selectedNode.messageId!).then(onClose);
                        }}
                        className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-zinc-900 dark:bg-zinc-100 text-white dark:text-zinc-900 text-xs font-medium hover:opacity-90 transition"
                      >
                        <GitFork className="w-3.5 h-3.5" />
                        从此处分叉探索 (Fork)
                      </button>
                    )}
                    {selectedNode.artifactRelPath && (
                      <button
                        type="button"
                        onClick={() => {
                          onOpenArtifactFile(selectedNode.artifactRelPath!);
                          onClose();
                        }}
                        className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-zinc-200 dark:border-zinc-700 bg-white dark:bg-zinc-900 text-xs font-medium text-zinc-700 dark:text-zinc-200 hover:bg-zinc-100 dark:hover:bg-zinc-800 transition"
                      >
                        <FileCode2 className="w-3.5 h-3.5 text-zinc-500" />
                        打开产物
                      </button>
                    )}
                  </div>
                )}

                {/* Human-Readable Detail Content */}
                {selectedNode.detailText && (
                  <div className="rounded-xl border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 p-3.5 space-y-1.5">
                    <div className="text-[11px] font-medium text-zinc-500">核心摘要 / 内容</div>
                    <div className="text-xs text-zinc-700 dark:text-zinc-200 whitespace-pre-wrap leading-relaxed max-h-60 overflow-y-auto">
                      {selectedNode.detailText}
                    </div>
                  </div>
                )}

                {/* Structured Verification Checks Table */}
                {selectedNode.checks && selectedNode.checks.length > 0 && (
                  <div className="rounded-xl border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 p-3.5 space-y-2">
                    <div className="text-[11px] font-medium text-zinc-500">验收检查明细</div>
                    <div className="space-y-1.5">
                      {selectedNode.checks.map((chk, idx) => (
                        <div
                          key={`${chk.id || chk.name}-${idx}`}
                          className="flex items-start justify-between gap-2 text-xs p-2 rounded-lg bg-zinc-50 dark:bg-zinc-950"
                        >
                          <div className="flex items-start gap-1.5 min-w-0">
                            {chk.passed ? (
                              <CheckCircle2 className="w-3.5 h-3.5 text-emerald-500 mt-0.5 shrink-0" />
                            ) : (
                              <XCircle className="w-3.5 h-3.5 text-rose-500 mt-0.5 shrink-0" />
                            )}
                            <div className="min-w-0">
                              <div className="font-medium text-zinc-800 dark:text-zinc-200">{chk.name}</div>
                              <div className="text-[11px] text-zinc-500 dark:text-zinc-400 break-words">
                                {chk.summary}
                              </div>
                            </div>
                          </div>
                          <span className="font-mono text-[10px] text-zinc-400 shrink-0">
                            {chk.durationMs}ms
                          </span>
                        </div>
                      ))}
                    </div>
                  </div>
                )}

                {/* Collapsed-by-default Raw Payload Accordion */}
                <div className="rounded-xl border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 overflow-hidden">
                  <button
                    type="button"
                    onClick={() => setShowRawJson((v) => !v)}
                    className="w-full px-3.5 py-2.5 flex items-center justify-between text-xs font-medium text-zinc-600 dark:text-zinc-300 hover:bg-zinc-50 dark:hover:bg-zinc-800/60 transition"
                  >
                    <span>原始结构化事件载荷 (JSON)</span>
                    {showRawJson ? <ChevronDown className="w-3.5 h-3.5" /> : <ChevronRight className="w-3.5 h-3.5" />}
                  </button>
                  {showRawJson && (
                    <pre className="p-3.5 border-t border-zinc-100 dark:border-zinc-800 text-[11px] font-mono text-zinc-600 dark:text-zinc-300 overflow-auto max-h-72 bg-zinc-50/70 dark:bg-zinc-950">
                      {JSON.stringify(selectedNode.rawPayload, null, 2)}
                    </pre>
                  )}
                </div>
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
