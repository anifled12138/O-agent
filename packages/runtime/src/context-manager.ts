import { safeResolveReal } from '@harness/kernel';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import {
  newId,
  sha256Hex,
  type ChatMessage,
  type RunArtifactRecord,
  type TaskState,
  type TurnRecord,
} from '@harness/protocol';
import type { ModelClient } from '@harness/provider';

/**
 * Lightweight deterministic token estimator (CJK ~0.8 tokens/char, Latin ~3.8 chars/token).
 */
export function estimateTextTokens(text: string): number {
  if (!text) return 0;
  let cjk = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code >= 0x4e00 && code <= 0x9fff) cjk++;
  }
  const other = text.length - cjk;
  return Math.ceil(cjk * 0.8 + other / 3.8);
}

export function estimateChatMessagesTokens(messages: ChatMessage[]): number {
  let total = 0;
  for (const m of messages) {
    total += estimateTextTokens(m.content) + 16;
    if (m.reasoning) total += estimateTextTokens(m.reasoning);
    if (m.toolCalls) {
      for (const tc of m.toolCalls) {
        total += estimateTextTokens(tc.name) + estimateTextTokens(JSON.stringify(tc.arguments)) + 16;
      }
    }
    for (const att of m.attachments ?? []) {
      total += att.kind === 'image' ? 850 : 40;
    }
  }
  return total;
}

/**
 * Spills oversized tool outputs to `.o-artifacts/` inside the workspace so full logs/data
 * are never permanently discarded, while keeping the LLM context lean and cache-friendly.
 */
export async function spillToolOutputIfNeeded(params: {
  rawOutput: string;
  runId: string;
  sessionId: string;
  toolCallId: string;
  toolName: string;
  workspaceDir?: string;
  maxInlineChars?: number;
}): Promise<{ inlineContent: string; artifact?: RunArtifactRecord }> {
  const maxInline = params.maxInlineChars ?? 12_000;
  if (params.rawOutput.length <= maxInline) {
    return { inlineContent: params.rawOutput };
  }

  const headLen = Math.floor(maxInline * 0.65);
  const tailLen = Math.floor(maxInline * 0.2);
  const head = params.rawOutput.slice(0, headLen);
  const tail = params.rawOutput.slice(-tailLen);

  let artifact: RunArtifactRecord | undefined;
  let artifactHint = '请缩小查询范围或分页读取。';

  if (params.workspaceDir) {
    try {
      const safeId = params.toolCallId.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 48);
      const safeName = params.toolName.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 32);
      const fileName = `${safeName}_${safeId}_${newId("log")}.txt`;
      const relPath = `.o-artifacts/${fileName}`;
      const absPath = await safeResolveReal(params.workspaceDir, relPath);
      await fs.mkdir(path.dirname(absPath), { recursive: true });
      await fs.writeFile(absPath, params.rawOutput, { encoding: 'utf8', flag: 'wx' });
      artifact = {
        id: newId('art'),
        runId: params.runId,
        sessionId: params.sessionId,
        toolCallId: params.toolCallId,
        kind: 'tool_output',
        name: fileName,
        relPath,
        bytes: Buffer.byteLength(params.rawOutput, 'utf8'),
        digest: `sha256:${sha256Hex(params.rawOutput)}`,
        createdAt: new Date().toISOString(),
      };
      artifactHint = `完整输出（${params.rawOutput.length} 字符）已落盘至 ${relPath}，可用 read_file 或 grep_search 按需检索。`;
    } catch {
      // Fallback to inline truncation if workspace is not locally writable (e.g., remote node)
    }
  }

  const inlineContent = `${head}\n\n...[工具输出已截断，原长 ${params.rawOutput.length} 字符；${artifactHint}]...\n\n${tail}`;
  return { inlineContent, artifact };
}

/**
 * Reconstructs lossless multi-turn ChatMessages from persisted TurnRecords, preserving
 * assistant toolCalls and matching tool_result entries across turns while scrubbing any
 * orphaned tool_call/tool_result pairs (e.g. from an interrupted crash).
 */
export function hydrateTurnsToMessages(turns: TurnRecord[], users?: Map<string, ChatMessage>): ChatMessage[] {
  const raw: ChatMessage[] = [];
  for (const t of turns) {
    const hydrated = t.role === 'user' ? users?.get(t.id) : undefined;
    if (hydrated) {
      raw.push(hydrated);
      continue;
    }
    if (t.role === 'guidance') {
      raw.push({ role: 'user', content: t.content });
      continue;
    }
    if (t.role === 'steering') {
      raw.push({
        role: 'user',
        content: `[用户在执行期间补充的新约束/引导]\n${t.content}`,
      });
      continue;
    }
    if (t.role === 'verification') {
      raw.push({
        role: 'user',
        content: `[独立验证反馈]\n${t.content}`,
      });
      continue;
    }
    if (t.role === 'tool') {
      raw.push({
        role: 'tool',
        toolCallId: t.toolCallId,
        toolName: t.toolName,
        content: t.content,
      });
      continue;
    }
    raw.push({
      role: t.role,
      content: t.content,
      reasoning: t.reasoning,
      toolCalls: t.toolCalls && t.toolCalls.length > 0 ? t.toolCalls : undefined,
    });
  }

  // Ensure every assistant toolCall has a following tool message, and drop orphan tool messages
  const toolResultIds = new Set(
    raw.filter((m) => m.role === 'tool' && m.toolCallId).map((m) => m.toolCallId!),
  );
  const validCallIds = new Set<string>();
  const cleaned: ChatMessage[] = [];

  for (const msg of raw) {
    if (msg.role === 'assistant' && msg.toolCalls && msg.toolCalls.length > 0) {
      const matchedCalls = msg.toolCalls.filter((tc) => toolResultIds.has(tc.id));
      for (const tc of matchedCalls) validCallIds.add(tc.id);
      if (matchedCalls.length > 0) {
        cleaned.push({ ...msg, toolCalls: matchedCalls });
      } else if (msg.content.trim()) {
        cleaned.push({ role: 'assistant', content: msg.content, reasoning: msg.reasoning });
      }
      continue;
    }
    if (msg.role === 'tool') {
      if (msg.toolCallId && validCallIds.has(msg.toolCallId)) {
        cleaned.push(msg);
      }
      continue;
    }
    cleaned.push(msg);
  }
  return cleaned;
}

export function createInitialTaskState(goal: string, prior?: TaskState): TaskState {
  const now = new Date().toISOString();
  if (!prior) {
    return {
      goal: goal.trim().slice(0, 600),
      acceptanceCriteria: [],
      constraints: [],
      completedSteps: [],
      artifacts: [],
      failedApproaches: [],
      openQuestions: [],
      updatedAt: now,
    };
  }
  return {
    ...prior,
    goal: prior.goal || goal.trim().slice(0, 600),
    updatedAt: now,
  };
}

export function formatTaskStateBlock(state?: TaskState): string {
  if (!state) return '';
  const lines: string[] = [`## 结构化任务状态（TaskState）`, `- 目标：${state.goal}`];
  if (state.constraints.length > 0) {
    lines.push(`- 不可违反约束：${state.constraints.join('；')}`);
  }
  if (state.acceptanceCriteria.length > 0) {
    lines.push(`- 验收条件：${state.acceptanceCriteria.join('；')}`);
  }
  if (state.completedSteps.length > 0) {
    lines.push(`- 已完成步骤：${state.completedSteps.slice(-10).join('；')}`);
  }
  if (state.artifacts.length > 0) {
    lines.push(`- 关键产物：${state.artifacts.slice(-12).join(', ')}`);
  }
  if (state.failedApproaches.length > 0) {
    lines.push(`- 已证伪/失败方案（避免重踩）：${state.failedApproaches.slice(-6).join('；')}`);
  }
  if (state.nextAction) {
    lines.push(`- 下一步：${state.nextAction}`);
  }
  return lines.join('\n');
}

/**
 * Finds a safe split boundary in `messages` (index >= 1, never splitting between an
 * assistant tool_calls message and its corresponding tool result messages).
 */
export function findSafeCompactionSplitIndex(messages: ChatMessage[], keepTailCount = 6): number {
  if (messages.length <= keepTailCount + 2) return -1;
  let splitIdx = messages.length - keepTailCount;
  // Walk backward if splitIdx lands on a `tool` message so we keep the whole assistant+tool group intact
  while (splitIdx > 1 && messages[splitIdx]?.role === 'tool') {
    splitIdx--;
  }
  if (splitIdx <= 1) return -1;
  return splitIdx;
}

/**
 * Dynamic In-Turn Context Compaction:
 * When a multi-step run approaches the model context window mid-turn, compacts older
 * conversation/tool spans at a safe tool-pair boundary into a structured summary + TaskState
 * while preserving the system prompt and the most recent turns verbatim.
 */
export async function compactInTurnMessages(params: {
  messages: ChatMessage[];
  modelClient: ModelClient;
  contextWindow: number;
  thresholdRatio?: number;
  localOnly?: boolean;
  keepTailCount?: number;
  taskState?: TaskState;
  beforeCompaction?: (estimatedTokens: number) => void | Promise<void>;
  signal?: AbortSignal;
}): Promise<{
  compacted: boolean;
  messages: ChatMessage[];
  beforeTokens: number;
  afterTokens: number;
  summary?: string;
}> {
  const beforeTokens = estimateChatMessagesTokens(params.messages);
  const threshold = params.contextWindow * (params.thresholdRatio ?? 0.78);
  if (beforeTokens < threshold) {
    return { compacted: false, messages: params.messages, beforeTokens, afterTokens: beforeTokens };
  }

  const splitIdx = findSafeCompactionSplitIndex(params.messages, params.keepTailCount ?? 6);
  if (splitIdx < 0) {
    return { compacted: false, messages: params.messages, beforeTokens, afterTokens: beforeTokens };
  }
  await params.beforeCompaction?.(beforeTokens);

  const systemMsg = params.messages[0]?.role === 'system' ? params.messages[0] : null;
  const startOfOld = systemMsg ? 1 : 0;
  const oldSpan = params.messages.slice(startOfOld, splitIdx);
  const recentSpan = params.messages.slice(splitIdx);

  const transcript = oldSpan
    .map((m) => {
      if (m.role === 'tool') {
        return `[tool:${m.toolName ?? 'unknown'}] ${m.content.slice(0, 600)}`;
      }
      const calls = m.toolCalls?.length
        ? ` [calls: ${m.toolCalls.map((c) => c.name).join(', ')}]`
        : '';
      return `${m.role}${calls}: ${m.content.slice(0, 900)}`;
    })
    .join('\n');

  let summary = '';
  if (!params.localOnly) try {
    const res = await params.modelClient.complete({
      messages: [
        {
          role: 'system',
          content:
            '你是长程任务上下文压缩器。请将早期执行轨迹浓缩为高保真结构化中文摘要（保留：当前目标、约束、已修改文件、关键命令/测试结果、已失败方案与未完成项；450 字以内）。',
        },
        {
          role: 'user',
          content: `${formatTaskStateBlock(params.taskState)}\n\n待压缩的早期步骤轨迹：\n${transcript.slice(0, Math.min(24_000, Math.floor(params.contextWindow / 2)))}`,
        },
      ],
      maxTokens: 700,
      signal: params.signal,
    });
    summary = res.content.trim();
  } catch {
    if (params.signal?.aborted) throw params.signal.reason;
  }
  if (!summary) {
    // Deterministic fallback when external summarization is disabled or fails.
    summary = [
      formatTaskStateBlock(params.taskState),
      params.localOnly ? transcript.slice(-Math.min(1200, Math.floor(params.contextWindow / 8))) : '',
      `已压缩早期 ${oldSpan.length} 条执行记录（摘要生成降级为结构化状态）。`,
    ]
      .filter(Boolean)
      .join('\n');
  }

  const compactedMessages: ChatMessage[] = [];
  if (systemMsg) compactedMessages.push(systemMsg);
  compactedMessages.push({
    role: 'user',
    content: `[上下文动态压缩摘要]\n${summary}${
      params.taskState ? `\n\n${formatTaskStateBlock(params.taskState)}` : ''
    }`,
  });
  compactedMessages.push(...recentSpan);

  const afterTokens = estimateChatMessagesTokens(compactedMessages);
  return {
    compacted: true,
    messages: compactedMessages,
    beforeTokens,
    afterTokens,
    summary,
  };
}
