import { makeCoreContract, type KernelPlugin } from '@harness/kernel';
import { defaultContextCompactor, type ContextCompactorService } from '@harness/runtime';
import { compactSessionContext, parseCompactionOptions } from '../compaction.js';
import { registerRunTool } from './meta-tools.js';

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
          return defaultContextCompactor.compact(request);
        },
      };
      kernel.provideService(scope, 'context.compactor', service);
      registerRunTool(kernel, scope, makeCoreContract({
        pluginId: 'core:context-compactor',
        id: 'core.compact_context',
        name: 'compact_context',
        exposure: 'deferred',
        effectClass: 'read_only',
        description: '整理当前上下文（先试算批量观测折叠，必要时前缀共享结构化摘要），并持久化已结束的早期对话摘要。原始消息不删除。隔离分支或隐藏历史仅整理当前回合。',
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
        const durable = isolated ? undefined : await compactSessionContext({
          ...options, service, store, session, signal, modelClient, localOnly: false, messages: priorMessages,
          taskState: store.runtime.getLatestRun(session.id)?.taskState,
        });
        // The live context also contains tool spans not yet present in the session log.
        const live = await run.compactLive?.({ ...options, localOnly: false });
        if (durable?.compacted && !live?.compacted) {
          run.emit({ type: 'context_compacted', summary: durable.summary,
            beforeTokens: durable.beforeTokens, afterTokens: durable.afterTokens });
        }
        const result = live?.compacted ? live : durable ?? live;
        const compacted = !!result?.compacted;
        return {
          output: { compacted, persisted: !!durable?.compacted, beforeTokens: result?.beforeTokens,
            afterTokens: result?.afterTokens, method: result?.compacted ? result.method : undefined },
          summary: compacted ? `上下文已压缩（${result!.beforeTokens} → ${result!.afterTokens} tokens）` : '暂无可压缩的早期记录',
        };
      });
    },
  };
}
