import { LoadStatus } from '../LoadStatus';
import { HeartbeatPanel } from './HeartbeatPanel';
import { PromisesPanel } from './PromisesPanel';
import { getDomain, type DomainResult } from '../../services/httpClient';
import { useEffect, useState } from 'react';
import {
  Clock,
  Play,
  Plus,
  Trash2,
  MessageSquare,
  CheckCircle2,
  AlertCircle,
  Loader2,
  X,
} from 'lucide-react';
import { apiFetch, type ScheduledJob } from '../../api';
import { describeCronExpression } from '../../utils/cronPreview';

const CRON_PRESETS = [
  { label: '每 15 分钟', expr: '*/15 * * * *' },
  { label: '每小时', expr: '@hourly' },
  { label: '每天早 8 点', expr: '0 8 * * *' },
  { label: '每天零点', expr: '@daily' },
  { label: '工作日早 9 点', expr: '0 9 * * MON-FRI' },
  { label: '每周一早 9 点', expr: '0 9 * * MON' },
];

export function AutomationsPane({
  onOpenSession,
  onToast,
}: {
  onOpenSession: (sessionId: string) => void;
  onToast: (msg: string, err?: boolean) => void;
}) {
  return (
    <div className="space-y-5">
      <HeartbeatPanel onToast={onToast} />
      <PromisesPanel />
      <CronSchedules onOpenSession={onOpenSession} onToast={onToast} />
    </div>
  );
}

function CronSchedules({ onOpenSession, onToast }: Parameters<typeof AutomationsPane>[0]) {
  const [result, setResult] = useState<DomainResult<{ jobs: ScheduledJob[] } | null>>();
  const jobs = result?.data?.jobs ?? [];
  const [creating, setCreating] = useState(false);
  const [name, setName] = useState('');
  const [cron, setCron] = useState('0 8 * * *');
  const preview = describeCronExpression(cron);
  const [prompt, setPrompt] = useState('');
  const [busyId, setBusyId] = useState<string | null>(null);

  async function loadJobs() {
    const next = await getDomain<{ jobs: ScheduledJob[] }>('/api/v2/automations');
    setResult(next);
    return next.data?.jobs;
  }

  useEffect(() => {
    void loadJobs();
  }, []);

  async function handleCreate() {
    if (!preview.valid || busyId !== null) return;
    if (!name.trim() || !prompt.trim()) {
      onToast('请填写任务名称和执行指令', true);
      return;
    }
    setBusyId('create');
    try {
      const { job } = await apiFetch<{ job: ScheduledJob }>('/api/v2/automations', {
        method: 'POST',
        body: JSON.stringify({
          name: name.trim(),
          cronExpression: cron.trim(),
          prompt: prompt.trim(),
          enabled: true,
        }),
      });
      const saved = (await loadJobs())?.find(item => item.id === job.id);
      if (!saved?.enabled || saved.cronExpression !== cron.trim() ||
          saved.name !== name.trim() || saved.prompt !== prompt.trim()) {
        throw new Error('未能确认定时任务已按配置启用，请刷新列表核对');
      }
      setCreating(false);
      setName('');
      setPrompt('');
      onToast('已创建定时自动化任务');
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), true);
    } finally {
      setBusyId(null);
    }
  }

  async function handleToggle(job: ScheduledJob) {
    setBusyId(job.id);
    try {
      await apiFetch(`/api/v2/automations/${job.id}`, {
        method: 'PATCH',
        body: JSON.stringify({ enabled: !job.enabled }),
      });
      const saved = (await loadJobs())?.find(item => item.id === job.id);
      if (saved?.enabled !== !job.enabled) throw new Error('未能确认定时任务的启用状态');
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), true);
    } finally {
      setBusyId(null);
    }
  }

  async function handleRunNow(job: ScheduledJob) {
    setBusyId(job.id);
    try {
      const res = await apiFetch<{ job: ScheduledJob }>(`/api/v2/automations/${job.id}/run-now`, {
        method: 'POST',
      });
      const current = (await loadJobs())?.find(item => item.id === job.id);
      if (!current || current.runCount <= job.runCount || current.lastStatus !== 'ok') {
        throw new Error(`定时任务试跑未确认成功 (${current?.lastStatus ?? '无法读取状态'})`);
      }
      onToast(`定时任务「${res.job.name}」已完成试跑`);
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), true);
      await loadJobs();
    } finally {
      setBusyId(null);
    }
  }

  async function handleDelete(job: ScheduledJob) {
    setBusyId(job.id);
    try {
      await apiFetch(`/api/v2/automations/${job.id}`, { method: 'DELETE' });
      const current = await loadJobs();
      if (!current || current.some(item => item.id === job.id)) throw new Error('未能确认定时任务已删除');
      onToast(`已删除定时任务「${job.name}」`);
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), true);
    } finally {
      setBusyId(null);
    }
  }

  return (
    <section aria-label="定时任务" className="rounded-2xl border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 p-6 space-y-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 className="text-sm font-semibold text-zinc-900 dark:text-zinc-100">定时任务</h2>
          <p className="text-xs text-zinc-500 dark:text-zinc-400 mt-0.5">
            按 Cron 表达式定时自动执行任务。
          </p>
        </div>
        <button
          type="button"
          onClick={() => setCreating((v) => !v)}
          className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-zinc-900 dark:bg-zinc-100 text-white dark:text-zinc-900 text-xs font-medium hover:opacity-90 transition"
        >
          <Plus className="w-3.5 h-3.5" />
          新建定时任务
        </button>
      </div>

      {creating && (
        <form
          onSubmit={event => { event.preventDefault(); void handleCreate(); }}
          className="rounded-xl border border-zinc-200 dark:border-zinc-800 bg-zinc-50 dark:bg-zinc-950 p-4 space-y-3 text-xs"
        >
          <div className="flex items-center justify-between">
            <span className="font-medium text-zinc-800 dark:text-zinc-200">配置定时任务</span>
            <button data-oa-tip="" aria-label="取消创建自动化" type="button" onClick={() => setCreating(false)} className="text-zinc-400 hover:text-zinc-700">
              <X className="w-4 h-4" />
            </button>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label htmlFor="cron-name" className="block text-zinc-500 mb-1">任务名称</label>
              <input
                id="cron-name"
                required
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="例如：每日 AI 论文早报"
                className="w-full rounded-xl border border-zinc-200 dark:border-zinc-700 bg-white dark:bg-zinc-900 px-3 py-2"
              />
            </div>
            <div>
              <label htmlFor="cron-expression" className="block text-zinc-500 mb-1">Cron 表达式（5 段或 @daily / @weekly 等快捷宏）</label>
              <input
                id="cron-expression"
                aria-invalid={!preview.valid}
                aria-describedby="cron-preview"
                value={cron}
                onChange={(e) => setCron(e.target.value)}
                placeholder="0 8 * * * 或 @daily / @weekly"
                className="w-full rounded-xl border border-zinc-200 dark:border-zinc-700 bg-white dark:bg-zinc-900 px-3 py-2 font-mono"
              />
              <p id="cron-preview" data-testid="cron-preview" aria-live="polite" className="mt-1.5 text-zinc-600 dark:text-zinc-400">
                {preview.valid ? `执行周期：${preview.summary}` : (
                  <span data-testid="cron-error" className="flex items-center gap-1 font-medium text-zinc-900 dark:text-zinc-100">
                    <AlertCircle className="size-3.5 shrink-0" />{preview.error}
                  </span>
                )}
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            {CRON_PRESETS.map((p) => (
              <button
                key={p.expr}
                aria-pressed={cron === p.expr}
                type="button"
                onClick={() => setCron(p.expr)}
                className={`px-2 py-0.5 rounded-lg border text-[11px] transition ${
                  cron === p.expr
                    ? 'border-zinc-900 bg-zinc-900 text-white dark:border-zinc-100 dark:bg-zinc-100 dark:text-zinc-900'
                    : 'border-zinc-200 dark:border-zinc-800 text-zinc-500 hover:text-zinc-800 dark:hover:text-zinc-200'
                }`}
              >
                {p.label}
              </button>
            ))}
          </div>

          <div>
            <label htmlFor="cron-prompt" className="block text-zinc-500 mb-1">触发时发给助手的指令</label>
            <textarea
              id="cron-prompt"
              required
              value={prompt}
              onChange={(e) => setPrompt(e.target.value)}
              rows={3}
              placeholder="例如：用 web_search 检索近 24 小时关于 Agent Harness 的重要进展，整理成 5 条要点摘要。"
              className="w-full rounded-xl border border-zinc-200 dark:border-zinc-700 bg-white dark:bg-zinc-900 p-2.5"
            />
          </div>

          <div className="flex justify-end gap-2">
            <button
              type="button"
              onClick={() => setCreating(false)}
              className="px-3 py-1.5 rounded-xl text-zinc-500"
            >
              取消
            </button>
            <button
              type="submit"
              disabled={busyId !== null || !preview.valid}
              className="px-4 py-1.5 rounded-xl bg-zinc-900 hover:bg-zinc-800 dark:bg-zinc-100 dark:hover:bg-zinc-200 text-white dark:text-zinc-900 font-medium disabled:opacity-40"
            >
              保存并启用
            </button>
          </div>
        </form>
      )}

      {result?.source !== 'live' ? (
        <LoadStatus label="定时任务" state={result} retry={loadJobs} />
      ) : jobs.length === 0 ? (
        <div className="text-xs text-zinc-400 text-center py-10 rounded-xl border border-dashed border-zinc-200 dark:border-zinc-800">
          暂无定时自动化任务。点右上角「新建定时任务」即可在云端或本机定期自动运行。
        </div>
      ) : (
        <div className="space-y-2.5">
          {jobs.map((job) => {
            const schedule = describeCronExpression(job.cronExpression);
            const isBusy = busyId === job.id || job.lastStatus === 'running';
            return (
              <div
                key={job.id}
                className="rounded-xl border border-zinc-200 dark:border-zinc-800 bg-zinc-50/70 dark:bg-zinc-950 p-4 space-y-2 text-xs"
              >
                <div className="flex items-start justify-between gap-3">
                  <div className="min-w-0 space-y-1">
                    <div className="flex items-center gap-2 flex-wrap">
                      <Clock className="w-3.5 h-3.5 text-zinc-500 shrink-0" />
                      <span className="font-semibold text-zinc-900 dark:text-zinc-100">{job.name}</span>
                      <span className="break-all font-mono text-[11px] px-1.5 py-0.5 rounded bg-zinc-200/70 dark:bg-zinc-800 text-zinc-600 dark:text-zinc-300">
                        {job.cronExpression}
                      </span>
                      {schedule.valid && <span className="text-zinc-600 dark:text-zinc-400">{schedule.summary}</span>}
                      <span className="text-[11px] text-zinc-400">已运行 {job.runCount} 次</span>
                    </div>
                    <p className="text-zinc-600 dark:text-zinc-400 line-clamp-2">{job.prompt}</p>
                  </div>

                  <div className="flex items-center gap-1.5 shrink-0">
                    <button
                      type="button"
                      disabled={busyId !== null || isBusy}
                      onClick={() => void handleRunNow(job)}
                      className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg border border-zinc-200 dark:border-zinc-700 bg-white dark:bg-zinc-900 hover:bg-zinc-100 dark:hover:bg-zinc-800 disabled:opacity-40"
                    >
                      {isBusy ? <Loader2 className="w-3 h-3 animate-spin" /> : <Play className="w-3 h-3" />}
                      立即试跑
                    </button>
                    {job.sessionId && (
                      <button
                        type="button"
                        onClick={() => onOpenSession(job.sessionId!)}
                        className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg border border-zinc-200 dark:border-zinc-700 bg-white dark:bg-zinc-900 hover:bg-zinc-100 dark:hover:bg-zinc-800"
                      >
                        <MessageSquare className="w-3 h-3" />
                        看记录
                      </button>
                    )}
                    <button
                      type="button"
                      disabled={busyId !== null}
                      onClick={() => void handleToggle(job)}
                      className={`px-2 py-1 rounded-lg text-[11px] font-medium ${
                        job.enabled
                          ? 'bg-zinc-900 text-white dark:bg-zinc-100 dark:text-zinc-900'
                          : 'bg-zinc-200 dark:bg-zinc-800 text-zinc-500'
                      }`}
                    >
                      {job.enabled ? '已启用' : '已暂停'}
                    </button>
                    <button data-oa-tip="" aria-label="删除自动化任务"
                      type="button"
                      disabled={busyId !== null}
                      onClick={() => void handleDelete(job)}
                      className="p-1 rounded-lg text-zinc-400 hover:text-rose-500"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
                  </div>
                </div>

                {job.lastOutput && (
                  <div className="pt-2 border-t border-zinc-200/70 dark:border-zinc-800/70 flex items-start gap-1.5 text-[11px] text-zinc-500">
                    {job.lastStatus === 'error' ? (
                      <AlertCircle className="w-3.5 h-3.5 text-rose-500 shrink-0 mt-0.5" />
                    ) : job.lastStatus === 'budget_exhausted' || job.lastStatus === 'interrupted' ? (
                      <AlertCircle className="w-3.5 h-3.5 text-amber-500 shrink-0 mt-0.5" />
                    ) : (
                      <CheckCircle2 className="w-3.5 h-3.5 text-emerald-500 shrink-0 mt-0.5" />
                    )}
                    <span className="line-clamp-2">{job.lastOutput}</span>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}
