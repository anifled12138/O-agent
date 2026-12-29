import type { TrackPluginExtensionContext } from './types.js';
import { Notifier } from '../../ops/notifier.js';
import type { TriggerService } from '../../ops/webhooks.js';

export function registerTrack10OpsPlugins(ctx: TrackPluginExtensionContext): void {
  ctx.pluginCenter.registerSpec({
    id: 'core:ops', name: '无人值守触发与通知', category: 'runtime', tools: [], defaultEnabled: true,
    description: '接收签名 Webhook、Telegram 和飞书验证事件，监听工作区文件，按渠道异步通知。外部消息作为不可信数据入队。审批链接仅供查看，须在 15 分钟内提交一次允许或拒绝。',
    factory: () => ({
      id: 'core:ops', name: '无人值守触发与通知', provides: ['ops.notifier', 'ops.triggers'],
      setup(kernel, scope) {
        const createTriggers = kernel.getService<() => TriggerService>('ops.createTriggers');
        if (!createTriggers || !ctx.approvalBroker || !ctx.interactionBroker) throw new Error('Missing ops host');
        const ops = ctx.store.ops;
        const notifier = new Notifier(ops, ctx.vault, ctx.approvalBroker);
        const triggers = createTriggers();
        kernel.provideService(scope, 'ops.notifier', notifier);
        kernel.provideService(scope, 'ops.triggers', triggers);
        scope.beforeDispose(() => {
          triggers.close();
          return notifier.close();
        });
        triggers.start();
        scope.effect('ops.approvals', ctx.approvalBroker.subscribe(event => {
          if (event.type === 'requested') notifier.notify({ event: 'approval_required', approval: event.approval,
            summary: '需要审批 | ' + event.approval.toolName + ' | ' + event.approval.sessionId });
        }));
        scope.effect('ops.questions', ctx.interactionBroker.subscribe(event => {
          if (event.type === 'asked') notifier.notify({ event: 'question_required',
            summary: '等待回答 | ' + event.question.sessionId + ' | ' + event.question.question.slice(0, 200) });
        }));
        kernel.events.subscribe(({ kind, taskId }) => {
          // Never copy event payloads (tool input, prompts, credentials) into the ops log.
          if (kind === 'run.hook_failed') ops.log('error', 'runtime', kind + ' | ' + taskId);
          else if (['task.created','task.cancelled','task.paused','context.compacted','approval.resolved'].includes(kind))
            ops.log('info', 'runtime', kind + ' | ' + taskId);
        }, scope);
        ctx.runtimeHooks?.register({
          id: 'plugin:ops', priority: 1100,
          onRunEnd({ status, sessionId, runId }) {
            const event = status === 'completed' ? 'run_completed' : status === 'budget_exhausted' ? status :
              ['failed','interrupted','needs_reconciliation'].includes(status) ? 'run_failed' : undefined;
            if (!event) return;
            const summary = `${status} | ${sessionId} | ${runId}`;
            ops.log(event === 'run_completed' ? 'info' : 'error', 'runtime', summary);
            notifier.notify({ event, summary });
          },
        }, scope);
        // Scheduler errors can occur before a runtime exists (e.g. missing model).
        const timer = setInterval(() => {
          try {
            const rows = ops.db.prepare('DELETE FROM ops_cron_errors RETURNING job_id').all();
            for (const row of rows) {
              const summary = '定时任务失败 | ' + row.job_id;
              ops.log('error','scheduler',summary);
              notifier.notify({ event: 'cron_failed', summary });
            }
          } catch { ops.log('error', 'scheduler', '定时任务通知读取失败'); }
        }, 1000).unref();
        scope.effect('ops.cron', () => clearInterval(timer));
      },
    }),
  });
}
