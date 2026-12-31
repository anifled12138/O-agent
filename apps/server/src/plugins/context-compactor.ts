import { makeCoreContract, type KernelPlugin } from '@harness/kernel';
import { defaultContextCompactor, recoveryBlock, type ContextCompactorService } from '@harness/runtime';
import { compactSessionContext, parseCompactionOptions, saveVerifiedSummary } from '../compaction.js';
import { registerRunTool } from './meta-tools.js';
import { redactMemory } from '@harness/wiki';
import { appendDailyMemory } from '../memory-files.js';
import type { HarnessStore } from '../store.js';
import { resolveProjectIdentity } from './project-identity.js';

export interface FlushContext { dataDir: string; store: HarnessStore }

export function contextCompactorPlugin(): KernelPlugin {
  return {
    id: 'core:context-compactor',
    name: '上下文压缩',
    provides: ['context.compactor'],
    setup(kernel, scope) {
      const service: ContextCompactorService = {
        ...defaultContextCompactor,
        async compact(request) {
          // Single source of truth: @harness/runtime owns 3-stage compaction + lossless recoveryBlock.
          const ctx = kernel.getService<FlushContext>('memory.flushContext');
          if (!ctx || (!request.taskState && !request.recovery)) return defaultContextCompactor.compact(request);
          const { runId, sessionId, modelClient } = request;
          let attempted = false;
          function flush() {
            if (!ctx || attempted || request.signal?.aborted) return;
            attempted = true;
            try {
              const privacy = ctx.store.memory.getPrivacySettings();
              if (privacy.autoLearnPaused) return;
              const workspaceDir = request.workspaceDir ?? (sessionId && ctx.store.getSession(sessionId)?.workspaceDir);
              if (privacy.isolatedProjectIds.length && (!workspaceDir ||
                  privacy.isolatedProjectIds.includes(resolveProjectIdentity(workspaceDir).projectId))) return;
              // The live bridge supplies the runtime-rendered recovery block instead of taskState.
              const recovery = request.taskState ? recoveryBlock(request.taskState) : request.recovery ?? '';
              // Keep continuation lines with their field. Redact before filtering so
              // multi-line secrets cannot be split across retained and discarded fields.
              const snapshot = redactMemory(recovery)
                .split(/\n(?=(?:目标|不可违反约束|验收条件|已完成|关键产物|失败方案|待确认|下一步|活跃文件|已激活工具)：)/)
                .filter(field => /^(目标|不可违反约束|已完成|关键产物|失败方案)：\s*\S/.test(field)).join('\n');
              if (!snapshot) return;
              const checkpoint = JSON.stringify([runId, sessionId, workspaceDir, snapshot]);
              appendDailyMemory({ dataDir: ctx.dataDir }, snapshot, [], checkpoint);
            } catch (error) {
              kernel.events.append({ taskId: sessionId ?? runId ?? 'memory', kind: 'run.guidance',
                payload: { reason: 'memory_flush_failed', level: 'warning', runId, message: redactMemory(String(error)) } });
            }
          }
          // beforeCompaction also fires for Stage 1. Decorate only the summary fork,
          // and cover local/budget fallback before handing a replacement back to the caller.
          const result = await defaultContextCompactor.compact({ ...request, modelClient: {
            config: modelClient.config,
            complete(input) { flush(); return modelClient.complete(input); },
            streamComplete: modelClient.streamComplete ? (input, callbacks) => {
              flush();
              return modelClient.streamComplete!(input, callbacks);
            } : undefined,
          } });
          if (result.compacted && result.method !== 'mask') flush();
          return result;
        },
      };
      kernel.provideService(scope, 'context.compactor', service);
      registerRunTool(kernel, scope, makeCoreContract({
        pluginId: 'core:context-compactor',
        id: 'core.compact_context',
        name: 'compact_context',
        exposure: 'deferred',
        effectClass: 'read_only',
        description: '整理当前上下文（先试算批量观测折叠，必要时前缀共享结构化摘要），仅在摘要精确覆盖已结束对话时同步会话摘要。允许自动学习时将脱敏任务要点写入日记。原始消息不删除。隔离分支或隐藏历史仅整理当前回合。',
        inputSchema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            focus: { type: 'string', description: '优先保留的重点' },
            keepRecentCount: { type: 'integer', description: '原样保留最近几条消息，非负整数，默认采用运行时保留策略。当前工具调用始终保留。' },
          },
        },
      }), async (run, args) => {
        const { session, store, signal, modelClient, priorMessages } = run;
        const options = parseCompactionOptions(args);
        const isolated = run.branchId || session.activeBranchId || run.priorMessagesOverride !== undefined ||
          store.runtime.hasHiddenTurns(session.id);
        const live = await run.compactLive?.({ ...options, localOnly: false });
        // A live checkpoint is already durable. Only mirror an exact, closed prefix
        // into the session cursor. A prior cursor may carry facts outside that prefix.
        const cutoff = priorMessages.at(-1);
        let mirrored = false;
        if (!isolated && live?.compacted && live.summary &&
            'summarizedClosedHistory' in live && live.summarizedClosedHistory === true &&
            !session.compactedUpToMessageId && !session.compactedSummary && cutoff?.role === 'assistant') {
          signal.throwIfAborted();
          saveVerifiedSummary(store, session, live.summary, cutoff);
          mirrored = true;
        }
        const durable = isolated || run.compactLive ? undefined : await compactSessionContext({
          ...options, service, store, session, signal, modelClient, localOnly: false, messages: priorMessages,
          taskState: store.runtime.getLatestRun(session.id)?.taskState,
        });
        if (durable?.compacted && !live?.compacted) {
          run.emit({ type: 'context_compacted', summary: durable.summary,
            beforeTokens: durable.beforeTokens, afterTokens: durable.afterTokens });
        }
        const result = live?.compacted ? live : durable ?? live;
        const compacted = !!result?.compacted;
        return {
          output: { compacted, persisted: mirrored || !!durable?.compacted, beforeTokens: result?.beforeTokens,
            afterTokens: result?.afterTokens, method: result?.compacted ? result.method : undefined },
          summary: compacted ? `上下文已压缩（${result!.beforeTokens} → ${result!.afterTokens} tokens）` : '暂无可压缩的早期记录',
        };
      });
    },
  };
}
