import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { pinnedFetch } from '@harness/kernel';
import { newId, type NotificationChannelView, type NotificationEventKind, type NotificationLogEntry } from '@harness/protocol';
import type { SecretVault } from '@harness/provider';
import type { ApprovalBroker, PendingApproval } from '../approval.js';
import { OpsError, OpsStore, redact, type Stored } from '../store-ops.js';

type Channel = Stored<NotificationChannelView>;
type Secrets = { webhookUrl?: string; botToken?: string; chatId?: string; secret?: string; callbackBaseUrl?: string };
type Notice = { event: NotificationEventKind; summary: string; approval?: PendingApproval; test?: boolean };
const cardHeaders: Record<NotificationEventKind, [string, 'orange' | 'green' | 'red']> = {
  run_completed: ['任务完成', 'green'],
  run_failed: ['任务失败', 'red'],
  budget_exhausted: ['任务预算已耗尽', 'red'],
  approval_required: ['需要审批', 'orange'],
  question_required: ['等待回答', 'orange'],
  cron_failed: ['定时任务失败', 'red'],
};
const events = Object.keys(cardHeaders) as NotificationEventKind[];
const digest = (s: string) => createHash('sha256').update(s).digest('hex');
const html = (s: string) => s.replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;').replaceAll('"','&quot;');
const markdown = (s: string) => s.replace(/[*_~<>[\]()`]/g, ' ');

export function required(value: unknown, max = 4096) {
  if (typeof value !== 'string' || !value.trim() || value.length > max) throw new OpsError(400, '配置字段缺失或过长');
  return value.trim();
}

function endpoint(raw: string, callback = false) {
  let url: URL;
  try { url = new URL(raw); } catch { throw new OpsError(400, '地址无效'); }
  const local = ['localhost','127.0.0.1','[::1]'].includes(url.hostname);
  if ((url.protocol !== 'https:' && !(url.protocol === 'http:' && local)) ||
      url.username || url.password || url.hash || (callback && (url.search || url.pathname !== '/'))) {
    throw new OpsError(400, '请使用 HTTPS 地址，回调地址仅填写站点源');
  }
  return url;
}

function callbackBase(secrets: Secrets) {
  return endpoint(secrets.callbackBaseUrl || process.env.HARNESS_PUBLIC_BASE_URL ||
    `http://127.0.0.1:${process.env.HARNESS_PORT || '8787'}`, true).origin;
}

export function saveChannel(ops: OpsStore, vault: SecretVault, input: Record<string, unknown>, old?: Channel) {
  const now = new Date().toISOString();
  const kind = input.kind ?? old?.view.kind;
  if ((old && kind !== old.view.kind) || (kind !== 'telegram' && kind !== 'feishu' && kind !== 'wecom' && kind !== 'webhook'))
    throw new OpsError(400, '不支持该渠道或类型变更');
  const enabled = input.enabled ?? old?.view.enabled ?? true;
  const subscriptions = input.events ?? old?.view.events ?? events;
  if (typeof enabled !== 'boolean' || !Array.isArray(subscriptions) || subscriptions.some(e => !events.includes(e)))
    throw new OpsError(400, '通知事件或开关无效');
  const config: Secrets = old?.encrypted ? JSON.parse(vault.decrypt(old.encrypted)) : {};
  const patch: Record<string, unknown> = { ...input, webhookUrl: input.webhookUrl ?? input.url,
    secret: input.secret ?? input.signingSecret ?? input.signSecret };
  if (typeof patch.chatId === 'number' && Number.isSafeInteger(patch.chatId)) patch.chatId = String(patch.chatId);
  for (const key of ['webhookUrl','botToken','chatId','secret','callbackBaseUrl'] as const) {
    if ((key === 'secret' || key === 'callbackBaseUrl') && patch[key] === '') delete config[key];
    else if (patch[key] !== undefined) config[key] = required(patch[key]);
  }
  if (kind === 'telegram') {
    if (!/^[\w:-]+$/.test(required(config.botToken))) throw new OpsError(400, 'Bot 配置无效');
    required(config.chatId);
  } else {
    endpoint(required(config.webhookUrl));
    if (kind === 'webhook') required(config.secret);
  }
  callbackBase(config);
  const name = required(input.name ?? old?.view.name ?? kind, 100);
  if (redact(name) !== name || Object.values(config).some(v => v && v.length >= 6 && name.includes(v)))
    throw new OpsError(400, '渠道名称不能包含凭据');
  const view: NotificationChannelView = {
    ...old?.view, id: old?.view.id ?? newId('channel'), name, enabled, kind, events: [...new Set(subscriptions)],
    targetSummary: kind === 'telegram' ? 'Telegram •••' : 'Webhook •••',
    hasSecret: Boolean(config.botToken || config.secret || config.webhookUrl),
    createdAt: old?.view.createdAt ?? now, updatedAt: now,
  };
  return ops.transaction(() => {
    const plain = JSON.stringify(config);
    const saved = ops.save('channels', view, vault.encrypt(plain));
    if (vault.decrypt(ops.get('channels', view.id)!.encrypted!) !== plain) throw new Error('Channel verification failed');
    return saved;
  });
}

function message(kind: NotificationChannelView['kind'], config: Secrets, notice: Notice, link?: string) {
  const summary = notice.summary;
  const headers: Record<string,string> = { 'Content-Type': 'application/json' };
  let url = config.webhookUrl;
  let payload: Record<string, unknown>;
  switch (kind) {
    case 'telegram':
      url = `https://api.telegram.org/bot${config.botToken}/sendMessage`;
      payload = { chat_id: config.chatId, parse_mode: 'HTML', link_preview_options: { is_disabled: true },
        text: html(summary) + (link ? `\n<a href="${html(link)}">查看审批</a>` : '') };
      break;
    case 'feishu': {
      const [title, template] = cardHeaders[notice.event];
      const timestamp = String(Math.floor(Date.now()/1000));
      const sign = config.secret ? createHmac('sha256', timestamp + '\n' + config.secret).digest('base64') : undefined;
      payload = { ...(sign && { timestamp, sign }), msg_type: 'interactive', card: {
        header: { title: { tag: 'plain_text', content: 'O-Agent | ' + title }, template },
        elements: [{ tag: 'div', text: { tag: 'plain_text', content: summary } },
          ...(link ? [{ tag: 'action', actions: [{ tag: 'button', type: 'primary', url: link,
            text: { tag: 'plain_text', content: '查看审批' } }] }] : [])],
      } };
      break;
    }
    case 'wecom':
      payload = { msgtype: 'markdown', markdown: { content: markdown(summary) + (link ? `\n[查看审批](${link})` : '') } };
      break;
    default:
      payload = { event: notice.event, summary, approvalUrl: link, test: notice.test };
  }
  const body = JSON.stringify(payload);
  if (kind === 'webhook') headers['X-OAgent-Signature'] = 'sha256=' + createHmac('sha256', config.secret!).update(body).digest('hex');
  return { url: endpoint(url!), headers, body };
}

function retryAfterMs(response: Response) {
  if (response.status !== 429 && response.status !== 503) return undefined;
  const value = response.headers.get('Retry-After')?.trim();
  if (!value) return undefined;
  if (/^\d+$/.test(value)) return Number(value) * 1000;
  // Round-trip IMF-fixdate to reject loose Date.parse inputs such as "-1" or "1.5".
  const date = new Date(value);
  if (Number.isFinite(date.getTime()) && date.toUTCString() === value)
    return Math.max(0, date.getTime() - Date.now());
}

async function acknowledged(kind: NotificationChannelView['kind'], response: Response) {
  if (!response.ok || kind === 'webhook') {
    await response.body?.cancel();
    return response.ok;
  }
  const reader = response.body?.getReader();
  if (!reader) return false;
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > 65536) { await reader.cancel(); return false; }
    chunks.push(value);
  }
  let data;
  try {
    data = JSON.parse(Buffer.concat(chunks).toString());
  } catch (error) {
    if (error instanceof SyntaxError) return false;
    throw error;
  }
  if (!data || typeof data !== 'object') return false;
  if (kind === 'telegram') return data.ok === true;
  if (kind === 'feishu') return (data.code ?? data.StatusCode) === 0;
  return data.errcode === 0 || (data.errcode === undefined && (data.ok === true || data.code === 0));
}

export class Notifier {
  // Broker requests are process-local. A restart invalidates all outstanding capabilities.
  private readonly key = randomBytes(32);
  private readonly stop = new AbortController();
  private readonly jobs = new Set<Promise<unknown>>();

  constructor(private ops: OpsStore, private vault: SecretVault, private broker: ApprovalBroker,
    private send: typeof pinnedFetch = pinnedFetch) {}

  private issue(approval: PendingApproval) {
    const nonce = randomBytes(32).toString('base64url');
    const token = nonce + '.' + createHmac('sha256', this.key).update(nonce).digest('base64url');
    this.ops.db.prepare('DELETE FROM ops_approval_tokens WHERE expires_at<?').run(Date.now()-86400000);
    this.ops.db.prepare('INSERT INTO ops_approval_tokens VALUES(?,?,?,?,NULL)')
      .run(digest(token), approval.id, approval.sessionId, Date.now()+900000);
    return token;
  }

  callback(token: string, decision?: string, authToken?: string) {
    const [nonce, mac] = token.split('.');
    if (!/^[\w-]{43}\.[\w-]{43}$/.test(token) ||
        !timingSafeEqual(createHmac('sha256', this.key).update(nonce).digest(), Buffer.from(mac,'base64url')))
      throw new OpsError(401, '无效审批链接');
    const hash = digest(token);
    const row = this.ops.db.prepare('SELECT * FROM ops_approval_tokens WHERE digest=?').get(hash);
    if (!row) throw new OpsError(401, '无效审批链接');
    if (row.consumed_at != null) throw new OpsError(409, '已处理');
    if (Number(row.expires_at) <= Date.now()) throw new OpsError(410, '审批链接已过期');
    const id = String(row.approval_id), session = String(row.session_id);
    const approval = this.broker.get(id);
    if (!approval || approval.sessionId !== session) throw new OpsError(409, '审批已结束');
    if (!decision) {
      const display = approval.toolName + ' | ' + approval.sessionId + ' | ' + approval.reason;
      return html(redact(authToken ? display.replaceAll(authToken, '[redacted]') : display));
    }
    if (decision !== 'allow' && decision !== 'deny') throw new OpsError(400, '仅可单次允许或拒绝');
    const now = Date.now();
    const changed = this.ops.db.prepare(`UPDATE ops_approval_tokens SET consumed_at=?
      WHERE approval_id=? AND session_id=? AND consumed_at IS NULL AND EXISTS (
        SELECT 1 FROM ops_approval_tokens WHERE digest=? AND consumed_at IS NULL AND expires_at>?
      )`).run(now, id, session, hash, now);
    if (!changed.changes || !this.broker.resolve(id, decision, session)) throw new OpsError(409, '审批已结束');
  }

  private track<T>(job: Promise<T>) {
    this.jobs.add(job);
    void job.then(() => this.jobs.delete(job), () => this.jobs.delete(job));
    return job;
  }

  notify(notice: Notice) {
    if (this.stop.signal.aborted) return;
    const task = Promise.resolve().then(async () => {
      const channels = this.ops.list('channels').filter(c => c.enabled && c.events.includes(notice.event));
      await Promise.allSettled(channels.map(c => this.deliver(c.id, notice))).then(results => {
        if (results.some(r => r.status === 'rejected')) this.ops.log('error','notifications','通知记录失败');
      });
    }).catch(() => this.ops.log('error','notifications','通知分发异常'));
    this.track(task);
  }

  test(id: string) {
    return this.track(this.deliver(id, { event: 'run_completed', summary: 'O-Agent 通知测试', test: true }));
  }

  private async deliver(id: string, notice: Notice) {
    const row = this.ops.get('channels', id);
    if (!row?.encrypted) throw new OpsError(404, '渠道不存在');
    const { view, encrypted } = row;
    const summary = redact(notice.summary);
    let sent = false;
    let link: string | undefined;
    try {
      const config: Secrets = JSON.parse(this.vault.decrypt(encrypted));
      if (notice.approval) link = callbackBase(config) + '/ops/callback/' + this.issue(notice.approval);
      // Keep the existing transport deadline and retry budget aligned with DeliveryQueue.
      const transportMs = 8000;
      // Limit cumulative inline waits to 30s so a throttled endpoint cannot stall the worker.
      // Leave longer waits to DLQ replay instead of retrying before the requested time.
      let remainingWaitMs = 30_000;
      let retryMs: number | undefined;
      for (let i=0; i<3; i++) {
        if (i) {
          const waitMs = retryMs ?? 250 * 2 ** (i-1);
          if (waitMs > remainingWaitMs) break;
          const attempt = this.ops.deliveryContext.getStore();
          if (attempt) {
            // Reserve a full send deadline before the queue can reclaim this delivery.
            const row = this.ops.db.prepare('SELECT lease_until FROM ops_delivery_dlq WHERE id=? AND lease=?')
              .get(attempt.id, attempt.lease);
            if (!row?.lease_until || Date.now() + waitMs + transportMs >= Number(row.lease_until)) break;
          }
          remainingWaitMs -= waitMs;
          retryMs = undefined;
          await delay(waitMs, undefined, { signal: this.stop.signal });
        }
        const current = this.ops.get('channels', id);
        if (this.stop.signal.aborted || current?.encrypted !== encrypted || (!current.view.enabled && !notice.test) ||
            (notice.approval && !this.broker.get(notice.approval.id))) break;
        const { url, headers, body } = message(view.kind, config, { ...notice, summary }, link);
        let permanent = false;
        try {
          const response = await this.send(url, { method: 'POST', headers, body, redirect: 'error',
            signal: AbortSignal.any([this.stop.signal, AbortSignal.timeout(transportMs)]) });
          const { status } = response;
          permanent = status >= 400 && status < 500 && status !== 408 && status !== 429;
          retryMs = retryAfterMs(response);
          if (await acknowledged(view.kind, response)) { sent = true; break; }
        } catch {
          // Never log raw transport errors, which can include the entire URL or token.
          if (this.stop.signal.aborted) break;
        }
        // A failed body cancellation cannot make a permanent rejection retryable.
        if (permanent) break;
      }
    } catch { sent = false; }
    const entry: NotificationLogEntry = {
      id: newId('notice'), channelId: id, channelName: view.name, event: notice.event,
      summary: notice.test ? 'O-Agent 通知测试' : notice.event,
      status: sent ? 'sent' : 'failed', error: sent ? undefined : '通知投递失败或未获确认', createdAt: new Date().toISOString(),
    };
    this.ops.record(entry, encrypted);
    return entry;
  }

  async close() {
    this.stop.abort();
    await Promise.allSettled(this.jobs);
  }
}
