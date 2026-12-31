import { useEffect, useState } from 'react';
import { promisesApi, type GoalPromise } from '../../services/platformApi';

const labels = { active: '生效中', healthy: '正常', degraded: '降级', cancelled: '已取消' };
const muted = 'text-zinc-500 dark:text-zinc-400';
const describe = (error: unknown) => error instanceof Error ? error.message : String(error);

export function PromisesPanel() {
  const [rows, setRows] = useState<GoalPromise[]>();
  const [showCancelled, setShowCancelled] = useState(false);
  const [pending, setPending] = useState<string>();
  const [error, setError] = useState('');
  const [refresh, setRefresh] = useState(0);

  useEffect(() => {
    let disposed = false;
    promisesApi.list().then(
      data => { if (!disposed) setRows(data); },
      err => { if (!disposed) setError(describe(err)); },
    );
    return () => { disposed = true; };
  }, [refresh]);

  async function cancel(id: string) {
    setPending(id);
    setError('');
    try {
      setRows(await promisesApi.cancel(id));
    } catch (err) {
      setError(describe(err));
    } finally {
      setPending(undefined);
    }
  }

  const visible = rows?.filter(row => showCancelled || row.status !== 'cancelled');
  return (
    <section aria-label="持续承诺" className="min-w-0 text-xs text-zinc-800 dark:text-zinc-200">
      {error && <p role="alert" className="mb-2 [overflow-wrap:anywhere]">
        {error}
        <button className="ml-2 underline" onClick={() => {
          setError('');
          setRows(undefined);
          setRefresh(value => value + 1);
        }}>重新加载</button>
      </p>}
      {rows && <div className={visible?.length ? 'rounded-2xl border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 p-4 sm:p-6' : ''}>
        <header className="flex flex-wrap items-center justify-between gap-2">
          {visible?.length ? <h2 className="text-sm font-semibold">持续承诺</h2> : <p className={muted}>暂无持续承诺</p>}
          {rows.some(row => row.status === 'cancelled') &&
            <button aria-expanded={showCancelled} className={`${muted} hover:underline`} onClick={() => setShowCancelled(!showCancelled)}>
              {showCancelled ? '隐藏已取消' : '显示已取消'}
            </button>}
        </header>
        {!!visible?.length && <>
          <p className={`mt-1 mb-3 ${muted}`}>当你要求升级后仍保留某项功能时，AI 会自动登记承诺并持续检查。</p>
          <ul className="divide-y divide-zinc-200 dark:divide-zinc-800">
            {visible.map(row => (
              <li key={row.id} className="flex flex-wrap items-start justify-between gap-2 py-3 last:pb-0">
                <div className="min-w-0 flex-1 space-y-1 [overflow-wrap:anywhere]">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-medium">{row.goalSummary}</span>
                    <span className={`rounded-full px-2 py-0.5 text-[11px] ${row.status === 'degraded'
                      ? 'bg-zinc-900 text-white dark:bg-zinc-100 dark:text-zinc-900' : 'bg-zinc-100 dark:bg-zinc-800'}`}>
                      {labels[row.status]}
                    </span>
                  </div>
                  <div className={`flex flex-wrap gap-x-3 gap-y-1 ${muted}`}>
                    <code>{row.checkTarget}</code>
                    {row.lastCheckedAt && <time dateTime={row.lastCheckedAt} className="tabular-nums">
                      上次检查 {new Date(row.lastCheckedAt).toLocaleString('zh-CN')}
                    </time>}
                  </div>
                  {row.status === 'degraded' && row.lastResult && <p>{row.lastResult}</p>}
                </div>
                {row.status !== 'cancelled' && <button disabled={!!pending} onClick={() => cancel(row.id)}
                  className="rounded-lg border border-zinc-200 dark:border-zinc-700 px-3 py-1.5 font-medium hover:bg-zinc-100 dark:hover:bg-zinc-800 disabled:opacity-50">
                  {pending === row.id ? '正在取消' : '取消承诺'}
                </button>}
              </li>
            ))}
          </ul>
        </>}
      </div>}
    </section>
  );
}
