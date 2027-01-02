import { setTimeout as delay } from 'node:timers/promises';
import { pinnedFetch } from '@harness/kernel';
import type { SecretVault } from '@harness/provider';
import type { ApprovalBroker } from '../../approval.js';
import { OpsError, redact, type DeliveryAttempt, type OpsStore } from '../../store-ops.js';
import type { TrackPluginExtensionContext } from './types.js';
import { Notifier } from '../../ops/notifier.js';
import type { TriggerService } from '../../ops/webhooks.js';
import { aiSelfOps } from '../ai-self-ops.js';
import { makeCoreContract } from '@harness/kernel';
import { runContexts } from '../meta-tools.js';
import { managePromises, verifyActivePromises } from '../../goal-promises.js';
import { promiseKinds } from '../../store-ops.js';

type Notice = Parameters<Notifier['notify']>[0];

// Persist the intent, never a URL, signature or approval capability. The existing notifier rebuilds
// the signed request from the live channel and validates provider-specific acknowledgements.
// Its 250/500ms retry loop owns a lease while alive. After restart only the unused budget is sent.
export class DeliveryQueue {
  private readonly driver: Notifier;
  private readonly active = new Set<DeliveryAttempt>();
  private readonly pending = new Set<Promise<unknown>>();
  private readonly timer: ReturnType<typeof setInterval>;
  private closing = false;
  send = pinnedFetch;

  constructor(private ops: OpsStore, private vault: SecretVault, private broker: ApprovalBroker) {
    this.driver = new Notifier(ops, vault, broker, async (url, init) => {
      const attempt = ops.deliveryContext.getStore();
      if (!attempt || attempt.storageError || (attempt.replay && attempt.sent)) throw new Error('No delivery budget');
      const row = ops.delivery(attempt.id);
      if (!row || (!attempt.replay && row.attempts >= row.maxAttempts)) throw new Error('No delivery budget');
      // A restarted driver starts its local backoff at 250ms. Respect the persisted deadline too.
      const wait = (row.nextRetryAt ?? 0) - Date.now();
      if (wait > 0) await delay(wait, undefined, { signal: init.signal });
      let count: number;
      try {
        count = ops.beginSend(attempt);
      } catch (error) {
        attempt.storageError = new Error('Attempt write failed', { cause: error });
        throw attempt.storageError;
      }
      try {
        return await this.send(url, init);
      } finally {
        // Until the provider receipt has been checked, the attempt is unconfirmed.
        if (!attempt.replay && count < row.maxAttempts) {
          try {
            ops.backoff(attempt, count);
          } catch (error) {
            attempt.storageError = new Error('Backoff write failed', { cause: error });
            throw attempt.storageError;
          }
        }
      }
    });
    this.timer = setInterval(() => this.retryQueue(), 250).unref();
  }

  callback(...args: Parameters<Notifier['callback']>) {
    return this.driver.callback(...args);
  }

  private track<T>(task: Promise<T>) {
    this.pending.add(task);
    void task.then(() => this.pending.delete(task), () => this.pending.delete(task));
    return task;
  }

  private schedule(channelId: string, notice: Notice) {
    const intent = { summary: redact(notice.summary), test: notice.test, approvalId: notice.approval?.id };
    const payload = JSON.stringify({ encrypted: this.vault.encrypt(JSON.stringify(intent)) });
    const row = this.ops.enqueue(channelId, notice.event, payload);
    return this.dispatch(row.id, false);
  }

  notify(notice: Notice) {
    if (this.closing) return;
    this.track(Promise.resolve().then(() => {
      for (const channel of this.ops.list('channels')) {
        if (!channel.enabled || !channel.events.includes(notice.event)) continue;
        this.track(this.schedule(channel.id, notice)).catch(error =>
          this.ops.log('error', 'notifications', 'Notification dispatch failed ' + redact(String(error))));
      }
    }).catch(error => this.ops.log('error', 'notifications', 'Notification enqueue failed ' + redact(String(error)))));
  }

  test(id: string) {
    if (!this.ops.get('channels', id)) throw new OpsError(404, 'Channel missing');
    return this.track(this.schedule(id, { event: 'run_completed', summary: 'O-Agent 通知测试', test: true }));
  }

  private retryQueue() {
    try {
      for (const id of this.ops.dueDeliveries()) {
        if (this.pending.size >= 8) break;
        this.track(this.dispatch(id, false)).catch(error =>
          this.ops.log('error', 'notifications', 'Delivery recovery failed ' + redact(String(error))));
      }
    } catch (error) {
      this.ops.log('error', 'notifications', 'Delivery queue unavailable ' + redact(String(error)));
    }
  }

  private async dispatch(id: string, replay: boolean) {
    if (this.closing) throw new OpsError(503, 'Notification service closing');
    const row = this.ops.delivery(id);
    if (!row) throw new OpsError(404, 'Delivery missing');
    const attempt = this.ops.claimDelivery(id, replay);
    const channel = this.ops.get('channels', row.channelId);
    let notice: Notice;
    try {
      const intent = JSON.parse(this.vault.decrypt(JSON.parse(row.payloadJson).encrypted));
      const approval = intent.approvalId ? this.broker.get(intent.approvalId) : undefined;
      if (intent.approvalId && !approval) throw new OpsError(410, 'Approval expired');
      if (!channel?.encrypted || ((!intent.test || replay) && !channel.view.enabled) ||
          (!intent.test && !channel.view.events.includes(row.eventKind)))
        throw new OpsError(409, 'Channel unavailable');
      if (!replay && row.attempts >= row.maxAttempts) throw new OpsError(409, 'Delivery budget exhausted');
      notice = { event: row.eventKind, summary: intent.summary, test: intent.test, approval };
    } catch (error) {
      this.ops.finishDelivery(attempt, false);
      throw error;
    }
    // Notifier.notify fans out to all channels. Use its typed single-channel path for both fresh
    // and recovered notices so the same broker, signing key, HTTP checks and log transaction apply.
    this.active.add(attempt);
    try {
      return await this.ops.deliveryContext.run(attempt, () => this.driver['deliver'](row.channelId, notice));
    } finally {
      this.active.delete(attempt);
    }
  }

  async replay(id: string) {
    const log = await this.track(this.dispatch(id, true));
    const row = this.ops.delivery(id);
    if (log.status !== 'sent' || row?.status !== 'replayed') throw new OpsError(502, 'Replay unconfirmed');
    return { id, status: row.status, attempts: row.attempts };
  }

  async close() {
    clearInterval(this.timer);
    this.closing = true;
    for (const attempt of this.active) attempt.interrupted = true;
    await this.driver.close();
    await Promise.allSettled(this.pending);
  }
}

export function registerTrack10OpsPlugins(ctx: TrackPluginExtensionContext): void {
  ctx.pluginCenter.registerSpec({
    id: 'core:ai-self-ops', name: '心跳与能力自修复', category: 'runtime', defaultEnabled: true,
    description: '管理心跳清单，诊断自定义工具故障，验证补丁或回滚插件包。',
    tools: ['manage_heartbeat', 'diagnose_capabilities', 'heal_capability'],
    factory: () => aiSelfOps(ctx),
  });
  ctx.pluginCenter.registerSpec({
    id: 'core:ops', name: '无人值守触发与通知', category: 'runtime', tools: ['manage_promises'], defaultEnabled: true,
    description: '接收签名 Webhook、Telegram 和飞书验证事件，监听工作区文件，按渠道异步通知，最多尝试三次，退避 250/500 毫秒，失败后可手动重放。外部消息作为不可信数据入队。审批链接仅供查看，须在 15 分钟内提交一次允许或拒绝。',
    factory: () => ({
      id: 'core:ops', name: '无人值守触发与通知', provides: ['ops.notifier', 'ops.triggers'],
      setup(kernel, scope) {
        const createTriggers = kernel.getService<() => TriggerService>('ops.createTriggers');
        if (!createTriggers || !ctx.approvalBroker || !ctx.interactionBroker) throw new Error('Missing ops host');
        const ops = ctx.store.ops;
        kernel.registerScopedCapability(scope, makeCoreContract({
          id: 'ops.manage_promises', pluginId: 'core:ops', name: 'manage_promises', exposure: 'deferred',
          effectClass: 'compensatable', tags: ['run-bound', 'goals', '持续承诺'],
          description: 'Manage ongoing promises in this session. Register only on explicit ongoing intent. ' +
            'Supply goalSummary, checkKind and checkTarget (workspace relative file, capability name or client extension ID). ' +
            'For extension_active, healthy requires a current renderer report. Active with awaiting renderer verification is pending. ' +
            'file_contains requires literal expectedValue. Verify checks all ongoing promises, optionally skipping healthy ' +
            'ones on the same build. Cancel by id stops checks without undoing files. undoHint is descriptive only.',
          inputSchema: { type: 'object', additionalProperties: false, required: ['action'], properties: {
            action: { type: 'string', enum: ['register','list','verify','cancel'] }, id: { type: 'string' },
            goalSummary: { type: 'string' }, checkKind: { type: 'string', enum: [...promiseKinds] },
            checkTarget: { type: 'string' }, expectedValue: { type: 'string' }, undoHint: { type: 'string' },
            onlyOnVersionChange: { type: 'boolean' },
          } },
        }), async (args, call) => {
          const run = call.runId || call.source ? runContexts(kernel).require(call) : undefined;
          if ((run?.branchId || run?.session.activeBranchId) && args.action !== 'list')
            throw new Error('Exploration branches cannot mutate promises');
          const output = await managePromises(ctx, run?.session.id ?? call.sessionId ?? call.taskId, args);
          return { output, summary: 'manage_promises ' + args.action };
        });
        const notifier = new DeliveryQueue(ops, ctx.vault, ctx.approvalBroker);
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
        kernel.events.subscribe(({ kind, taskId, payload }) => {
          // Allow only diagnostic fields. Other payloads can contain prompts and credentials.
          if (kind === 'run.hook_failed') {
            const failure = payload as Record<string, unknown> | undefined;
            ops.log('error', 'runtime', [kind, taskId, failure?.hookId, failure?.stage, failure?.errorMessage]
              .filter(value => typeof value === 'string').join(' | '));
          }
          else if (['task.created','task.cancelled','task.paused','context.compacted','approval.resolved'].includes(kind))
            ops.log('info', 'runtime', kind + ' | ' + taskId);
        }, scope);
        ctx.runtimeHooks?.register({
          id: 'plugin:ops', priority: 1100,
          async onRunEnd({ status, sessionId, runId }) {
            await verifyActivePromises(ctx, { sessionId }).catch(error =>
              ops.log('error', 'promises', redact(String(error))));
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
          } catch (error) { ops.log('error', 'scheduler', '定时任务通知读取失败 ' + redact(String(error))); }
        }, 1000).unref();
        scope.effect('ops.cron', () => clearInterval(timer));
      },
    }),
  });
}
