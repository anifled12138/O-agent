import { useEffect, useState } from 'react';
import { Activity, Play } from 'lucide-react';
import { heartbeatApi, type HeartbeatConfig, type HeartbeatRun, type HeartbeatState } from '../../services/platformApi';

const muted = 'text-zinc-500 dark:text-zinc-400';
const border = 'border-zinc-200 dark:border-zinc-700';
const button = `rounded-lg border ${border} px-3 py-1.5 font-medium hover:bg-zinc-100 dark:hover:bg-zinc-800 disabled:opacity-50`;
const solid = 'bg-zinc-900 text-white dark:bg-zinc-100 dark:text-zinc-900';
const input = `rounded-lg border ${border} bg-zinc-50 dark:bg-zinc-950 px-2 py-1.5 tabular-nums`;

function outcome(run: HeartbeatRun) {
  switch (run.outcome) {
    case 'ok': return run.suppressed ? '正常静音 (HEARTBEAT_OK)' : '正常 (HEARTBEAT_OK)';
    case 'ok_skipped': return '零消耗跳过';
    case 'outside_active_hours': return '活跃时段外跳过';
    case 'alert': return '发现提醒';
    case 'error': return '巡检异常';
  }
}

function Ledger({ runs }: { runs: HeartbeatRun[] }) {
  return (
    <div className={`border-t ${border} pt-4 space-y-2`}>
      <h3 className="font-semibold">最近巡检</h3>
      {!runs.length ? <p className={muted}>暂无记录，可点击「立即巡检」试运行。</p> : (
        <div className="max-h-60 overflow-auto">
          <table aria-label="最近巡检" className="w-full text-left text-[11px] tabular-nums [&_td]:py-2 [&_td]:pr-3 [&_th]:pr-3 [&_th]:pb-2 [&_th]:font-medium">
            <thead className={`sticky top-0 bg-white dark:bg-zinc-900 whitespace-nowrap ${muted}`}>
              <tr><th>时间</th><th>触发方式</th><th>结果</th><th>Token</th><th>耗时</th><th>摘要</th></tr>
            </thead>
            <tbody>
              {runs.map(run => (
                <tr key={run.id} data-run-id={run.id} className={`border-t ${border} align-top whitespace-nowrap`}>
                  <td><time dateTime={run.createdAt}>{new Date(run.createdAt).toLocaleString('zh-CN')}</time></td>
                  <td>{run.triggeredBy === 'manual' ? '手动' : '定时'}</td>
                  <td><span className={`rounded-md px-1.5 py-0.5 ${run.outcome === 'error' || run.outcome === 'alert'
                    ? solid : 'bg-zinc-100 dark:bg-zinc-800'}`}>{outcome(run)}</span></td>
                  <td>{run.tokensUsed}</td>
                  <td>{run.durationMs} ms</td>
                  <td className="min-w-32 whitespace-pre-wrap [overflow-wrap:anywhere]">
                    {run.summary}
                    {run.error && <p className="font-medium">{run.error}</p>}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

function describe(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

export function HeartbeatPanel({ onToast }: { onToast: (message: string, error?: boolean) => void }) {
  const [state, setState] = useState<HeartbeatState>();
  const [patch, setPatch] = useState<Partial<HeartbeatConfig>>({});
  const [draft, setDraft] = useState<string>();
  const [busy, setBusy] = useState<'config' | 'checklist' | 'run'>();
  const [error, setError] = useState('');
  const [refresh, setRefresh] = useState(0);

  useEffect(() => {
    if (busy) return;
    let disposed = false;
    let timer: number;
    async function load() {
      try {
        const current = await heartbeatApi.getState();
        if (disposed) return;
        setState(current);
        setError('');
      } catch (err) {
        if (!disposed) setError(describe(err));
      }
      // Match the server Scheduler.start tick while the settings pane is open.
      if (!disposed) timer = window.setTimeout(load, 30_000);
    }
    void load();
    return () => {
      disposed = true;
      window.clearTimeout(timer);
    };
  }, [busy, refresh]);

  async function submit(action: 'config' | 'checklist' | 'run') {
    setBusy(action);
    try {
      if (action === 'config') {
        setState(await heartbeatApi.updateConfig(patch));
        setPatch({});
        onToast('心跳配置已保存');
      } else if (action === 'checklist' && draft !== undefined) {
        setState(await heartbeatApi.saveChecklist(draft));
        setDraft(undefined);
        onToast('心跳清单已保存');
      } else if (action === 'run') {
        const result = await heartbeatApi.runNow();
        setState(result.state);
        const { run } = result;
        onToast([outcome(run), run.error || (run.outcome === 'alert' && run.summary)].filter(Boolean).join('，'),
          run.outcome === 'error' || Boolean(run.error));
      }
    } catch (err) {
      onToast(describe(err), true);
    } finally {
      setBusy(undefined);
    }
  }

  const config = state && { ...state.config, ...patch };
  const running = state?.running || busy === 'run';
  function edit<K extends keyof HeartbeatConfig>(key: K, value: HeartbeatConfig[K]) {
    const next = { ...patch };
    if (state?.config[key] === value) delete next[key];
    else next[key] = value;
    setPatch(next);
  }
  const changed = Object.keys(patch).length > 0;
  const editing = draft !== undefined && draft !== state?.checklist;
  return (
    <section aria-label="自主心跳巡检" className="min-w-0 rounded-2xl border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 p-4 sm:p-6 space-y-4 text-xs text-zinc-800 dark:text-zinc-200 accent-zinc-900 dark:accent-zinc-100">
      <header className="flex flex-wrap items-center justify-between gap-3">
        <div className="space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <Activity size={16} aria-hidden />
            <h2 className="text-sm font-semibold">自主心跳巡检</h2>
            {state && <span className={`rounded-full px-2 py-0.5 text-[11px] ${state.config.enabled ? solid : 'bg-zinc-100 dark:bg-zinc-800'}`}>
              {state.config.enabled ? '已启用' : '已关闭'}
            </span>}
          </div>
          {state?.runs[0] && <p className={muted}>上次巡检结果　{outcome(state.runs[0])}</p>}
        </div>
        <button type="button" className={`flex items-center gap-1.5 rounded-xl px-3 py-2 font-medium disabled:opacity-50 ${solid}`}
          disabled={!state || !!busy || running || changed || editing} onClick={() => void submit('run')}>
          <Play size={13} aria-hidden />{running ? '巡检中…' : '立即巡检'}
        </button>
      </header>
      {error && <p role="alert">无法刷新心跳状态，{error} <button className={button} onClick={() => setRefresh(n => n + 1)}>重试</button></p>}
      {!state && !error && <p className={muted}>正在读取心跳状态…</p>}
      {state && config && <>
        <form onSubmit={event => { event.preventDefault(); void submit('config'); }}>
          <fieldset disabled={!!busy} className="min-w-0 space-y-3">
            <label className="flex w-fit items-center gap-2 cursor-pointer">
              <input role="switch" type="checkbox" checked={config.enabled}
                className="h-5 w-9 appearance-none rounded-full bg-zinc-300 dark:bg-zinc-600 checked:bg-zinc-900 dark:checked:bg-zinc-100 after:block after:m-0.5 after:size-4 after:bg-white dark:after:bg-zinc-900 after:rounded-full checked:after:translate-x-4"
                onChange={e => edit('enabled', e.target.checked)} />
              启用定时心跳
            </label>
            <div className="flex flex-wrap items-center gap-2">
              <span className={muted}>巡检间隔</span>
              <div className="flex gap-1 rounded-xl bg-zinc-100 dark:bg-zinc-800 p-1">
                {[15, 30, 60].map(minutes => (
                  <button key={minutes} type="button" aria-pressed={config.intervalMinutes === minutes}
                    className="rounded-lg px-2 py-1 aria-pressed:bg-white dark:aria-pressed:bg-zinc-950 aria-pressed:shadow-sm"
                    onClick={() => edit('intervalMinutes', minutes)}>{minutes} 分钟</button>
                ))}
              </div>
              <label>自定义 <input className={`${input} w-20`} type="number" required min={1}
                value={Number.isNaN(config.intervalMinutes) ? '' : config.intervalMinutes}
                onChange={e => edit('intervalMinutes', e.target.valueAsNumber)} /> 分钟</label>
            </div>
            <div className="flex flex-wrap items-center gap-3">
              <label className="flex items-center gap-2">
                <input type="checkbox" checked={config.activeHoursEnabled}
                  onChange={e => edit('activeHoursEnabled', e.target.checked)} />
                仅在活跃时段定时巡检
              </label>
              {config.activeHoursEnabled && <>
                <label>开始 <input type="time" required className={input} value={config.activeStart}
                  onChange={e => edit('activeStart', e.target.value)} /></label>
                <label>结束 <input type="time" required className={input} value={config.activeEnd}
                  onChange={e => edit('activeEnd', e.target.value)} /></label>
                <span className={muted}>{config.timezone || '服务器时区'}</span>
              </>}
            </div>
            <div className="flex flex-wrap items-center gap-x-5 gap-y-3">
              <label className="flex items-center gap-2">
                <input type="checkbox" checked={config.suppressOk}
                  onChange={e => edit('suppressOk', e.target.checked)} />
                无异常时静默 (HEARTBEAT_OK)
              </label>
              <label className="flex items-center gap-2">
                <input type="checkbox" checked={config.autoConsolidateMemory}
                  onChange={e => edit('autoConsolidateMemory', e.target.checked)} />
                空闲时自动整理记忆
              </label>
              <button type="submit" disabled={!changed} className={`${button} ml-auto`}>保存配置</button>
            </div>
          </fieldset>
        </form>
        <div className={`border-t ${border} pt-4 space-y-2`}>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <label htmlFor="heartbeat-checklist" className="font-mono font-semibold">HEARTBEAT.md</label>
            <button type="button" disabled={!!busy || !editing} className={button} onClick={() => void submit('checklist')}>保存清单</button>
          </div>
          <div className={`space-y-1 break-all font-mono text-[11px] ${muted}`}>
            <p>{state.checklistPath}</p>
            {state.workspaceChecklistPath && <p>工作区另读 {state.workspaceChecklistPath}</p>}
          </div>
          <textarea id="heartbeat-checklist" rows={5} spellCheck={false} disabled={!!busy}
            value={draft ?? state.checklist} onChange={e => setDraft(e.target.value === state.checklist ? undefined : e.target.value)}
            className={`${input} block w-full resize-y p-3 font-mono leading-5`} />
          <p className={muted}>每次心跳自动读取清单。若无待处理事项且系统正常，将静默跳过（零 Token 消耗）。</p>
        </div>
        {(changed || editing) && <p className={muted}>请先保存更改，再立即巡检。</p>}
        <Ledger runs={state.runs} />
      </>}
    </section>
  );
}
