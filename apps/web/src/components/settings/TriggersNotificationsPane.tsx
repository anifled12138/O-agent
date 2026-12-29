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
  Sparkles,
  Trash2,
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
import { opsApi, type DataSourceKind } from '../../services/platformApi';
import { copyTextToClipboard } from '../../utils/clipboard';

const CHANNEL_META: Record<NotificationChannelKind, { label: string; badge: string; hint: string }> = {
  feishu: {
    label: '飞书机器人',
    badge: 'bg-sky-500/12 text-sky-700 dark:text-sky-300',
    hint: '支持飞书群自定义机器人 Webhook 与 HMAC-SHA256 加签密钥，推送带状态色与审批按钮的交互卡片；反向发任务可配置下方 Webhook 触发器（支持飞书 url_verification 与 event_id 防重放）。',
  },
  telegram: {
    label: 'Telegram Bot',
    badge: 'bg-indigo-500/12 text-indigo-700 dark:text-indigo-300',
    hint: '填写 @BotFather 签发的 Bot Token 与 Chat ID，支持移动端即时提醒与一次性审批链接；反向指令可在下方 Webhook 触发器配置 X-Telegram-Bot-Api-Secret-Token 验签。',
  },
  wecom: {
    label: '企业微信 / 微信推送',
    badge: 'bg-emerald-500/12 text-emerald-700 dark:text-emerald-300',
    hint: '支持企业微信群机器人 Webhook 或兼容微信推送网关，稳定无风控；反向 Webhook 使用 X-OAgent-Signature 验签与防重放。',
  },
  webhook: {
    label: '通用 Webhook',
    badge: 'bg-zinc-200/80 dark:bg-zinc-800 text-zinc-700 dark:text-zinc-300',
    hint: '向自建接口发送带 X-OAgent-Signature 签名的标准 JSON 事件载荷。',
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
  contractMock,
  onToggleContractMock,
  onToast,
}: {
  contractMock: boolean;
  onToggleContractMock: () => void;
  onToast: (msg: string, err?: boolean) => void;
}) {
  const [source, setSource] = useState<DataSourceKind>('unavailable');
  const [channels, setChannels] = useState<NotificationChannelView[]>([]);
  const [logs, setLogs] = useState<NotificationLogEntry[]>([]);
  const [triggers, setTriggers] = useState<InboundTriggerView[]>([]);
  const [loading, setLoading] = useState(false);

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
      const [cRes, lRes, tRes] = await Promise.all([
        opsApi.listChannels(),
        opsApi.listNotificationLogs(),
        opsApi.listTriggers(),
      ]);
      setSource(cRes.source);
      setChannels(cRes.data);
      setLogs(lRes.data);
      setTriggers(tRes.data);
    } finally {
      setLoading(false);
    }
  }, [contractMock]);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  function toggleEvent(ev: NotificationEventKind) {
    setChEvents((prev) => (prev.includes(ev) ? prev.filter((x) => x !== ev) : [...prev, ev]));
  }

  async function handleSaveChannel() {
    if (!chName.trim() || chEvents.length === 0) return;
    try {
      await opsApi.saveChannel({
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
      onToast('已加密保存通知渠道');
      await loadAll();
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
    if (!trName.trim() || !trPrompt.trim()) return;
    try {
      const res = await opsApi.saveTrigger({
        name: trName.trim(),
        kind: trKind,
        enabled: true,
        workspaceDir: trWorkspace.trim() || undefined,
        promptTemplate: trPrompt.trim(),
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
      if (res.generatedSecret && res.trigger.webhookPath) {
        setNewTriggerSecret({ path: res.trigger.webhookPath, secret: res.generatedSecret });
      }
      onToast('已创建入站事件触发器');
      await loadAll();
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), true);
    }
  }

  if (source === 'unavailable') {
    return (
      <div className="rounded-2xl border border-dashed border-zinc-200 dark:border-zinc-800 p-10 text-center space-y-3">
        <Bell className="w-8 h-8 text-zinc-300 dark:text-zinc-700 mx-auto" />
        <div className="text-sm font-medium text-zinc-700 dark:text-zinc-200">
          无人值守触发器与 IM 通知服务尚未挂载
        </div>
        <p className="text-xs text-zinc-500 max-w-md mx-auto leading-relaxed">
          等待 Track 10B 后端合入后自动激活飞书 / Telegram / 企业微信远程审批通知与入站 Webhook 触发器；可先开启契约预览体验界面。
        </p>
        <button
          type="button"
          onClick={onToggleContractMock}
          className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-zinc-900 dark:bg-zinc-100 text-white dark:text-zinc-900 text-xs font-medium"
        >
          <Sparkles className="w-3.5 h-3.5" />
          开启契约预览
        </button>
      </div>
    );
  }

  return (
    <div className="space-y-6 text-xs">
      {/* Section 1: Outbound IM Channels (Feishu / Telegram / WeCom / Webhook) */}
      <section className="space-y-3.5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <div className="flex items-center gap-2">
              <h2 className="text-sm font-semibold text-zinc-900 dark:text-zinc-100">
                IM 通知与远程审批渠道（飞书 / Telegram / 企业微信）
              </h2>
              {source === 'contract_preview' && (
                <span className="text-[10px] px-2 py-0.5 rounded-full bg-amber-500/15 text-amber-700 dark:text-amber-300 font-medium">
                  契约预览
                </span>
              )}
            </div>
            <p className="text-zinc-500 mt-0.5">
              无人值守任务完成、异常或触发高危操作审批时，自动推送摘要卡片与 15 分钟一次性签名审批链接。
            </p>
          </div>
          <div className="flex items-center gap-2">
            <button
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
              <button type="button" onClick={() => setAddingChannel(false)} className="text-zinc-400">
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
                      ? 'border-indigo-500 bg-indigo-50/70 dark:bg-indigo-950/30 text-indigo-700 dark:text-indigo-200'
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
                className="px-4 py-2 rounded-xl bg-indigo-600 hover:bg-indigo-500 text-white font-medium disabled:opacity-40"
              >
                加密保存渠道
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
                    <MessageCircle className="w-4 h-4 text-indigo-500 shrink-0" />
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
                    onClick={() => void opsApi.toggleChannel(ch.id, !ch.enabled).then(() => loadAll())}
                    className={`px-2 py-0.5 rounded-full text-[10px] font-medium ${
                      ch.enabled
                        ? 'bg-emerald-500/12 text-emerald-700 dark:text-emerald-300'
                        : 'bg-zinc-100 dark:bg-zinc-800 text-zinc-500'
                    }`}
                  >
                    {ch.enabled ? '已启用' : '已停用'}
                  </button>
                  <button
                    type="button"
                    onClick={() => void opsApi.deleteChannel(ch.id).then(() => loadAll())}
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

      {/* Section 2: Inbound Webhooks & Workspace File Watchers */}
      <section className="space-y-3.5 pt-2 border-t border-zinc-200/80 dark:border-zinc-800">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="text-sm font-semibold text-zinc-900 dark:text-zinc-100">
              入站事件触发器（Webhook / GitHub / 文件监听）
            </h2>
            <p className="text-zinc-500 mt-0.5">
              通过 HMAC-SHA256 签名校验与 5 分钟防重放窗口，让 GitHub 事件、外部流水线或工作区文件变更自动唤醒 Agent。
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
              <button type="button" onClick={() => setNewTriggerSecret(null)} className="text-zinc-400">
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
              <button type="button" onClick={() => setAddingTrigger(false)} className="text-zinc-400">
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
            <textarea
              value={trPrompt}
              onChange={(e) => setTrPrompt(e.target.value)}
              rows={3}
              placeholder="触发后交给 Agent 的任务模板（外部载荷会以不可信数据边界附加）"
              className="w-full rounded-xl border border-zinc-200 dark:border-zinc-700 bg-transparent p-3"
            />
            <div className="flex justify-end">
              <button
                type="button"
                disabled={!trName.trim() || !trPrompt.trim()}
                onClick={() => void handleSaveTrigger()}
                className="px-4 py-2 rounded-xl bg-indigo-600 hover:bg-indigo-500 text-white font-medium disabled:opacity-40"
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
                    <FileSearch className="w-4 h-4 text-amber-500 shrink-0" />
                  ) : (
                    <Webhook className="w-4 h-4 text-indigo-500 shrink-0" />
                  )}
                  <span className="font-semibold text-sm text-zinc-900 dark:text-zinc-100">{t.name}</span>
                  <span className="text-[10px] font-mono px-2 py-0.5 rounded bg-zinc-100 dark:bg-zinc-800 text-zinc-600 dark:text-zinc-300">
                    {t.kind}
                  </span>
                  <span className="text-[10px] text-zinc-400 tabular-nums">已触发 {t.triggerCount} 次</span>
                </div>
                {t.webhookPath && (
                  <div className="font-mono text-[11px] text-indigo-600 dark:text-indigo-400">
                    POST {t.webhookPath} (HMAC-SHA256)
                  </div>
                )}
                {t.watchGlobs && t.watchGlobs.length > 0 && (
                  <div className="font-mono text-[11px] text-zinc-500">
                    监听: {t.watchGlobs.join(', ')} (防抖 {t.debounceMs ?? 2000}ms)
                  </div>
                )}
                <p className="text-zinc-600 dark:text-zinc-300">{t.promptTemplate}</p>
              </div>
              <div className="flex items-center gap-1.5 shrink-0">
                <button
                  type="button"
                  onClick={() => void opsApi.toggleTrigger(t.id, !t.enabled).then(() => loadAll())}
                  className={`px-2.5 py-1 rounded-full text-[10px] font-medium ${
                    t.enabled
                      ? 'bg-emerald-500/12 text-emerald-700 dark:text-emerald-300'
                      : 'bg-zinc-100 dark:bg-zinc-800 text-zinc-500'
                  }`}
                >
                  {t.enabled ? '监听中' : '已暂停'}
                </button>
                <button
                  type="button"
                  onClick={() => void opsApi.deleteTrigger(t.id).then(() => loadAll())}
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
