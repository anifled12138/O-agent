import type { TaskState } from '@harness/protocol';
import { defaultContextCompactor, needsLocalCompaction, resolveCompressAt } from '../context-manager.js';
import type { CompactionOptions, CompactionResult, ContextCompactorService } from '../ports.js';
import type { Conversation, RunContext } from './types.js';

/** Standalone fallback. A mounted compactor owns its own summary and recovery formatting. */
export function recoveryBlock(state: TaskState) {
  const fields = [
    ['目标', state.goal],
    ['已完成', state.completedSteps.slice(-3).join('；')],
    ['下一步', state.nextAction ?? ''],
    ['活跃文件', [...new Set(state.activeFiles)].slice(-6).join('、')],
    ['已激活工具', [...new Set(state.activatedTools)].join('、')],
  ].filter(([, value]) => value.trim());
  if (!fields.length) return '';
  const marker = '[工作现场回填]';
  let remaining = 400 - marker.length - fields.reduce((n, [label]) => n + label.length + 2, 0);
  for (const [index, field] of fields.slice().sort((a, b) => a[1].length - b[1].length).entries()) {
    const limit = Math.floor(remaining / (fields.length - index));
    const value = field[1].replace(/[\r\n]+/g, ' ').trim();
    field[1] = value.length <= limit ? value : value.slice(0, limit - 1).replace(/[\uD800-\uDBFF]$/, '') + '…';
    remaining -= field[1].length;
  }
  return [marker, ...fields.map(([key, value]) => key + '：' + value)].join('\n');
}

function recover(result: CompactionResult, state: TaskState) {
  if (!result.compacted || !result.summary) return;
  const block = recoveryBlock(state);
  if (!block) return;
  const append = (text: string) => text.replace(
    /\n\[工作现场回填\](?:\n(?:目标|已完成|下一步|活跃文件|已激活工具)：[^\r\n]+){1,5}/g, '',
  ) + '\n' + block;
  const index = result.messages[0].role === 'system' ? 1 : 0;
  const summary = result.messages[index];
  result.summary = append(result.summary);
  result.messages[index] = { ...summary, content: append(summary.content) };
  result.afterTokens = defaultContextCompactor.estimate(result.messages);
}

export function createCompactionBridge(ctx: RunContext, conversation: Conversation, currentStep: () => number) {
  const { params, runRecord: { id: runId }, branchId, budgetTracker, taskState } = ctx;
  const policy = params.modelClient.config;
  const contextWindow = policy.contextWindow || 128_000;
  const compactContext = async (options?: CompactionOptions): Promise<CompactionResult> => {
    const stepIndex = currentStep();
    const service = params.kernel.getService<ContextCompactorService>('context.compactor') ?? defaultContextCompactor;
    const percent = resolveCompressAt(params.resolveSessionCompressAt?.(), policy.compressAt);
    const compactRes = await service.compact({
      ...options,
      messages: conversation.messages,
      modelClient: params.modelClient,
      contextWindow,
      compressAt: percent,
      force: !!options,
      localOnly: options?.localOnly || needsLocalCompaction(policy, budgetTracker.budget.maxTotalTokens),
      // A tool-triggered compaction must keep the outstanding assistant tool-call batch.
      keepRecentCount: Math.max(1, options?.keepRecentCount ?? (contextWindow <= 8192 ? 2 : 6)),
      beforeCompaction: (estimatedTokens) => params.hooks?.emit('beforeCompaction', {
        runId, sessionId: params.sessionId, workspaceDir: params.workspaceDir,
        stepIndex, branchId, estimatedTokens, contextWindow,
      }),
      taskState,
      signal: params.signal,
    });
    if (service === defaultContextCompactor) recover(compactRes, taskState);
    if (compactRes.compacted) {
      conversation.messages = compactRes.messages;
      params.emit?.({
        type: 'context_compacted',
        runId,
        beforeTokens: compactRes.beforeTokens,
        afterTokens: compactRes.afterTokens,
        summary: compactRes.summary ?? '',
      });
      params.kernel.events.append({
        taskId: params.sessionId,
        kind: 'context.compacted',
        payload: {
          runId,
          beforeTokens: compactRes.beforeTokens,
          afterTokens: compactRes.afterTokens,
        },
      });
    }
    return compactRes;
  };
  params.onContextReady?.(compactContext);
  return compactContext;
}
