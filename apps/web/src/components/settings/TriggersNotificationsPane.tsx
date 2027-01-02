import { extensionRuntime } from '../../extensions/runtime';
import { useExtensionRegistry } from '../../extensions/useExtensionRegistry';
import { LoadStatus } from '../LoadStatus';
import { type DomainState } from '../../services/httpClient';
import { useCallback, useEffect, useState } from 'react';
import {
  Bell,
  Check,
  Copy,
  FileSearch,
  MessageCircle,
  Plus,
  RefreshCw,
  Send,
  Trash2,
  Volume2,
  Webhook,
  X,
} from 'lucide-react';
import type {
  InboundTriggerKind,
  InboundTriggerView,
  NotificationChannelKind,
  NotificationChannelView,
  NotificationEventKind,
  NotificationLogEntry,
} from '@harness/api-contracts';
import {
  notificationSettingsApi,
  opsApi,
  type DesktopNotificationSettingsView,
} from '../../services/platformApi';
import {
  dispatchDesktopNotification,
  setNotificationSettingsCache,
} from '../../utils/notifications';
import { copyTextToClipboard } from '../../utils/clipboard';

const CHANNEL_META: Record<NotificationChannelKind, { label: string; badge: string; hint: string }> = {
  feishu: {
    label: '飞书',
    badge: 'bg-zinc-200/80 dark:bg-zinc-800 text-zinc-700 dark:text-zinc-300',
    hint: '飞书自定义机器人 Webhook（可选 HMAC 加签）。',
  },
  telegram: {
    label: 'Telegram',
    badge: 'bg-zinc-200/80 dark:bg-zinc-800 text-zinc-700 dark:text-zinc-300',
    hint: '填写 Bot Token 与 Chat ID。',
  },
  wecom: {
    label: '企业微信',
    badge: 'bg-zinc-200/80 dark:bg-zinc-800 text-zinc-700 dark:text-zinc-300',
    hint: '企业微信群机器人 Webhook。',
  },
  webhook: {
    label: 'Webhook',
    badge: 'bg-zinc-200/80 dark:bg-zinc-800 text-zinc-700 dark:text-zinc-300',
    hint: '发送带 HMAC 签名的 JSON 回调。',
  },
};

const ALL_EVENTS: Array<{ id: NotificationEventKind; label: string }> = [
  { id: 'approval_required', label: '需要审批（远程审批）' },
  { id: 'question_required', label: '助手反问待确认' },
  { id: 'run_completed', label: '任务完成' },
  { id: 'run_failed', label: '任务失败' },
  { id: 'budget_exhausted', label: '预算触顶暂停' },
  { id: 'cron_failed', label: '定时任务异常' },
];

export function TriggersNotificationsPane({
  onToast,
}: {
  onToast: (msg: string, err?: boolean) => void;
}) {
  const [logState, setLogState] = useState<DomainState>();
  const [triggerState, setTriggerState] = useState<DomainState>();
  const [loadState, setLoadState] = useState<DomainState>();
  const [channels, setChannels] = useState<NotificationChannelView[]>([]);
  const [logs, setLogs] = useState<NotificationLogEntry[]>([]);
  const [triggers, setTriggers] = useState<InboundTriggerView[]>([]);
  const [loading, setLoading] = useState(false);
  const [localNotif, setLocalNotif] = useState<DesktopNotificationSettingsView | null>(null);
  const [savingLocalNotif, setSavingLocalNotif] = useState(false);

  // Add channel form
  const [addingChannel, setAddingChannel] = useState(false);
  const [chKind, setChKind] = useState<NotificationChannelKind>('feishu');
  const [chName, setChName] = useState('');
  const [chWebhookUrl, setChWebhookUrl] = useState('');
  const [chSecret, setChSecret] = useState('');
  const [chBotToken, setChBotToken] = useState('');
  const [chChatId, setChChatId] = useState('');
  const [chCallbackBaseUrl, setChCallbackBaseUrl] = useState('');
  const [chEvents, setChEvents] = useState<NotificationEventKind[]>([
    'approval_required',
    'question_required',
    'run_failed',
    'run_completed',
  ]);
  const [testingId, setTestingId] = useState<string | null>(null);

  // Add trigger form
  const [addingTrigger, setAddingTrigger] = useState(false);
  const [destination,setDestination] = useState('');
  const flows = useExtensionRegistry().statuses.flatMap(({view}) =>
    view.enabled && view.trusted ? (view.client.workflows ?? []).filter(f=>f.on==='trigger')
      .map(f=>({pluginId:view.id,name:f.id,moduleRevision:view.moduleRevision})) : []);
  const [trKind, setTrKind] = useState<InboundTriggerKind>('github_webhook');
  const [trName, setTrName] = useState('');
  const [trWorkspace, setTrWorkspace] = useState('');
  const [trPrompt, setTrPrompt] = useState('收到外部事件载荷，请分析变更并执行必要验证。');
  const [trGlobs, setTrGlobs] = useState('src/**/*.ts');
  const [trDebounce, setTrDebounce] = useState(2000);
  const [newTriggerSecret, setNewTriggerSecret] = useState<{ path: string; secret: string } | null>(null);
  const [copiedSecret, setCopiedSecret] = useState(false);

  const loadAll = useCallback(async () => {
    setLoading(true);
    try {
      const [cRes, lRes, tRes, nRes] = await Promise.all([
        opsApi.listChannels(),
        opsApi.listNotificationLogs(),
        opsApi.listTriggers(),
        notificationSettingsApi.get(),
      ]);
      setLoadState(cRes);
      setLogState(lRes);
      setTriggerState(tRes);
      setChannels(cRes.data);
      setLogs(lRes.data);
      setTriggers(tRes.data);
      if (nRes.source === 'live' && nRes.data) {
        setLocalNotif(nRes.data);
        setNotificationSettingsCache(nRes.data);
      }
      return { channels: cRes, triggers: tRes };
    } finally {
      setLoading(false);
    }
  }, []);

  async function toggleLocalNotif(key: keyof DesktopNotificationSettingsView) {
    if (!localNotif || savingLocalNotif) return;
    setSavingLocalNotif(true);
    try {
      const next = await notificationSettingsApi.update({ [key]: !localNotif[key] });
      setLocalNotif(next);
      setNotificationSettingsCache(next);
      onToast('通知偏好已保存');
    } catch (err) {
      onToast(err instanceof Error ? err.message : '保存通知设置失败', true);
    } finally {
      setSavingLocalNotif(false);
    }
  }

  async function handleTestLocalNotif() {
    const ok = await dispatchDesktopNotification({
      kind: 'ask_user',
      title: 'O-Agent 通知测试',
      body: '后台任务完成或需要你确认时，将通过此方式提醒。',
      force: true,
    });
    if (ok) onToast('已发送测试通知');
    else onToast('测试音效已播放（若未见系统弹窗，请允许系统/浏览器通知权限）');
  }

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  function toggleEvent(ev: NotificationEventKind) {
    setChEvents((prev) => (prev.includes(ev) ? prev.filter((x) => x !== ev) : [...prev, ev]));
  }

  async function handleSaveChannel() {
    if (!chName.trim() || chEvents.length === 0) return;
    try {
      const saved = await opsApi.saveChannel({
        name: chName.trim(),
        kind: chKind,
        enabled: true,
        events: chEvents,
        webhookUrl: chKind !== 'telegram' ? chWebhookUrl.trim() : undefined,
        secret: chKind === 'feishu' || chKind === 'webhook' ? chSecret.trim() || undefined : undefined,
        botToken: chKind === 'telegram' ? chBotToken.trim() : undefined,
        chatId: chKind === 'telegram' ? chChatId.trim() : undefined,
        callbackBaseUrl: chCallbackBaseUrl.trim() || undefined,
      });
      setAddingChannel(false);
      setChName('');
      setChWebhookUrl('');
      setChSecret('');
      setChBotToken('');
      setChChatId('');
      setChCallbackBaseUrl('');
      const { channels } = await loadAll();
      if (!channels.data.some(ch => ch.id === saved.id && ch.enabled)) throw new Error('未能确认通知渠道已启用');
      onToast('通知渠道已启用');
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), true);
    }
  }

  async function handleTestChannel(id: string) {
    setTestingId(id);
    try {
      const res = await opsApi.testChannel(id);
      if (res.ok) onToast('测试消息已成功推送至目标渠道');
      else onToast(res.error ?? '测试发送失败', true);
      await loadAll();
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), true);
    } finally {
      setTestingId(null);
    }
  }

  async function handleSaveTrigger() {
    if (!trName.trim() || (!destination && !trPrompt.trim())) return;
    try {
      const res = await opsApi.saveTrigger({
        name: trName.trim(),
        ...(destination ? { workflow:JSON.parse(destination),sessionId:extensionRuntime.activeSession()?.id } : {}),
        kind: trKind,
        enabled: true,
        workspaceDir: trWorkspace.trim() || undefined,
        promptTemplate: destination ? '后台工作流' : trPrompt.trim(),
        watchGlobs:
          trKind === 'file_watch'
            ? trGlobs
                .split(/[,，\n]/)
                .map((s) => s.trim())
                .filter(Boolean)
            : undefined,
        debounceMs: trKind === 'file_watch' ? trDebounce : undefined,
      });
      setAddingTrigger(false);
      setTrName('');
      setDestination('');
      if (res.generatedSecret && res.trigger.webhookPath) {
        setNewTriggerSecret({ path: res.trigger.webhookPath, secret: res.generatedSecret });
      }
      const { triggers } = await loadAll();
      if (!triggers.data.some(t => t.id === res.trigger.id && t.enabled)) throw new Error('未能确认触发器已启用');
      onToast('入站事件触发器已启用');
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), true);
    }
  }

  async function applyChange(request: Promise<void>) {
    try {
      await request;
      await loadAll();
    } catch (err) {
      onToast(err instanceof Error ? err.message : '操作失败', true);
    }
  }

  if (loadState?.source !== 'live') {
    return <LoadStatus label="通知渠道" state={loadState} retry={loadAll} />;
  }

  return (
    <div className="space-y-6 text-xs">
      {/* Section 0: Local Desktop & Browser Notifications + Sound */}
      {localNotif && (
        <section className="rounded-2xl border border-zinc-200/90 dark:border-zinc-800 bg-white dark:bg-[#16161a] p-4 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <Bell className="w-4 h-4 text-zinc-500" />
              <div>
                <h2 className="text-sm font-semibold text-zinc-900 dark:text-zinc-100">
                  桌面提醒与音效
                </h2>
                <p className="text-[11px] text-zinc-500">
                  窗口在后台运行时弹出系统通知，点击通知直接切回对应会话。
                </p>
              </div>
            </div>
            <button
              type="button"
              onClick={() => void handleTestLocalNotif()}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl border border-zinc-200 dark:border-zinc-700 text-zinc-700 dark:text-zinc-200 hover:bg-zinc-100 dark:hover:bg-zinc-800 transition"
            >
              <Volume2 className="w-3.5 h-3.5" />
              测试通知
            </button>
          </div>

          <div className="divide-y divide-zinc-100 dark:divide-zinc-800/80">
            {(
              [
                {
                  key: 'notifyOnTaskComplete' as const,
                  title: '任务完成通知',
                  desc: '后台任务完成、失败或暂停时提醒。',
                },
                {
                  key: 'notifyOnAskUser' as const,
                  title: '提问与审批通知',
                  desc: '触发 Ask User 反问或需要人工审批确认时立即提醒。',
                },
                {
                  key: 'notifySound' as const,
                  title: '提醒音效',
                  desc: '触发上述提醒时播放提示音。',
                },
              ]
            ).map((item) => {
              const enabled = localNotif[item.key];
              return (
                <div key={item.key} className="py-2.5 flex items-center justify-between gap-3">
                  <div className="min-w-0">
                    <div className="font-medium text-zinc-900 dark:text-zinc-100">{item.title}</div>
                    <div className="text-[11px] text-zinc-500">{item.desc}</div>
                  </div>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={enabled}
                    disabled={savingLocalNotif}
                    onClick={() => void toggleLocalNotif(item.key)}
                    className={`px-3 py-1 rounded-lg text-[11px] font-medium border transition shrink-0 disabled:opacity-40 ${
                      enabled
                        ? 'bg-zinc-900 dark:bg-zinc-100 text-white dark:text-zinc-900 border-zinc-900 dark:border-zinc-100'
                        : 'bg-white dark:bg-zinc-900 text-zinc-500 border-zinc-200 dark:border-zinc-700'
                    }`}
                  >
                    {enabled ? '已开启' : '已关闭'}
                  </button>
                </div>
              );
            })}
          </div>
        </section>
      )}

      {/* Section 1: Outbound IM Channels (Feishu / Telegram / WeCom / Webhook) */}
      <section className="space-y-3.5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <div className="flex items-center gap-2">
              <h2 className="text-sm font-semibold text-zinc-900 dark:text-zinc-100">
                通知与远程审批
              </h2>
            </div>
            <p className="text-zinc-500 mt-0.5">
              任务完成、异常或需确认时自动推送消息。
            </p>
          </div>
          <div className="flex items-center gap-2">
            <button data-oa-tip="" aria-label="刷新通知与触发器"
              type="button"
              onClick={() => void loadAll()}
              className="p-2 rounded-xl border border-zinc-200 dark:border-zinc-800 text-zinc-500"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
            </button>
            <button
              type="button"
              onClick={() => setAddingChannel(true)}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-zinc-900 dark:bg-zinc-100 text-white dark:text-zinc-900 font-medium"
            >
              <Plus className="w-3.5 h-3.5" />
              添加通知渠道
            </button>
          </div>
        </div>

        {addingChannel && (
          <div className="rounded-2xl border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-[#16161a] p-5 space-y-3.5">
            <div className="flex items-center justify-between">
              <span className="font-semibold text-sm">新增通知与远程审批渠道</span>
              <button data-oa-tip="" aria-label="取消添加渠道" type="button" onClick={() => setAddingChannel(false)} className="text-zinc-400">
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
              {(['feishu', 'telegram', 'wecom', 'webhook'] as const).map((k) => (
                <button
                  key={k}
                  type="button"
                  onClick={() => setChKind(k)}
                  className={`px-3 py-2 rounded-xl border text-left font-medium transition ${
                    chKind === k
                      ? 'border-zinc-900 dark:border-zinc-100 bg-zinc-900 dark:bg-zinc-100 text-white dark:text-zinc-900'
                      : 'border-zinc-200 dark:border-zinc-800 text-zinc-600 dark:text-zinc-400'
                  }`}
                >
                  {CHANNEL_META[k].label}
                </button>
              ))}
            </div>

            <p className="text-[11px] text-zinc-500">{CHANNEL_META[chKind].hint}</p>

            <div className="grid sm:grid-cols-2 gap-3">
              <input
                value={chName}
                onChange={(e) => setChName(e.target.value)}
                placeholder="渠道名称（如：飞书值守群 / 个人 TG）"
                className="rounded-xl border border-zinc-200 dark:border-zinc-700 bg-transparent px-3 py-2"
              />
              {chKind === 'telegram' ? (
                <input
                  value={chChatId}
                  onChange={(e) => setChChatId(e.target.value)}
                  placeholder="Telegram Chat ID（如 618290123）"
                  className="rounded-xl border border-zinc-200 dark:border-zinc-700 bg-transparent px-3 py-2 font-mono"
                />
              ) : (
                <input
                  value={chWebhookUrl}
                  onChange={(e) => setChWebhookUrl(e.target.value)}
                  placeholder={
                    chKind === 'feishu'
                      ? 'https://open.feishu.cn/open-apis/bot/v2/hook/...'
                      : chKind === 'wecom'
                        ? 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=...'
                        : 'https://hooks.example.com/o-agent'
                  }
                  className="rounded-xl border border-zinc-200 dark:border-zinc-700 bg-transparent px-3 py-2 font-mono"
                />
              )}
            </div>

            {chKind === 'telegram' && (
              <input
                type="password"
                value={chBotToken}
                onChange={(e) => setChBotToken(e.target.value)}
                placeholder="Telegram Bot Token（将加密写入 SecretVault）"
                className="w-full rounded-xl border border-zinc-200 dark:border-zinc-700 bg-transparent px-3 py-2 font-mono"
              />
            )}

            {(chKind === 'feishu' || chKind === 'webhook') && (
              <input
                type="password"
                value={chSecret}
                onChange={(e) => setChSecret(e.target.value)}
                placeholder={
                  chKind === 'webhook'
                    ? '必填 HMAC-SHA256 签名密钥（将加密入库）'
                    : '可选 HMAC 加签密钥（推荐配置，将加密入库）'
                }
                className="w-full rounded-xl border border-zinc-200 dark:border-zinc-700 bg-transparent px-3 py-2 font-mono"
              />
            )}

            <input
              value={chCallbackBaseUrl}
              onChange={(e) => setChCallbackBaseUrl(e.target.value)}
              placeholder="可选：公网远程审批回调站点源（如 https://agent.example.com，留空使用服务端默认配置）"
              className="w-full rounded-xl border border-zinc-200 dark:border-zinc-700 bg-transparent px-3 py-2 font-mono"
            />

            <div className="space-y-1.5">
              <div className="text-[11px] font-medium text-zinc-500">订阅事件</div>
              <div className="flex flex-wrap gap-2">
                {ALL_EVENTS.map((ev) => {
                  const checked = chEvents.includes(ev.id);
                  return (
                    <button
                      key={ev.id}
                      type="button"
                      onClick={() => toggleEvent(ev.id)}
                      className={`px-2.5 py-1 rounded-lg border text-[11px] transition ${
                        checked
                          ? 'border-zinc-900 dark:border-zinc-100 bg-zinc-900 dark:bg-zinc-100 text-white dark:text-zinc-900 font-medium'
                          : 'border-zinc-200 dark:border-zinc-700 text-zinc-500'
                      }`}
                    >
                      {ev.label}
                    </button>
                  );
                })}
              </div>
            </div>

            <div className="flex justify-end">
              <button
                type="button"
                disabled={
                  !chName.trim() ||
                  chEvents.length === 0 ||
                  (chKind === 'telegram'
                    ? !chBotToken.trim() || !chChatId.trim()
                    : !chWebhookUrl.trim() || (chKind === 'webhook' && !chSecret.trim()))
                }
                onClick={() => void handleSaveChannel()}
                className="px-4 py-2 rounded-xl bg-zinc-900 hover:bg-zinc-800 dark:bg-zinc-100 dark:hover:bg-zinc-200 text-white dark:text-zinc-900 font-medium disabled:opacity-40"
              >
                保存渠道
              </button>
            </div>
          </div>
        )}

        <div className="grid sm:grid-cols-2 gap-3">
          {channels.map((ch) => (
            <div
              key={ch.id}
              className="rounded-2xl border border-zinc-200/90 dark:border-zinc-800 bg-white dark:bg-[#16161a] p-4 space-y-2.5"
            >
              <div className="flex items-start justify-between gap-2">
                <div className="space-y-1 min-w-0">
                  <div className="flex items-center gap-2">
                    <MessageCircle className="w-4 h-4 text-zinc-500 shrink-0" />
                    <span className="font-semibold text-sm text-zinc-900 dark:text-zinc-100 truncate">{ch.name}</span>
                    <span className={`text-[10px] px-2 py-0.5 rounded-full font-medium shrink-0 ${CHANNEL_META[ch.kind].badge}`}>
                      {CHANNEL_META[ch.kind].label}
                    </span>
                  </div>
                  <div className="font-mono text-[11px] text-zinc-400 truncate">{ch.targetSummary}</div>
                </div>
                <div className="flex items-center gap-1 shrink-0">
                  <button
                    type="button"
                    onClick={() => void applyChange(opsApi.toggleChannel(ch.id, !ch.enabled))}
                    className={`px-2 py-0.5 rounded-full text-[10px] font-medium ${
                      ch.enabled
                        ? 'bg-emerald-500/12 text-emerald-700 dark:text-emerald-300'
                        : 'bg-zinc-100 dark:bg-zinc-800 text-zinc-500'
                    }`}
                  >
                    {ch.enabled ? '已启用' : '已停用'}
                  </button>
                  <button data-oa-tip="" aria-label="删除通知渠道"
                    type="button"
                    onClick={() => void applyChange(opsApi.deleteChannel(ch.id))}
                    className="p-1 rounded text-zinc-400 hover:text-rose-500"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                  </button>
                </div>
              </div>

              <div className="flex flex-wrap gap-1">
                {ch.events.map((ev) => (
                  <span key={ev} className="px-1.5 py-0.5 rounded bg-zinc-100 dark:bg-zinc-800 text-[10px] text-zinc-600 dark:text-zinc-300">
                    {ALL_EVENTS.find((e) => e.id === ev)?.label ?? ev}
                  </span>
                ))}
              </div>

              <div className="pt-2 border-t border-zinc-100 dark:border-zinc-800/80 flex items-center justify-between gap-2">
                <span className="text-[10px] text-zinc-400">
                  {ch.lastError
                    ? `上次异常: ${ch.lastError}`
                    : ch.lastSentAt
                      ? `最近推送: ${new Date(ch.lastSentAt).toLocaleString()}`
                      : '尚未发送测试'}
                </span>
                <button
                  type="button"
                  disabled={testingId === ch.id}
                  onClick={() => void handleTestChannel(ch.id)}
                  className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg border border-zinc-200 dark:border-zinc-700 text-zinc-700 dark:text-zinc-200 hover:bg-zinc-100 dark:hover:bg-zinc-800 font-medium disabled:opacity-40"
                >
                  <Send className="w-3 h-3" />
                  {testingId === ch.id ? '推送中...' : '测试推送'}
                </button>
              </div>
            </div>
          ))}
        </div>

        <LoadStatus label="推送记录" state={logState} retry={loadAll} />
        {logs.length > 0 && (
          <div className="rounded-xl border border-zinc-200/80 dark:border-zinc-800 bg-white dark:bg-[#16161a] p-3.5 space-y-2">
            <div className="font-semibold text-zinc-700 dark:text-zinc-200">最近推送记录 ({logs.length})</div>
            <div className="divide-y divide-zinc-100 dark:divide-zinc-800/80">
              {logs.slice(0, 6).map((l) => (
                <div key={l.id} className="py-1.5 flex items-center justify-between gap-3 text-[11px]">
                  <span className="truncate text-zinc-700 dark:text-zinc-300">
                    <span className="font-medium">{l.channelName}</span> | {l.summary}
                  </span>
                  <span
                    className={`shrink-0 px-1.5 py-0.5 rounded text-[10px] font-medium ${
                      l.status === 'sent'
                        ? 'bg-emerald-500/12 text-emerald-700 dark:text-emerald-300'
                        : 'bg-rose-500/12 text-rose-600 dark:text-rose-300'
                    }`}
                  >
                    {l.status === 'sent' ? '已送达' : '失败'}
                  </span>
                </div>
              ))}
            </div>
          </div>
        )}
      </section>

      <LoadStatus label="入站触发器" state={triggerState} retry={loadAll} />
      <section className="space-y-3.5 pt-2 border-t border-zinc-200/80 dark:border-zinc-800">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="text-sm font-semibold text-zinc-900 dark:text-zinc-100">
              入站触发器
            </h2>
            <p className="text-zinc-500 mt-0.5">
              通过 Webhook 或文件监听自动触发 Agent。
            </p>
          </div>
          <button
            type="button"
            onClick={() => setAddingTrigger(true)}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-zinc-900 dark:bg-zinc-100 text-white dark:text-zinc-900 font-medium"
          >
            <Plus className="w-3.5 h-3.5" />
            新建触发器
          </button>
        </div>

        {newTriggerSecret && (
          <div className="rounded-xl border border-emerald-300 dark:border-emerald-800 bg-emerald-50/70 dark:bg-emerald-950/25 p-4 space-y-2">
            <div className="flex items-center justify-between">
              <span className="font-semibold text-emerald-900 dark:text-emerald-200">
                请立即保存 Webhook HMAC 签名密钥（仅显示这一次）
              </span>
              <button data-oa-tip="" aria-label="关闭密钥提示" type="button" onClick={() => setNewTriggerSecret(null)} className="text-zinc-400">
                <X className="w-4 h-4" />
              </button>
            </div>
            <div className="font-mono text-[11px] text-emerald-800 dark:text-emerald-300">
              端点路径: POST {newTriggerSecret.path}
            </div>
            <div className="flex items-center gap-2">
              <code className="flex-1 rounded-lg bg-white dark:bg-zinc-900 border border-emerald-200 dark:border-emerald-800 px-3 py-1.5 font-mono text-[11px] break-all">
                {newTriggerSecret.secret}
              </code>
              <button
                type="button"
                onClick={() => {
                  void copyTextToClipboard(newTriggerSecret.secret).then((ok) => {
                    if (!ok) return;
                    setCopiedSecret(true);
                    setTimeout(() => setCopiedSecret(false), 1800);
                  });
                }}
                className="inline-flex items-center gap-1 px-3 py-1.5 rounded-lg bg-emerald-700 text-white font-medium shrink-0"
              >
                {copiedSecret ? <Check className="w-3.5 h-3.5" /> : <Copy className="w-3.5 h-3.5" />}
                {copiedSecret ? '已复制' : '复制密钥'}
              </button>
            </div>
          </div>
        )}

        {addingTrigger && (
          <div className="rounded-2xl border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-[#16161a] p-5 space-y-3">
            <div className="flex items-center justify-between">
              <span className="font-semibold text-sm">新建入站触发器</span>
              <button data-oa-tip="" aria-label="取消添加触发器" type="button" onClick={() => setAddingTrigger(false)} className="text-zinc-400">
                <X className="w-4 h-4" />
              </button>
            </div>
            <div className="grid sm:grid-cols-3 gap-3">
              <select
                value={trKind}
                onChange={(e) => setTrKind(e.target.value as InboundTriggerKind)}
                className="rounded-xl border border-zinc-200 dark:border-zinc-700 bg-white dark:bg-zinc-900 px-3 py-2"
              >
                <option value="github_webhook">GitHub Webhook (HMAC)</option>
                <option value="webhook">通用签名 Webhook</option>
                <option value="file_watch">工作区文件监听</option>
              </select>
              <input
                value={trName}
                onChange={(e) => setTrName(e.target.value)}
                placeholder="触发器名称"
                className="rounded-xl border border-zinc-200 dark:border-zinc-700 bg-transparent px-3 py-2"
              />
              <input
                value={trWorkspace}
                onChange={(e) => setTrWorkspace(e.target.value)}
                placeholder="目标工作区路径（可选）"
                className="rounded-xl border border-zinc-200 dark:border-zinc-700 bg-transparent px-3 py-2 font-mono"
              />
            </div>
            <select aria-label="执行目标" value={destination} onChange={e=>setDestination(e.target.value)}
              className="w-full rounded-xl border bg-transparent p-2">
              <option value="">启动 Agent 执行提示词</option>
              {flows.map(f=><option key={JSON.stringify(f)} value={JSON.stringify(f)}>当前会话的后台流程 {f.pluginId} / {f.name}</option>)}
            </select>
            {trKind === 'file_watch' && (
              <div className="grid sm:grid-cols-2 gap-3">
                <input
                  value={trGlobs}
                  onChange={(e) => setTrGlobs(e.target.value)}
                  placeholder="监听 Glob（逗号分隔，如 src/**/*.ts）"
                  className="rounded-xl border border-zinc-200 dark:border-zinc-700 bg-transparent px-3 py-2 font-mono"
                />
                <input
                  type="number"
                  min={500}
                  max={60000}
                  value={trDebounce}
                  onChange={(e) => setTrDebounce(Number(e.target.value))}
                  placeholder="防抖毫秒（>=500）"
                  className="rounded-xl border border-zinc-200 dark:border-zinc-700 bg-transparent px-3 py-2 font-mono"
                />
              </div>
            )}
            {destination ? <p className="text-xs text-zinc-500">事件交给已授权的后台工作流。请先选择本机会话，工作区留空时使用会话目录。</p> : <textarea
              value={trPrompt}
              onChange={(e) => setTrPrompt(e.target.value)}
              rows={3}
              placeholder="触发后交给 Agent 的任务模板（外部载荷会以不可信数据边界附加）"
              className="w-full rounded-xl border border-zinc-200 dark:border-zinc-700 bg-transparent p-3"
            />}
            <div className="flex justify-end">
              <button
                type="button"
                disabled={!trName.trim() || (!destination && !trPrompt.trim())}
                onClick={() => void handleSaveTrigger()}
                className="px-4 py-2 rounded-xl bg-zinc-900 hover:bg-zinc-800 dark:bg-zinc-100 dark:hover:bg-zinc-200 text-white dark:text-zinc-900 font-medium disabled:opacity-40"
              >
                创建触发器
              </button>
            </div>
          </div>
        )}

        <div className="space-y-2.5">
          {triggers.map((t) => (
            <div
              key={t.id}
              className="rounded-2xl border border-zinc-200/90 dark:border-zinc-800 bg-white dark:bg-[#16161a] p-4 flex flex-wrap items-start justify-between gap-3"
            >
              <div className="space-y-1 min-w-0 flex-1">
                <div className="flex items-center gap-2">
                  {t.kind === 'file_watch' ? (
                    <FileSearch className="w-4 h-4 text-zinc-500 shrink-0" />
                  ) : (
                    <Webhook className="w-4 h-4 text-zinc-500 shrink-0" />
                  )}
                  <span className="font-semibold text-sm text-zinc-900 dark:text-zinc-100">{t.name}</span>
                  <span className="text-[10px] font-mono px-2 py-0.5 rounded bg-zinc-100 dark:bg-zinc-800 text-zinc-600 dark:text-zinc-300">
                    {t.kind}
                  </span>
                  <span className="text-[10px] text-zinc-400 tabular-nums">已触发 {t.triggerCount} 次</span>
                </div>
                {t.webhookPath && (
                  <div className="font-mono text-[11px] text-zinc-600 dark:text-zinc-300">
                    POST {t.webhookPath} (HMAC-SHA256)
                  </div>
                )}
                {t.watchGlobs && t.watchGlobs.length > 0 && (
                  <div className="font-mono text-[11px] text-zinc-500">
                    监听: {t.watchGlobs.join(', ')} (防抖 {t.debounceMs ?? 2000}ms)
                  </div>
                )}
                <p className="text-zinc-600 dark:text-zinc-300">{t.workflow ? t.workflow.pluginId + ' / ' + t.workflow.name : t.promptTemplate}</p>
              </div>
              <div className="flex items-center gap-1.5 shrink-0">
                <button
                  type="button"
                  onClick={() => void applyChange(opsApi.toggleTrigger(t.id, !t.enabled))}
                  className={`px-2.5 py-1 rounded-full text-[10px] font-medium ${
                    t.enabled
                      ? 'bg-emerald-500/12 text-emerald-700 dark:text-emerald-300'
                      : 'bg-zinc-100 dark:bg-zinc-800 text-zinc-500'
                  }`}
                >
                  {t.enabled ? '监听中' : '已暂停'}
                </button>
                <button data-oa-tip="" aria-label="删除触发器"
                  type="button"
                  onClick={() => void applyChange(opsApi.deleteTrigger(t.id))}
                  className="p-1.5 rounded text-zinc-400 hover:text-rose-500"
                >
                  <Trash2 className="w-3.5 h-3.5" />
                </button>
              </div>
            </div>
          ))}
        </div>
      </section>
    </div>
  );
}
