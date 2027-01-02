import { useState } from 'react';
import type { ClientExtensionView, ExtensionAccess, ExtensionPolicy } from '@harness/api-contracts';
import { apiFetch } from '../../api';
import { extensionRuntime } from '../../extensions/runtime';

type Props = {
  ext: ClientExtensionView;
  item: ExtensionAccess;
  busy: boolean;
  run: (id: string, fn: () => Promise<void>) => Promise<void>;
  toast: (message: string) => void;
};
const scopes = { once:'仅一次', session:'当前会话', workspace:'当前工作区', version:'当前版本' };
const field = 'rounded border bg-transparent px-2 py-1 text-xs min-w-0';
export function AccessControl({ext,item,busy,run,toast}: Props) {
  const external = item.id.startsWith('mcp.');
  const scheduled = ext.client.workflows?.some(f=>f.on==='schedule' && f.steps[0].use===item.id);
  const model = item.id === 'model.complete';
  const label = model ? '模型' : item.id;
  const [scope, setScope] = useState<ExtensionPolicy['scope']>(external ? 'once' : scheduled ? 'session' : 'version');
  const [limit,setLimit] = useState('');
  const [budget,setBudget] = useState('');
  const [charge,setCharge] = useState('');
  const [code,setCode] = useState('');
  const [challenge,setChallenge] = useState(false);
  const update = (allow: boolean) => run(ext.id, async () => {
    const session = extensionRuntime.activeSession();
    const policy: ExtensionPolicy = { scope };
    if (allow) {
      if (scope === 'session' || scope === 'workspace') {
        if (!session) throw Error('请先打开要授权的会话');
        policy.sessionId = session.id;
      }
      if (limit && scope !== 'once') policy.maxCalls = Number(limit);
      if (model && (budget || charge)) {
        policy.budgetMicros = Math.round(Number(budget) * 1e6);
        policy.costPerCallMicros = Math.round(Number(charge) * 1e6);
      }
      if (!window.confirm(ext.name + ' (' + ext.id + ') 请求使用 ' + label + '\n' + item.description +
        '\n扩展声明用途：' + item.purpose + '\n授权范围：' + scopes[scope] +
        (policy.sessionId ? ' ' + session?.title : '') + '\n允许后可能在后台自动执行，可在此撤销。')) return;
    }
    try {
      await apiFetch('/api/v2/client-extensions/' + encodeURIComponent(ext.id) + '/access', {
        method:'PUT',body:JSON.stringify({allow,policy,code,source:ext.activeSource,moduleRevision:ext.moduleRevision,
          capability:item.id, revision:item.revision}),
      });
      setChallenge(false);
      toast(allow ? '已授权 ' + label : '已撤销 ' + label);
    } catch (error) {
      if (String(error).includes('确认码')) setChallenge(true);
      throw error;
    } finally { setCode(''); }
  });
  const p = item.policy;
  return <div className="space-y-2 border-t py-2 text-xs">
    <div className="break-all"><strong>{label}</strong>　{item.purpose}</div>
    <div className="text-zinc-500">{item.description ?? '能力未启用，请检查提供方'}</div>
    {item.allowed && p && <div>授权范围　{scopes[p.scope]} {p.sessionId} {p.maxCalls && '上限 ' + p.maxCalls + ' 次'}
      {p.budgetMicros && ' 预算 ' + p.budgetMicros / 1e6 + ' 元'}</div>}
    {!item.allowed && item.revision && <div className="flex flex-wrap gap-2 items-center">
      <select aria-label={label + '授权范围'} className={field} value={scope} disabled={external || scheduled}
        onChange={e=>setScope(e.target.value as ExtensionPolicy['scope'])}>
        {Object.entries(scopes).map(([id,text])=><option key={id} value={id}>{text}</option>)}
      </select>
      {scope !== 'once' && <input type="number" min="1" step="1" className={field + ' w-36'} placeholder="调用次数上限（可选）" value={limit} onChange={e=>setLimit(e.target.value)}/>}
      {model && <>
        <input type="number" step="any" className={field + ' w-32'} placeholder="预算（元，可选）" value={budget} onChange={e=>setBudget(e.target.value)}/>
        <input type="number" step="any" className={field + ' w-36'} placeholder="每次预扣（元）" value={charge} onChange={e=>setCharge(e.target.value)}/>
        <span className="w-full text-zinc-500">按填写的单价在调用前扣减，失败也计入。实际费用以服务商账单为准。</span>
      </>}
      {challenge && <input type="password" autoComplete="off" className={field} value={code}
        onChange={e=>setCode(e.target.value)} placeholder="服务端终端一次性确认码"/>}
      <button type="button" className={field} disabled={busy} onClick={()=>void update(true)}>允许调用{label}</button>
    </div>}
    {item.canRevoke && <button type="button" className={field} disabled={busy} onClick={()=>void update(false)}>撤销{label}授权</button>}
  </div>;
}

type Entry = { id:string; created:string; capability?:string; workflow?:string; session?:string; status:string; charged?:number; detail?:string };
export function ExtensionActivity({id}:{id:string}) {
  const [entries,setEntries]=useState<Entry[]>([]);
  const [error,setError]=useState('');
  async function refresh() {
    try {
      const data=await apiFetch<{calls:Entry[];jobs:Entry[]}>('/api/v2/client-extensions/'+encodeURIComponent(id)+'/activity');
      setEntries([...data.jobs,...data.calls].sort((a,b)=>b.created.localeCompare(a.created)));
      setError('');
    } catch (e) { setError(String(e)); }
  }
  return <details className="text-xs" onToggle={e=>{if(e.currentTarget.open) void refresh();}}>
    <summary className="cursor-pointer">调用记录与后台任务</summary>
    <button type="button" onClick={()=>void refresh()} className={field}>刷新记录</button>
    {error || (!entries.length && ' 暂无记录')}
    <ol className="max-h-64 overflow-auto">{entries.map(e=><li className="py-1 break-all" key={e.id}>
      {new Date(e.created).toLocaleString()}　{e.capability ?? e.workflow}　{e.status}　{e.detail}　{e.session}
      {e.charged ? ' 预扣 ' + e.charged/1e6 + ' 元' : ''}
    </li>)}</ol>
  </details>;
}
