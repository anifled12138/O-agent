import { auditCompactionContinuity, mergeCompactionAudit } from '../compaction-audit.js';
import { newId, type ChatMessage } from '@harness/protocol';
import { checkpointPrefix, defaultContextCompactor, recoveryBlock, resolveCompressAt } from '../context-manager.js';
import { schemaTokens } from '../token-estimator.js';
import type { CompactionOptions, CompactionResult, ContextCompactorService } from '../ports.js';
import { cacheKey } from './prompt-assembler.js';
import type { Conversation, RunContext, ToolJournal } from './types.js';

export function createCompactionBridge(
  ctx: RunContext, conversation: Conversation, currentStep: () => number, journal?: ToolJournal,
) {
  const { params, runRecord: { id: runId }, branchId, budgetTracker, taskState } = ctx;
  const policy = params.modelClient.config;
  const { contextWindow } = policy;
  let baseline: { count: number; tokens: number } | undefined;

  const compactContext = async (options?: CompactionOptions, overflow = false): Promise<CompactionResult> => {
    const stepIndex = currentStep();
    const service = params.kernel.getService<ContextCompactorService>('context.compactor') ?? defaultContextCompactor;
    const percent = resolveCompressAt(params.resolveSessionCompressAt?.(), policy.compressAt);
    const { tools, messages, calibration, observation, anchor, effort } = conversation;
    const schemas = schemaTokens(tools ?? []);
    const estimateInput = (input: ChatMessage[]) => calibration.estimate(service.estimate(input) + schemas);
    const beforeTokens = estimateInput(observation ? [...messages, observation] : messages);
    const trigger = contextWindow * percent / 100;
    // Scale the default 75% -> 60% gap with the configured high watermark.
    const growth = trigger * (1 - 60 / resolveCompressAt());
    // Don't invalidate another warm prefix until a low-to-high watermark's worth of history
    // has accumulated. Actual overflow and manual compaction always bypass the breaker.
    if (!options && baseline && beforeTokens < contextWindow && (messages.length <= baseline.count ||
        beforeTokens - baseline.tokens < growth)) {
      return { compacted: false, messages, beforeTokens, afterTokens: beforeTokens };
    }
    const limit = budgetTracker.budget.maxTotalTokens;
    const snapshot = () => ({ ...taskState, artifactPaths: [
      ...taskState.artifactPaths ?? [], ...journal?.artifacts.map(a => a.relPath) ?? [],
    ] });
    const before = structuredClone(snapshot());
    const result = await service.compact({
      ...options, messages, tools, observation, effort, estimateInput, modelClient: params.modelClient,
      contextWindow, compressAt: percent, force: !!options, localOnly: options?.localOnly ?? false,
      closedHistory: options && !overflow && messages.at(-1)?.toolCalls?.length ? params.priorMessages : undefined,
      promptCacheKey: cacheKey(params.sessionId, anchor),
      remainingTokens: limit === undefined ? undefined : limit - budgetTracker.usage.totalTokens,
      onUsage: usage => budgetTracker.recordModelRequest(usage),
      onRequestFailed: () => { budgetTracker.usage.modelRequests++; },
      workspaceDir: params.isWorkspaceLocal === false ? undefined : params.workspaceDir,
      runId, sessionId: params.sessionId,
      onArtifact(artifact) {
        params.persistence?.saveArtifact(artifact);
        journal?.artifacts.push(artifact);
        params.emit?.({ type: 'artifact_created', artifact });
      },
      // A tool-triggered compaction must keep the outstanding assistant tool-call batch.
      keepRecentCount: Math.max(1, options?.keepRecentCount ?? 1),
      beforeCompaction: estimatedTokens => params.hooks?.emit('beforeCompaction', {
        runId, sessionId: params.sessionId, workspaceDir: params.workspaceDir,
        stepIndex, branchId, estimatedTokens, contextWindow,
      }),
      taskState: structuredClone(before), recovery: recoveryBlock(before), requireSavings: overflow, signal: params.signal,
    });
    params.signal?.throwIfAborted();
    const payload = { runId, branchId, stepIndex, beforeTokens, method: result.method, error: result.error };
    if (result.error) params.kernel.events.append({
      taskId: params.sessionId, kind: 'run.guidance', payload: { ...payload, reason: 'compaction' },
    });
    if (result.compacted) {
      // Host compactors may omit recovery, or a tool may commit during the summary fork.
      const stage = result.method === 'mask' ? 1 : result.method === 'model' ? 2 : 3;
      const { suffix, audit } = auditCompactionContinuity(before, result.messages, snapshot(), stage);
      result.audit = mergeCompactionAudit(result.audit, audit);
      if (suffix) {
        // Insert before a pending assistant batch so tool results remain adjacent.
        const index = result.messages.findLastIndex(m => m.role !== 'tool');
        const end = result.messages[index]?.toolCalls?.length ? index : result.messages.length;
        result.messages = result.messages.slice();
        result.messages.splice(end, 0, { role: 'user', content: suffix });
        if (result.summary) result.summary += '\n' + suffix;
      }
      const id = checkpointPrefix + newId('anchor');
      const saved = result.messages.slice(result.messages[0]?.role === 'system' ? 1 : 0);
      if (params.persistence) {
        const content = JSON.stringify(saved);
        params.persistence.appendTurn({
          id, runId, sessionId: params.sessionId, stepIndex, stepId: ctx.getActiveStepId(), branchId,
          role: 'guidance', content, createdAt: new Date().toISOString(),
        });
        const verified = params.persistence.getTurnById
          ? params.persistence.getTurnById(params.sessionId, id)
          : params.persistence.listTurnsByRun(runId).find(t => t.id === id);
        if (verified?.runId !== runId || verified.sessionId !== params.sessionId || verified.id !== id ||
            verified.content !== content || verified.role !== 'guidance')
          throw new Error('Compaction checkpoint readback failed');
      }
      conversation.anchor = id;
      conversation.messages = result.messages;
      result.afterTokens = estimateInput(observation ? [...result.messages, observation] : result.messages);
      params.emit?.({ type: 'context_compacted', runId, beforeTokens,
        afterTokens: result.afterTokens, summary: result.summary ?? '' });
      params.kernel.events.append({
        taskId: params.sessionId,
        kind: result.method === 'mask' ? 'context.observation_masked' : 'context.compacted',
        payload: { ...payload, audit: result.audit, anchor: id, afterTokens: result.afterTokens, maskedCount: result.maskedCount },
      });
    }
    if (result.compacted || beforeTokens >= trigger)
      baseline = { count: conversation.messages.length, tokens: result.afterTokens };
    return result;
  };
  params.onContextReady?.(compactContext);
  return compactContext;
}
