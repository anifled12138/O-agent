import type { ChatMessage, TaskState } from '@harness/protocol';
import type { ModelClient } from '@harness/provider';
import {
  defaultContextCompactor, needsLocalCompaction, resolveCompressAt,
  type CompactionOptions, type ContextCompactorService,
} from '@harness/runtime';
import type { ChatSession, HarnessStore, StoredMessage } from './store.js';

export { estimateTextTokens } from '@harness/runtime';

export function parseCompactionOptions(input: unknown): CompactionOptions {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('请提供 JSON 对象');
  const { focus, keepRecentCount } = input as CompactionOptions;
  if (focus !== undefined && (typeof focus !== 'string' || focus.length > 1000)) {
    throw new Error('focus 须为不超过 1000 字符的文本');
  }
  if (keepRecentCount !== undefined && (!Number.isSafeInteger(keepRecentCount) || keepRecentCount < 0)) {
    throw new Error('keepRecentCount 须为非负整数');
  }
  return { focus: focus?.trim() || undefined, keepRecentCount: keepRecentCount ?? 4 };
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
) {
  const start = session.compactedUpToMessageId
    ? messages.findIndex(m => m.id === session.compactedUpToMessageId) + 1 : 0;
  const activeMessages = messages.slice(start);
  const prompt = project(activeMessages);
  if (session.compactedSummary) prompt.unshift({ role: 'system', content: session.compactedSummary });
  return { estimatedTokens: 350 + service.estimate(prompt), activeMessages };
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
  const percent = resolveCompressAt(session.compressAt, config.compressAt);
  const { estimatedTokens: beforeTokens, activeMessages } = estimateSessionContextTokens(
    session, incoming ? [...messages, incoming] : messages, service,
  );
  const unchanged = { compacted: false as const, beforeTokens, afterTokens: beforeTokens };
  if (incoming && !service.shouldCompact(beforeTokens, contextWindow, percent)) return unchanged;
  if (incoming) activeMessages.pop();
  // A short history can still contain very large messages. Keep a recent pair
  // where possible, without leaving an over-threshold prefix untouched.
  const keep = params.keepRecentCount ?? Math.min(6, Math.max(0, activeMessages.length - 2));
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
    saved, incoming ? [...messages, incoming] : messages, service,
  );
  return { compacted: true as const, summary, compactedUpToMessageId: cutoff.id, beforeTokens, afterTokens, method: result.method };
}
