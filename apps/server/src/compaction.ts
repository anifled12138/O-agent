import type { ChatMessage, TaskState } from '@harness/protocol';
import type { ModelClient } from '@harness/provider';
import {
  auditCompactionContinuity, buildSessionHandoffDigest as digest, mergeCompactionAudit, type RuntimeTaskState,
  defaultContextCompactor, findSafeCompactionSplitIndex, hydrateTurnsToMessages, needsLocalCompaction, resolveCompressAt,
  type CompactionOptions, type ContextCompactorService,
} from '@harness/runtime';
import type { ChatSession, HarnessStore, StoredMessage } from './store.js';

export { estimateTextTokens } from '@harness/runtime';

function committedState(store: HarnessStore, session: ChatSession, supplied?: RuntimeTaskState) {
  const run = store.runtime.getLatestRun(session.id);
  const state: RuntimeTaskState | undefined = supplied ?? run?.taskState;
  // The session artifact listing is a paged UI projection. Read the entire run in commit order.
  const evidence = run ? store.getRawDb().prepare(
    'SELECT rel_path FROM run_artifacts WHERE session_id=? AND run_id=? ORDER BY rowid'
  ).all(session.id, run.id).map(row => String(row.rel_path)) : [];
  const running = store.async.listRunningTasks(session.id)
    .filter(task => (task.branchId ?? 'main') === (session.activeBranchId ?? 'main'));
  if (!state && !running.length && !evidence.length && !session.planSteps.length) return;
  return {
    goal: run?.userPrompt ?? session.title, constraints: [], completedSteps: [], acceptanceCriteria: [],
    openQuestions: [], failedApproaches: [], artifacts: [], updatedAt: session.updatedAt, ...state,
    plan: state?.plan ?? session.planSteps.map(step => ({
      ...step, status: step.status === 'invalidated' ? 'pending' as const : step.status,
    })),
    artifactPaths: [...state?.artifactPaths ?? [], ...evidence],
    activeAsyncTaskIds: [...state?.activeAsyncTaskIds ?? [], ...running.map(task => task.id)],
  };
}

export function buildSessionHandoffDigest(store: HarnessStore, sessionId: string) {
  const session = store.getSession(sessionId);
  if (!session) throw new Error('Unknown session');
  const state = committedState(store, session);
  return digest(state ?? { goal: store.runtime.getLatestRun(sessionId)?.userPrompt ?? session.title });
}

export function parseCompactionOptions(input: unknown): CompactionOptions {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('请提供 JSON 对象');
  const { focus, keepRecentCount } = input as CompactionOptions;
  if (focus !== undefined && (typeof focus !== 'string')) {
    throw new Error('focus 须为文本');
  }
  if (keepRecentCount !== undefined && (!Number.isSafeInteger(keepRecentCount) || keepRecentCount < 0)) {
    throw new Error('keepRecentCount 须为非负整数');
  }
  return { focus: focus?.trim() || undefined, keepRecentCount };
}

export type SessionPrefix = { text: string; pins?: string; knowledge: import('@harness/protocol').KnowledgeUse[] };

export function systemPromptFor(session: ChatSession, store?: HarnessStore): SessionPrefix {
  return store?.getSetting<SessionPrefix | null>('prompt-prefix:' + session.id, null) ?? {
    text: '默认跟随用户的语言回复。根据问题选择回答深度。涉及项目事实或实际执行结果时，用相关工具核实。',
    knowledge: [],
  };
}

function retainedWindow(store: HarnessStore, session: ChatSession, active: StoredMessage[], branchId = session.activeBranchId) {
  const cursor = session.compactedUpToMessageId;
  const read = (visibleBoundaryRowid?: number) =>
    store.runtime.readContextWindow(session.id, { visibleBoundaryRowid, branchId });
  if (!cursor) return read();
  const empty = { turns: [], checkpointRowid: null, coveredUpToRowid: 0 };
  if (!active.length) return empty;
  // Assistant message IDs differ from audit IDs. Start at the next user, even
  // for legacy cursors that left the summarized assistant reply in active.
  const db = store.getRawDb();
  const user = active.find(m => m.role === 'user');
  const lookup = db.prepare('SELECT rowid AS pos FROM turns WHERE session_id=? AND id=?');
  const first = user && lookup.get(session.id, user.id);
  if (first) return read(Number(first.pos));
  const previous = lookup.get(session.id, cursor);
  if (previous) return user ? read(Number(previous.pos) + 1) : empty;
  // Imported messages can lack audit IDs. Resolve their time boundary before loading any payload.
  const anchor = db.prepare('SELECT MIN(rowid) AS pos FROM turns WHERE session_id=? AND created_at>=?')
    .get(session.id, (user ?? active[0]).createdAt);
  return anchor?.pos == null ? empty : read(Number(anchor.pos));
}

export function retainedTurns(store: HarnessStore, session: ChatSession, active: StoredMessage[]) {
  return retainedWindow(store, session, active).turns;
}

function project(messages: StoredMessage[]): ChatMessage[] {
  return messages.map(m => ({
    role: m.role,
    content: [m.content, ...m.toolCalls.map(t =>
      `[${t.name} ${t.status}] ${t.error ?? t.summary ?? ''}`)].join('\n'),
    attachments: m.attachments,
  }));
}

function sessionContext(
  session: ChatSession,
  messages: StoredMessage[],
  service: ContextCompactorService = defaultContextCompactor,
  store?: HarnessStore,
  branchId = session.activeBranchId,
  incoming?: StoredMessage,
) {
  const start = session.compactedUpToMessageId
    ? messages.findIndex(m => m.id === session.compactedUpToMessageId) + 1 : 0;
  const activeMessages = messages.slice(start);
  const window = store && retainedWindow(store, session, activeMessages, branchId);
  const turns = window?.turns ?? [];
  const history: ChatMessage[] = [];
  // User IDs are shared between the transcript and audit log. Assistant IDs
  // can differ, and one visible reply can span many tool calls and results.
  const offsets = new Map<string, number>();
  if (window && store && (turns.length || store.runtime.hasHiddenTurns(session.id) || branchId)) {
    const positions = new Map(turns.map((t, i) => [t.id, i]));
    const missing = activeMessages.filter(m => m.role === 'user' && !positions.has(m.id));
    const covered = new Set<string>();
    if (missing.length) {
      // Batch ID lookups without fetching old payloads or assuming a SQLite parameter limit.
      // Exclude both summarized users and those invisible on this branch. Keep the incoming request.
      const excluded = store.getRawDb().prepare(`
        SELECT t.id FROM json_each(?) AS candidate CROSS JOIN turns t ON t.id = candidate.value
        WHERE t.session_id = ? AND (t.rowid <= ? OR t.superseded_by IS NOT NULL
          OR (t.branch_id IS NOT NULL AND t.branch_id <> ?))
      `).all(JSON.stringify(missing.map(m => m.id)), session.id, window.coveredUpToRowid, branchId ?? 'main');
      for (const row of excluded) covered.add(String(row.id));
    }
    // Flush complete audit exchanges at user boundaries. This keeps the
    // checkpoint intact and places unaudited exchanges in transcript order.
    let next = 0;
    function flush(end: number) {
      if (end <= next) return;
      for (const message of hydrateTurnsToMessages(turns.slice(next, end))) history.push(message);
      next = end;
    }
    function flushExchange() {
      let end = next + 1;
      while (end < turns.length && turns[end].role !== 'user') end++;
      flush(end);
    }
    if (turns.length && turns[0].role !== 'user') flushExchange();
    let unaudited = false;
    for (const m of activeMessages) {
      if (m.role === 'user') {
        const position = positions.get(m.id);
        unaudited = position === undefined && !covered.has(m.id);
        if (position !== undefined) {
          flush(position);
          offsets.set(m.id, history.length);
          flushExchange();
        }
      }
      if (unaudited) {
        offsets.set(m.id, history.length);
        history.push(...project([m]));
      }
    }
    flush(turns.length);
  } else {
    for (const message of project(activeMessages)) history.push(message);
    activeMessages.forEach((m, i) => offsets.set(m.id, i));
  }
  const prompt: ChatMessage[] = [{ role: 'system', content: systemPromptFor(session, store).text }, ...history];
  if (incoming) prompt.push(...project([incoming]));
  const summary = session.compactedSummary;
  const priorSummary = summary && !history.some(m => m.content.includes(summary)) ? summary : undefined;
  if (priorSummary) prompt.push({ role: 'user', content: priorSummary });
  return { estimatedTokens: service.estimate(prompt), activeMessages, turns, history, offsets, priorSummary };
}

export function estimateSessionContextTokens(
  session: ChatSession, messages: StoredMessage[], service = defaultContextCompactor,
  store?: HarnessStore, branchId = session.activeBranchId,
) {
  const { estimatedTokens, activeMessages, turns } = sessionContext(session, messages, service, store, branchId);
  return { estimatedTokens, activeMessages, turns };
}

function assertEligible(store: HarnessStore, session: ChatSession) {
  const current = store.getSession(session.id);
  if (!current || current.activeBranchId || store.runtime.hasHiddenTurns(session.id)
    || current.compactedUpToMessageId !== session.compactedUpToMessageId
    || current.compactedSummary !== session.compactedSummary) {
    throw new Error('会话历史已变更或处于分支隔离状态，无法压缩');
  }
  return current;
}

export function saveVerifiedSummary(store: HarnessStore, session: ChatSession, summary: string, cutoff: StoredMessage) {
  const saved = store.withSessionWrite(() => {
    const current = assertEligible(store, session);
    store.saveCompaction(current.id, summary, cutoff.id);
    const verified = store.getSession(session.id);
    if (verified?.compactedSummary !== summary || verified.compactedUpToMessageId !== cutoff.id) {
      throw new Error('压缩摘要或边界回读不一致');
    }
    return verified;
  });
  session.compactedSummary = saved.compactedSummary;
  session.compactedUpToMessageId = saved.compactedUpToMessageId;
  session.updatedAt = saved.updatedAt;
  return saved;
}

export async function compactSessionContext(params: CompactionOptions & {
  service: ContextCompactorService;
  session: ChatSession;
  store: HarnessStore;
  messages: StoredMessage[];
  modelClient: ModelClient;
  taskState?: TaskState;
  /** Only a host that owns the workspace can write fallback artifacts. */
  workspaceDir?: string;
  signal?: AbortSignal;
  /** For automatic pre-turn checks, count the incoming request but never summarize it. */
  incoming?: StoredMessage;
}) {
  const { session, store, service, modelClient, messages, incoming } = params;
  const config = modelClient.config;
  const contextWindow = config.contextWindow || 128_000;
  const percent = session.compressAt ?? resolveCompressAt(null, config.compressAt);
  const { estimatedTokens: beforeTokens, activeMessages, history, offsets, priorSummary } = sessionContext(
    session, messages, service, store, session.activeBranchId, incoming,
  );
  const unchanged = { compacted: false as const, beforeTokens, afterTokens: beforeTokens };
  if (incoming && beforeTokens < contextWindow * percent / 100) return unchanged;
  // A short history can still contain very large messages. Keep a recent pair
  // where possible, without leaving an over-threshold prefix untouched.
  const lastUser = activeMessages.findLastIndex(m => m.role === 'user');
  const keep = params.keepRecentCount ?? (lastUser > 0 ? activeMessages.length - lastUser : 0);
  const cutoff = activeMessages[activeMessages.length - keep - 1];
  if (!cutoff) return unchanged;
  assertEligible(store, session);
  const firstKept = activeMessages[activeMessages.length - keep];
  let split = history.length;
  if (firstKept) {
    // An explicit assistant-only suffix starts after its user's audit row.
    const userOffset = offsets.get(cutoff.id);
    const boundary = offsets.get(firstKept.id) ??
      (firstKept.role === 'assistant' && userOffset !== undefined ? userOffset + 1 : undefined);
    if (boundary === undefined) return unchanged;
    split = boundary;
  }
  const keepRecentCount = history.length - split;
  if (findSafeCompactionSplitIndex(history, keepRecentCount) !== split) return unchanged;
  const before = structuredClone(committedState(store, session, params.taskState));
  const result = await service.compact({
    sessionId: session.id, workspaceDir: params.workspaceDir,
    messages: history, closedHistory: history.slice(history[0]?.role === 'system' ? 1 : 0, split),
    modelClient, contextWindow, compressAt: percent,
    force: true, requireSummary: true, keepRecentCount, priorSummary,
    taskState: structuredClone(before), focus: params.focus, signal: params.signal,
    localOnly: params.localOnly || needsLocalCompaction(config),
  });
  if (!result.compacted || result.method === 'mask') return unchanged;
  const candidate = result.summary?.trim();
  if (!candidate) throw new Error('压缩器未生成有效摘要');
  params.signal?.throwIfAborted();
  // Only the summary and retained tail survive the SQLite cursor update.
  const check = auditCompactionContinuity(before, [{ role: 'user', content: candidate }, ...history.slice(split)],
    committedState(store, session), result.method === 'model' ? 2 : 3);
  const summary = [candidate, check.suffix].filter(Boolean).join('\n');
  const audit = mergeCompactionAudit(result.audit, check.audit);
  const saved = saveVerifiedSummary(store, session, summary, cutoff);
  const { estimatedTokens: afterTokens } = sessionContext(
    saved, messages, service, store, saved.activeBranchId, incoming,
  );
  return { compacted: true as const, summary, audit, compactedUpToMessageId: cutoff.id, beforeTokens, afterTokens, method: result.method };
}
