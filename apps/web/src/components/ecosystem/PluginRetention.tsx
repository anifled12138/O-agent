import { useEffect, useRef, useState } from 'react';
import type { AutoMarkTarget, PluginVersionRetentionAlert, PluginVersionRetentionPolicy,
  PluginVersionRetentionRule, PluginVersionRetentionUpdate } from '@harness/api-contracts';
import { pluginLifecycleApi as api } from '../../services/platformApi';

const button = 'rounded-lg border border-zinc-300 dark:border-zinc-700 px-3 py-2 disabled:opacity-40 hover:bg-zinc-100 dark:hover:bg-zinc-800';
const input = 'rounded-md border border-zinc-300 dark:border-zinc-700 bg-transparent px-2 py-1 w-24';
const sources = { default: '默认策略', settings: '设置修改', modal: '弹窗记住', chat_rule: '对话规则' };
const targets: Array<[AutoMarkTarget, string]> = [['broken', '出错/隔离版本'], ['unsatisfactory', '不满意/被拒升级版本'],
  ['excess_archived', '超出保留数的普通历史版本']];
export const retentionBytes = (bytes: number) => `${(bytes / 1024).toLocaleString(undefined, { maximumFractionDigits: 1 })} KB`;

export function PluginRetentionPanel({ policy, pluginId, busy, save, immediately }: {
  policy: PluginVersionRetentionPolicy; pluginId?: string; busy: boolean;
  save: (patch: PluginVersionRetentionUpdate) => Promise<void>; immediately: () => Promise<void>;
}) {
  const [scope, setScope] = useState('global');
  const [draft, setDraft] = useState(policy.global);
  const rule = scope === 'plugin' && pluginId ? { ...policy.global, ...policy.overrides[pluginId] } : policy.global;
  useEffect(() => { setDraft(rule); }, [policy, pluginId, scope]);
  function change<K extends keyof PluginVersionRetentionRule>(key: K, value: PluginVersionRetentionRule[K]) {
    setDraft(current => ({ ...current, [key]: value }));
  }
  return <details className="rounded-xl border border-zinc-200 dark:border-zinc-800 p-4 text-xs space-y-3">
    <summary className="cursor-pointer font-semibold">版本保留策略 <span className="ml-2 font-normal text-zinc-500">{sources[rule.source]}</span></summary>
    <fieldset disabled={busy} className="space-y-3">
      <div className="flex flex-wrap gap-3 items-center">
        <label>适用范围 <select aria-label="策略适用范围" value={scope} onChange={e => setScope(e.target.value)} className={input}>
          <option value="global">全局</option>{pluginId && <option value="plugin">当前插件</option>}
        </select></label>
        <button className={button} onClick={() => void save(scope === 'plugin' && pluginId ? { overrides: { [pluginId]: null } } : { reset: true })}>恢复默认</button>
      </div>
      {rule.note && <p className="text-zinc-500">{rule.note}</p>}
      <div className="space-y-2">{targets.map(([value, label]) => <label key={value} className="flex items-center gap-2">
        <input type="checkbox" checked={draft.autoMarkTargets.includes(value)} onChange={e => change('autoMarkTargets',
          e.target.checked ? [...draft.autoMarkTargets, value] : draft.autoMarkTargets.filter(t => t !== value))} />{label}
      </label>)}</div>
      <div className="flex flex-wrap gap-3 items-center"><label>宽限期 <select aria-label="宽限期预设" className={input}
        value={[0, 24, 168, 720].includes(draft.gracePeriodHours) ? draft.gracePeriodHours : 'custom'}
        onChange={e => { if (e.target.value === 'immediate') void immediately(); else if (e.target.value !== 'custom') change('gracePeriodHours', Number(e.target.value)); }}>
        <option value="immediate">立即清理…</option><option value="24">24小时</option><option value="168">7天</option>
        <option value="720">30天</option><option value="0">仅手动</option><option value="custom">自定义</option>
      </select></label>
      <label>自定义小时 <input className={input} type="number" min="0" step="any" value={draft.gracePeriodHours}
        onChange={e => change('gracePeriodHours', e.target.valueAsNumber)} /></label></div>
      <p className="text-zinc-500">0 表示仅标记、永不自动删除。立即清理会另行确认，并使用已保存的策略。</p>
      {draft.autoMarkTargets.includes('excess_archived') && <label className="block">保留最近正常版本数 <input className={input} type="number" min="0" step="1"
        value={draft.keepArchivedCount} onChange={e => change('keepArchivedCount', e.target.valueAsNumber)} /></label>}
      <label className="block">弹窗提醒阈值（0 表示关闭） <input className={input} type="number" min="0" step="1"
        value={draft.promptWhenArchivedExceeds} onChange={e => change('promptWhenArchivedExceeds', e.target.valueAsNumber)} /></label>
      <label className="flex gap-2 items-center"><input type="checkbox" checked={draft.autoPurgeExpired}
        onChange={e => change('autoPurgeExpired', e.target.checked)} />Heartbeat 到期自动物理删除</label>
      <button className={button} onClick={() => {
        const updated = { ...draft, source: 'settings' as const };
        void save(scope === 'plugin' && pluginId ? { overrides: { [pluginId]: updated } } : { global: updated });
      }}>保存策略</button>
      {Object.entries(policy.overrides).length > 0 && <div className="space-y-2"><p className="font-medium">插件专属策略</p>
        {Object.entries(policy.overrides).map(([id, override]) => <details key={id} className="border-t border-zinc-200 dark:border-zinc-800 pt-2">
          <summary className="cursor-pointer">{id} | {sources[override.source ?? policy.global.source]}</summary>
          <p>{override.note}</p><pre className="whitespace-pre-wrap break-all">{JSON.stringify(override, null, 2)}</pre>
          <button className={button} onClick={() => void save({ overrides: { [id]: null } })}>移除专属策略</button>
        </details>)}
      </div>}
    </fieldset>
  </details>;
}

export function PluginCleanupReminder({ alert, rule, done, onError }: {
  alert: PluginVersionRetentionAlert; rule: PluginVersionRetentionRule; done: () => Promise<void>;
  onError: (message: string, error?: boolean) => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [keep, setKeep] = useState(rule.keepArchivedCount);
  const [remember, setRemember] = useState(false);
  const [immediate, setImmediate] = useState(false);
  const [busy, setBusy] = useState(false);
  useEffect(() => { dialog.current?.showModal(); }, []);
  async function choose(choice: 'bad' | 'excess' | 'dismiss') {
    setBusy(true);
    try {
      if (choice !== 'dismiss') {
        if (immediate && choice === 'excess' && !window.confirm('立即永久删除选中的历史版本？此操作不可撤销。')) return;
        if (remember) await api.updateRetentionPolicy({ overrides: { [alert.pluginId]: {
          autoMarkTargets: choice === 'bad' ? ['broken', 'unsatisfactory'] : ['broken', 'unsatisfactory', 'excess_archived'],
          keepArchivedCount: keep, gracePeriodHours: 168, source: 'modal',
          note: choice === 'bad' ? '仅清理明确出错或不满意的版本' : `保留当前及最近 ${keep} 个正常版本，其余宽限 7 天`,
        } } });
        await api.pruneVersions({ pluginId: alert.pluginId, includeNormalArchived: choice === 'excess',
          keepArchivedCount: keep, markOnly: !(immediate && choice === 'excess'), gracePeriodHours: 168 });
      }
      // Persist the threshold after cleanup as well, so a choice does not immediately reopen the modal.
      if ((await api.listLifecycles()).data.some(item => item.id === alert.pluginId)) await api.dismissRetentionAlert(alert.pluginId);
      await done();
    } catch (error) { onError(error instanceof Error ? error.message : String(error), true); }
    finally { setBusy(false); }
  }
  return <dialog ref={dialog} aria-labelledby="retention-reminder-title" onCancel={e => { e.preventDefault(); if (!busy) void choose('dismiss'); }}
    className="m-auto w-full max-w-xl rounded-2xl border border-zinc-200 dark:border-zinc-700 bg-white dark:bg-zinc-900 text-zinc-900 dark:text-zinc-100 p-6 shadow-xl backdrop:bg-black/40">
    <h2 id="retention-reminder-title" className="font-semibold text-lg">清理 {alert.pluginName} 的历史版本</h2>
    <p className="mt-2 text-sm text-zinc-500">{alert.archivedCount} 个非当前版本，共 {retentionBytes(alert.totalReclaimableBytes)}。</p>
    <p className="text-sm text-zinc-500">出错 / 不满意：{alert.brokenOrUnsatisfactoryCount} 个（{retentionBytes(alert.brokenOrUnsatisfactoryBytes)}）；普通归档：{alert.normalArchivedCount} 个；待删除：{alert.pendingDeleteCount} 个。</p>
    <fieldset disabled={busy} className="mt-5 space-y-3 text-sm">
      <button className={`${button} w-full text-left`} onClick={() => void choose('bad')}>仅清理明确出错 / 不满意的版本（推荐）</button>
      <p className="text-xs text-zinc-500">标为 7 天后待删；自动删除取决于有效策略中的 Heartbeat 开关。</p>
      <label className="block">保留当前 + 最近 <input aria-label="保留正常版本数" className={input} type="number" min="0" step="1"
        value={keep} onChange={e => setKeep(e.target.valueAsNumber)} /> 个正常版本</label>
      <label className="flex gap-2"><input type="checkbox" checked={immediate} onChange={e => setImmediate(e.target.checked)} />直接立即删除其余版本</label>
      <button className={`${button} w-full text-left`} onClick={() => void choose('excess')}>{immediate ? '确认清理其余版本…' : '其余标为 7 天后待删'}</button>
      <label className="flex gap-2"><input type="checkbox" checked={remember} onChange={e => setRemember(e.target.checked)} />记住此选择作为清理策略（可随时在设置中修改）</label>
      <button className={`${button} w-full`} onClick={() => void choose('dismiss')}>暂不处理，直至版本继续增加再提醒</button>
    </fieldset>
  </dialog>;
}
