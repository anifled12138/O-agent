import type { ChatMessage, TaskState } from '@harness/protocol';
import type { ModelClient } from '@harness/provider';
import {
  defaultContextCompactor, findSafeCompactionSplitIndex, hydrateTurnsToMessages, needsLocalCompaction, resolveCompressAt,
  type CompactionOptions, type ContextCompactorService,
} from '@harness/runtime';
import type { ChatSession, HarnessStore, StoredMessage } from './store.js';

export { estimateTextTokens } from '@harness/runtime';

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
    text: '用工具核实工作区事实和执行结果。按需规划并跟踪进度。默认跟随用户的语言回复。',
    knowledge: [],
  };
}

// Resolve the first retained user turn by ID. SQL counts only visible rows so
// the store hydrates the suffix without loading compacted tool results into memory.
export function retainedTurns(store: HarnessStore, session: ChatSession, active: StoredMessage[]) {
  const cursor = session.compactedUpToMessageId;
  const runtime = store.runtime;
  if (!cursor) return runtime.listTurnsBySession(session.id, -1); // SQLite LIMIT -1 means no limit.
  if (!active.length) return [];
  const db = store.getRawDb();
  // Prefer the first active user message (which owns the turn ID in `turns`).
  // If a legacy cursor landed on a user message leaving its assistant reply as active[0],
  // do NOT drag that already-compacted run's tool turns back into the active window.
  const firstUser = active.find(m => m.role === 'user');
  const first = firstUser
    ? db.prepare('SELECT rowid AS pos FROM turns WHERE session_id=? AND id=?').get(session.id, firstUser.id)
    : undefined;
  const boundary = first?.pos ?? (!firstUser ? undefined : db.prepare(
    'SELECT rowid+1 AS pos FROM turns WHERE session_id=? AND id=?',
  ).get(session.id, cursor)?.pos);
  if (boundary !== undefined) {
    const count = db.prepare('SELECT COUNT(*) AS n FROM turns WHERE session_id=? AND rowid>=? AND superseded_by IS NULL')
      .get(session.id, boundary);
    return runtime.listTurnsBySession(session.id, Number(count!.n));
  }
  // If only an assistant message remains after a user-message cursor, its run was already summarized.
  if (!firstUser && active[0].role === 'assistant') {
    const cursorIsUserTurn = db.prepare(
      'SELECT 1 FROM turns WHERE session_id=? AND id=? AND role=?',
    ).get(session.id, cursor, 'user');
    if (cursorIsUserTurn) return [];
  }
  // Imported sessions may have messages without matching audit turns.
  const anchorTime = (firstUser ?? active[0]).createdAt;
  return runtime.listTurnsBySession(session.id, -1).filter(t => t.createdAt >= anchorTime);
}
function project(messages: StoredMessage[]): ChatMessage[] {
  return messages.map(m => ({
    role: m.role,
    content: [m.content, ...m.toolCalls.map(t =>
      `[${t.name} ${t.status}] ${t.error ?? t.summary ?? ''}`)].join('\n'),
    attachments: m.attachments,
  }));
}

export function estimateSessionContextTokens(
  session: ChatSession,
  messages: StoredMessage[],
  service: ContextCompactorService = defaultContextCompactor,
  store?: HarnessStore,
) {
  const start = session.compactedUpToMessageId
    ? messages.findIndex(m => m.id === session.compactedUpToMessageId) + 1 : 0;
  const activeMessages = messages.slice(start);
  const turns = store ? retainedTurns(store, session, activeMessages) : [];
  const prompt = turns.length ? hydrateTurnsToMessages(turns) : project(activeMessages);
  if (turns.length) {
    const ids = new Set(turns.map(t => t.id));
    for (const m of activeMessages) {
      if (m.role === 'user' && !ids.has(m.id)) prompt.push(...project([m]));
    }
  }
  prompt.unshift({ role: 'system', content: systemPromptFor(session, store).text });
  if (session.compactedSummary && !prompt.some(m => m.content.includes(session.compactedSummary!))) {
    prompt.push({ role: 'user', content: session.compactedSummary });
  }
  return { estimatedTokens: service.estimate(prompt), activeMessages, turns };
}

export async function compactSessionContext(params: CompactionOptions & {
  service: ContextCompactorService;
  session: ChatSession;
  store: HarnessStore;
  messages: StoredMessage[];
  modelClient: ModelClient;
  taskState?: TaskState;
  signal?: AbortSignal;
  /** For automatic pre-turn checks, count the incoming request but never summarize it. */
  incoming?: StoredMessage;
}) {
  const { session, store, service, modelClient, messages, incoming } = params;
  const config = modelClient.config;
  const contextWindow = config.contextWindow || 128_000;
  const percent = session.compressAt ?? resolveCompressAt(null, config.compressAt);
  const { estimatedTokens: beforeTokens, activeMessages } = estimateSessionContextTokens(
    session, incoming ? [...messages, incoming] : messages, service, store,
  );
  const unchanged = { compacted: false as const, beforeTokens, afterTokens: beforeTokens };
  if (incoming && beforeTokens < contextWindow * percent / 100) return unchanged;
  if (incoming) activeMessages.pop();
  // A short history can still contain very large messages. Keep a recent pair
  // where possible, without leaving an over-threshold prefix untouched.
  const split = findSafeCompactionSplitIndex(project(activeMessages));
  let keep = params.keepRecentCount ?? (split > 0 ? activeMessages.length - split : 0);
  if (params.keepRecentCount === undefined && keep > 0) {
    // Never cut between a user turn and its assistant reply, or retainedTurns would drag
    // the already-summarized user turn's tool history back into active context.
    const firstKept = activeMessages[activeMessages.length - keep];
    if (firstKept?.role === 'assistant') {
      keep = keep + 1 < activeMessages.length ? keep + 1 : Math.max(0, keep - 1);
    }
  }
  const cutoff = activeMessages[activeMessages.length - keep - 1];
  if (!cutoff) return unchanged;
  const assertEligible = () => {
    const current = store.getSession(session.id);
    if (!current || current.activeBranchId || store.runtime.hasHiddenTurns(session.id)
      || current.compactedUpToMessageId !== session.compactedUpToMessageId
      || current.compactedSummary !== session.compactedSummary) {
      throw new Error('会话历史已变更或处于分支隔离状态，无法压缩');
    }
    return current;
  };
  assertEligible();
  const result = await service.compact({
    messages: project(activeMessages), modelClient, contextWindow, compressAt: percent,
    force: true, keepRecentCount: keep, priorSummary: session.compactedSummary,
    taskState: params.taskState, focus: params.focus, signal: params.signal,
    localOnly: params.localOnly || needsLocalCompaction(config),
  });
  if (!result.compacted) return unchanged;
  const summary = result.summary?.trim();
  if (!summary) throw new Error('压缩器未生成有效摘要');
  params.signal?.throwIfAborted();
  const saved = store.withSessionWrite(() => {
    const current = assertEligible();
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
  const { estimatedTokens: afterTokens } = estimateSessionContextTokens(
    saved, incoming ? [...messages, incoming] : messages, service, store,
  );
  return { compacted: true as const, summary, compactedUpToMessageId: cutoff.id, beforeTokens, afterTokens, method: result.method };
}
