import { makeCoreContract, type KernelPlugin } from '@harness/kernel';
import type { TaskState } from '@harness/protocol';
import { defaultContextCompactor, needsLocalCompaction, type ContextCompactorService } from '@harness/runtime';
import { compactSessionContext, parseCompactionOptions } from '../compaction.js';
import { registerRunTool } from './meta-tools.js';

const marker = '[工作现场回填]';
const singleLine = (value: string) => value.replace(/[\r\n]+/g, ' ').trim();
// Local summaries may quote an earlier compacted turn verbatim. Replace its structured
// footer with current state without trimming unrelated transcript text or the recent tail.
const priorBlock = /\n\[工作现场回填\](?:\n(?:目标|已完成|下一步|活跃文件|已激活工具)：[^\r\n]+){1,5}/g;

function rehydrate(state?: TaskState) {
  if (!state) return '';
  const files = [...new Set((state.activeFiles ?? []).map(singleLine).filter(Boolean).reverse())]
    .slice(0, 6).reverse();
  const fields = [
    ['目标', singleLine(state.goal)],
    ['已完成', state.completedSteps.map(singleLine).filter(Boolean).slice(-3).join('；')],
    ['下一步', singleLine(state.nextAction ?? '')],
    ['活跃文件', files.join('、')],
    ['已激活工具', [...new Set(state.activatedTools?.map(singleLine).filter(Boolean))].join('、')],
  ].filter(([, value]) => value);
  if (!fields.length) return '';

  // Fit short fields first so even an oversized goal cannot displace the next action or tools.
  let remaining = 400 - marker.length - fields.reduce((n, [label]) => n + label.length + 2, 0);
  const shortestFirst = [...fields].sort((a, b) => a[1].length - b[1].length);
  for (const [i, field] of shortestFirst.entries()) {
    const limit = Math.floor(remaining / (fields.length - i));
    if (field[1].length > limit) field[1] = field[1].slice(0, limit - 1).replace(/[\uD800-\uDBFF]$/, '') + '…';
    remaining -= field[1].length;
  }
  return [marker, ...fields.map(([label, value]) => label + '：' + value)].join('\n');
}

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
          const block = rehydrate(request.taskState);
          if (!block) return result;
          // The runtime keeps an optional system prefix, then a summary and the intact recent tail.
          const messages = result.messages.slice();
          const index = messages[0].role === 'system' ? 1 : 0;
          const append = (text: string) => text.replace(priorBlock, '') + '\n' + block;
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
        description: '有损摘要整理当前上下文，并持久化已结束的早期对话摘要。原始消息不删除。工作现场回填最多 400 字符。预算受限时仅本地提炼。隔离分支或隐藏历史仅整理当前回合。',
        inputSchema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            focus: { type: 'string', description: '优先保留的重点，最长 1000 字符' },
            keepRecentCount: { type: 'integer', description: '原样保留最近几条消息，非负整数，默认 4。当前工具调用始终保留。' },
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
        const live = await run.compactLive?.({ ...options, localOnly: localOnly || durable?.compacted });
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
