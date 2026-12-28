import type { TaskState } from '@harness/protocol';
import type { ModelClient } from '@harness/provider';
import { estimateTextTokens, formatTaskStateBlock } from '@harness/runtime';
import type { ChatSession, StoredMessage } from './store.js';

export { estimateTextTokens };

export function estimateSessionContextTokens(
  session: ChatSession,
  messages: StoredMessage[],
): { estimatedTokens: number; activeMessages: StoredMessage[] } {
  let startIdx = 0;
  if (session.compactedUpToMessageId) {
    const idx = messages.findIndex((m) => m.id === session.compactedUpToMessageId);
    if (idx >= 0) startIdx = idx + 1;
  }
  const activeMessages = messages.slice(startIdx);
  let total = 350; // base system prompt
  if (session.compactedSummary) {
    total += estimateTextTokens(session.compactedSummary) + 60;
  }
  for (const m of activeMessages) {
    total += estimateTextTokens(m.content) + 16;
    for (const tc of m.toolCalls ?? []) {
      total += estimateTextTokens(tc.summary ?? tc.name) + 20;
    }
    // Count image tokens conservatively (~850 tokens per attached image)
    for (const att of m.attachments ?? []) {
      total += att.kind === 'image' ? 850 : 40;
    }
  }
  return { estimatedTokens: total, activeMessages };
}

/**
 * Compacts older conversation turns into a crisp structured summary (preserving TaskState)
 * while retaining the most recent turns verbatim, preventing context_length_exceeded on long tasks.
 */
export async function compactSessionContext(params: {
  session: ChatSession;
  messages: StoredMessage[];
  modelClient: ModelClient;
  keepRecentCount?: number;
  taskState?: TaskState;
  signal?: AbortSignal;
}): Promise<{
  compacted: boolean;
  summary: string;
  compactedUpToMessageId: string;
  beforeTokens: number;
  afterTokens: number;
}> {
  const keepRecent = params.keepRecentCount ?? 6;
  const { estimatedTokens: beforeTokens, activeMessages } = estimateSessionContextTokens(
    params.session,
    params.messages,
  );

  if (activeMessages.length <= keepRecent) {
    return {
      compacted: false,
      summary: params.session.compactedSummary ?? '',
      compactedUpToMessageId: params.session.compactedUpToMessageId ?? '',
      beforeTokens,
      afterTokens: beforeTokens,
    };
  }

  const toSummarize = activeMessages.slice(0, activeMessages.length - keepRecent);
  const cutoffMsg = toSummarize[toSummarize.length - 1];

  const transcript = toSummarize
    .map((m) => {
      const toolBrief =
        m.toolCalls.length > 0
          ? ` [调用工具: ${m.toolCalls.map((t) => `${t.name}(${t.status})`).join(', ')}]`
          : '';
      return `${m.role === 'user' ? '用户' : '助手'}${toolBrief}: ${m.content.slice(0, 1200)}`;
    })
    .join('\n\n');

  const priorBlock = params.session.compactedSummary
    ? `已有历史摘要：\n${params.session.compactedSummary}\n\n`
    : '';
  const stateBlock = params.taskState ? `${formatTaskStateBlock(params.taskState)}\n\n` : '';

  const completion = await params.modelClient.complete({
    messages: [
      {
        role: 'system',
        content:
          '你是上下文压缩助手。请将较早的对话记录压缩为简洁、高保真的结构化中文摘要（保留用户目标、验收条件、不可违反约束、已修改的关键文件路径、已失败方案与下一步，控制在 450 字以内）。',
      },
      {
        role: 'user',
        content: `${priorBlock}${stateBlock}需要合并压缩的新增早期对话：\n${transcript}`,
      },
    ],
    maxTokens: 700,
    signal: params.signal,
  });

  const summary = completion.content.trim();
  const nextSession: ChatSession = {
    ...params.session,
    compactedSummary: summary,
    compactedUpToMessageId: cutoffMsg.id,
  };
  const { estimatedTokens: afterTokens } = estimateSessionContextTokens(nextSession, params.messages);

  return {
    compacted: true,
    summary,
    compactedUpToMessageId: cutoffMsg.id,
    beforeTokens,
    afterTokens,
  };
}
