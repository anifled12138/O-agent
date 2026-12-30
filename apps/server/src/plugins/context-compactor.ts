import { makeCoreContract, type KernelPlugin } from '@harness/kernel';
import { formatTaskStateBlock, defaultContextCompactor, needsLocalCompaction, type ContextCompactorService } from '@harness/runtime';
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
          const result = await defaultContextCompactor.compact(request);
          if (!result.compacted || !result.summary) return result;
          const state = request.taskState;
          if (!state) return result;
          const blocks = [
            formatTaskStateBlock(state),
            state.activeFiles?.length ? '活跃文件：' + [...new Set(state.activeFiles)].join('、') : '',
            state.activatedTools?.length ? '已激活工具：' + [...new Set(state.activatedTools)].join('、') : '',
          ];
          // The runtime keeps an optional system prefix, then a summary and the intact recent tail.
          const messages = result.messages.slice();
          const index = messages[0].role === 'system' ? 1 : 0;
          // The runtime can already include TaskState in either the summary or the live message.
          const append = (text: string) => [text, ...blocks.filter(block => block && !text.includes(block))].join('\n');
          const summary = append(result.summary);
          messages[index] = { ...messages[index], content: append(messages[index].content) };
          return { ...result, summary, messages, afterTokens: service.estimate(messages) };
        },
      };
      kernel.provideService(scope, 'context.compactor', service);
      registerRunTool(kernel, scope, makeCoreContract({
        pluginId: 'core:context-compactor',
        id: 'core.compact_context',
        name: 'compact_context',
        exposure: 'deferred',
        effectClass: 'read_only',
        description: '有损摘要整理当前上下文，并持久化已结束的早期对话摘要。原始消息不删除。预算受限时仅本地提炼。隔离分支或隐藏历史仅整理当前回合。',
        inputSchema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            focus: { type: 'string', description: '优先保留的重点' },
            keepRecentCount: { type: 'integer', description: '原样保留最近几条消息，非负整数，默认采用运行时保留策略。当前工具调用始终保留。' },
          },
        },
      }), async (run, args) => {
        const { session, store, signal, modelClient, priorMessages, budget } = run;
        const options = parseCompactionOptions(args);
        const localOnly = needsLocalCompaction(modelClient.config, budget?.maxTotalTokens);
        const isolated = run.branchId || session.activeBranchId || run.priorMessagesOverride !== undefined ||
          store.runtime.hasHiddenTurns(session.id);
        const durable = isolated ? undefined : await compactSessionContext({
          ...options, service, store, session, signal, modelClient, localOnly, messages: priorMessages,
          taskState: store.runtime.getLatestRun(session.id)?.taskState,
        });
        // The live context also contains tool spans not yet present in the session log.
        const live = await run.compactLive?.({ ...options, localOnly });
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
