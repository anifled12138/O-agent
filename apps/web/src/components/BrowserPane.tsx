import { useEffect, useRef, useState } from 'react';
import { ArrowRight, Globe, Hand, Monitor, Power, RefreshCw, Server, Bot, ArrowDown, ArrowUp, Trash2 } from 'lucide-react';
import { apiFetch } from '../api';
import { useBrowserPreview } from './useBrowserPreview';

export type Frame = {
  enabled: boolean;
  tabs?: Array<{id:number;active:boolean;url:string}>;
  origins?: string[];
  profile?: { mode: 'ephemeral' | 'persistent'; profileKey?: string; hasStoredData?: boolean };
  vision?: {id:string;label:string};
  cloud: boolean;
  open?: boolean;
  shareImage?: boolean;
  owner?: 'agent' | 'human';
  title?: string;
  url?: string;
  image?: string;
  width: number;
  height: number;
  errors?: string[];
  consoleErrors?: string[];
  failedRequests?: string[];
};

const button = 'inline-flex items-center justify-center gap-1.5 rounded-lg px-2.5 py-2 text-xs font-medium hover:bg-zinc-200 dark:hover:bg-zinc-800 disabled:opacity-40';
const primary = button + ' bg-zinc-900 text-white hover:bg-zinc-800 dark:bg-zinc-100 dark:text-zinc-900 dark:hover:bg-zinc-200';
const field = 'min-w-0 flex-1 rounded-lg bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-700 px-3 py-2 text-xs outline-none focus:border-zinc-400 dark:focus:border-zinc-500';

export default function BrowserPane({sessionId, onEnabled}: {sessionId: string; onEnabled: () => Promise<void>}) {
  const [frame,setFrame] = useState<Frame>();
  const [error,setError] = useState('');
  const [origins,setOrigins] = useState('');
  const [url,setUrl] = useState('');
  const [text,setText] = useState('');
  const [profileMode,setProfileMode] = useState<'ephemeral' | 'persistent'>('ephemeral');
  const [shareImage,setShareImage] = useState(false);
  const [visionId,setVisionId] = useState<string>();
  const [lastPage,setLastPage] = useState('');
  const [busy,setBusy] = useState(false);
  const sequence = useRef(0);
  const inFlight = useRef(false);
  const agent = frame?.owner === 'agent';
  const endpoint = '/api/v2/sessions/' + encodeURIComponent(sessionId) + '/browser';

  const activeTab = frame?.tabs?.find(t => t.active)?.id;
  const preview = useBrowserPreview(endpoint, activeTab, setFrame);

  async function send(action: string, payload: Record<string, unknown> = {}) {
    const poll = action === 'frame' || action === 'status';
    if (poll && inFlight.current) return;
    const seq = ++sequence.current;
    inFlight.current = true;
    if (!poll) { setBusy(true); setError(''); }
    try {
      if (action === 'enable') {
        await apiFetch('/api/v2/plugins/core%3Abrowser/toggle', {
          method:'POST', body: JSON.stringify({enabled:true}),
        });
        await onEnabled();
        action = 'frame';
      }
      const result = await apiFetch<Frame>(endpoint, {
        method:'POST', body:JSON.stringify({action,...payload}),
      });
      if (seq !== sequence.current) return;
      setFrame(old => action === 'status' && result.open && result.tabs?.some(t => t.active && t.id === activeTab)
        ? { ...result, image: old?.image } : result);
      if (!result.open || action === 'take') setShareImage(false);
      if (!result.open || result.owner === 'agent' || action === 'type') setText('');
      if (result.vision?.id !== visionId && shareImage) setShareImage(false);
      if (['open','navigate','switch_tab','close_tab','new_tab','take'].includes(action)) setUrl(result.url ?? '');
      else if (result.url && result.url !== lastPage) {
        setUrl(current => !current || current === lastPage ? result.url! : current);
      }
      if (action === 'close') {setUrl(''); setOrigins(''); setLastPage('');}
      if (result.open && result.url) setLastPage(result.url);
      if (['switch_tab','close_tab','new_tab'].includes(action)) setText('');
      if (poll) setError(old => old.startsWith('预览中断') ? '' : old);
    } catch (e) {
      if (seq === sequence.current) setError((poll ? '预览中断: ' : '') + (e instanceof Error ? e.message : '浏览器操作失败'));
    } finally {
      if (seq === sequence.current) { inFlight.current = false; setBusy(false); }
    }
  }

  useEffect(() => {
    const poll = () => {
      if (!document.hidden) void send(preview.live ? 'status' : 'frame');
    };
    poll();
    const timer = window.setInterval(poll, frame?.open ? (preview.live ? 2000 : 1250) : 6000);
    return () => { window.clearInterval(timer); };
  },[sessionId,frame?.open,lastPage,shareImage,visionId,preview.live,activeTab]);

  return <section className="flex-1 min-h-0 overflow-auto px-3 py-3 text-zinc-700 dark:text-zinc-200 space-y-3">
    <div className="flex flex-wrap items-center justify-between gap-2">
      <div className="inline-flex items-center gap-2 text-xs font-medium">
        {frame?.cloud ? <Server size={15}/> : <Monitor size={15}/>}
        {frame ? frame.cloud ? '服务器浏览器' : '本机浏览器' : '连接浏览器服务'}
      </div>
      {frame?.open && <div className="flex items-center gap-1">
        <span className="flex items-center gap-1 text-xs"><span className={'h-1.5 w-1.5 rounded-full '+(agent ? 'bg-zinc-900 dark:bg-zinc-100 animate-pulse' : 'bg-emerald-500')}/>{agent ? 'Agent 操作中' : '人工控制'}</span>
        <button className={button} disabled={busy} title="结束并清除本次浏览数据" onClick={()=>void send('close')}><Power size={14}/>结束</button>
      </div>}
    </div>
    {error && <div role="alert" className="break-words rounded-lg bg-amber-50 dark:bg-amber-950/30 p-3 text-xs leading-5 text-amber-800 dark:text-amber-300">{error}</div>}
    {frame && !frame.enabled && <div className="py-12 text-center space-y-4">
      <Globe className="mx-auto text-zinc-400" size={32} strokeWidth={1.5}/>
      <h3 className="text-sm font-medium">实时浏览器</h3>
      <p className="mx-auto max-w-64 text-xs text-zinc-500 leading-5">启用后可与 Agent 协作调试页面。</p>
      <button disabled={busy} className={primary} onClick={()=>void send('enable')}>启用浏览器</button>
    </div>}
    {frame?.enabled && <>
      {frame.open && <div className="flex items-center gap-1 overflow-x-auto pb-1">
        {frame.tabs?.map(tab=><div key={tab.id} className={'flex items-center min-w-24 shrink-0 max-w-44 rounded-lg text-xs '+(tab.active ?
          'bg-zinc-900 text-white dark:bg-zinc-100 dark:text-zinc-900':'bg-zinc-100 dark:bg-zinc-900')}>
          <button className="truncate px-2 py-2" type="button" title={tab.url} aria-pressed={tab.active}
            disabled={agent || busy} onClick={()=>void send('switch_tab',{tabId:tab.id})}>#{tab.id} {tab.url.replace(/^https?:\/\//,'')}</button>
          {(frame.tabs?.length ?? 0)>1 && <button data-oa-tip="" disabled={busy || agent} type="button" className="px-2"
            aria-label={'关闭标签 '+tab.id} onClick={()=>void send('close_tab',{tabId:tab.id})}>×</button>}
        </div>)}
      </div>}
      <form className="flex items-center gap-1.5" onSubmit={e=>{
        e.preventDefault();
        if (!busy && !agent) void send(frame.open ? 'navigate' : 'open',{url:url.trim(),origins:origins.split(/[\n,，]/).map(s=>s.trim()).filter(Boolean), ...(frame.open ? {} : {profileMode})});
      }}>
        {frame.open && <button type="button" aria-label="刷新网页" data-oa-tip="" className={button} disabled={busy || agent} onClick={()=>void send('reload')}><RefreshCw size={14}/></button>}
        <input type="url" aria-label="测试页面地址" placeholder={frame.cloud ? '已授权的站点地址' : 'http://localhost:5173'} required className={field}
          value={agent ? frame.url : url} onChange={e=>setUrl(e.target.value)} disabled={agent} />
        <button className={primary} disabled={!url.trim() || busy || agent}>{busy ? '处理中' : frame.open ? '前往' : '打开'}<ArrowRight size={14}/></button>
        {frame.open && <button type="button" disabled={agent || busy || !url.trim() || (frame.tabs?.length ?? 0)>=6}
          className={button} title="在新标签打开地址栏中的网址" onClick={()=>void send('new_tab',{url:url.trim()})}>新标签</button>}
      </form>
      {frame.open && <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-zinc-500">
        <span className="break-all">授权来源: {frame.origins?.join(', ')}</span>
        <span className="inline-flex items-center gap-1.5 shrink-0">
          <span className={'px-1.5 py-0.5 rounded ' + (frame.profile?.mode === 'persistent'
            ? 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'
            : 'bg-zinc-200/70 dark:bg-zinc-800 text-zinc-600 dark:text-zinc-300')}>
            {frame.profile?.mode === 'persistent' ? '持久化登录态' : '临时会话'}
          </span>
          {frame.profile?.hasStoredData && !agent && (
            <button
              type="button"
              disabled={busy}
              onClick={() => void send('clear_profile')}
              className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-rose-600 dark:text-rose-400 hover:bg-rose-50 dark:hover:bg-rose-950/30 disabled:opacity-40"
              title="关闭并清除当前会话保存的持久化登录数据"
            >
              <Trash2 size={12} />
              清除登录态
            </button>
          )}
        </span>
      </div>}
      {!frame.open ? <div className="py-6 px-3 text-xs text-zinc-500 leading-6 space-y-3">
        <p>{frame.cloud ? 'localhost 指服务器本身。请使用管理员在 HARNESS_BROWSER_ORIGINS 授权的站点。' : '输入本机开发服务器地址，或使用 HARNESS_BROWSER_ORIGINS 授权的站点。'}</p>
        <label className="block">额外授权来源（可选，每行一个，最多 8 个）
          <textarea value={origins} onChange={e=>setOrigins(e.target.value)} className={field+' w-full mt-1'}
            rows={3} placeholder="https://api.example.org"/>
        </label>
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-zinc-200 dark:border-zinc-800 bg-zinc-50/70 dark:bg-zinc-900/50 px-3 py-2">
          <label className="inline-flex items-center gap-2 text-zinc-700 dark:text-zinc-200 cursor-pointer">
            <input
              type="checkbox"
              checked={profileMode === 'persistent'}
              onChange={(e) => setProfileMode(e.target.checked ? 'persistent' : 'ephemeral')}
            />
            持久化独立登录状态（按当前会话与授权来源保存 Cookie / LocalStorage）
          </label>
          {frame.profile?.hasStoredData && (
            <button
              type="button"
              disabled={busy}
              onClick={() => void send('clear_profile')}
              className="inline-flex items-center gap-1 px-2 py-1 rounded-lg text-[11px] text-rose-600 dark:text-rose-400 hover:bg-rose-50 dark:hover:bg-rose-950/30 disabled:opacity-40"
            >
              <Trash2 size={12} />
              清除已存登录态
            </button>
          )}
        </div>
        <p>不填写额外来源时只访问初始来源。每个授权来源均可加载资源和打开新标签页。临时模式下结束浏览或闲置 15 分钟后清除数据。</p>
      </div> : <>
        <div className="overflow-hidden rounded-xl border border-zinc-200 dark:border-zinc-700 bg-white dark:bg-zinc-900">
          <div className="flex items-center gap-2 px-3 py-1 text-xs">
            <div className="min-w-0 flex-1 truncate" title={frame.url}>{frame.title || frame.url}</div>
            <button className={button} title={preview.action} aria-label={preview.action} onClick={preview.toggle}>
              <span className={'h-1.5 w-1.5 rounded-full ' + (preview.live ? 'bg-emerald-500' : 'bg-zinc-400')}/>
              {preview.label}
            </button>
          </div>
          {frame.image && <img src={'data:image/jpeg;base64,'+frame.image} alt="浏览器预览，点击页面可操作"
            className={'block w-full '+(agent || busy ? 'cursor-default' : 'cursor-pointer')} draggable={false}
            onClick={e=>{
              if (busy || agent || error.startsWith('预览中断')) return;
              const b = e.currentTarget.getBoundingClientRect();
              void send('click',{x:Math.floor((e.clientX-b.left)*frame.width/b.width),y:Math.floor((e.clientY-b.top)*frame.height/b.height)});
            }}/>}
          <div className="flex items-center gap-1 p-1.5">
            <div className="min-w-0 flex-1 truncate text-[11px] text-zinc-500 px-1" title={frame.url}>{frame.url}</div>
            {[-480,480].map(dy=><button key={dy} className={button} disabled={busy || agent} aria-label={dy<0?'上滚':'下滚'} data-oa-tip="" onClick={()=>void send('scroll',{dy})}>{dy<0?<ArrowUp size={14}/>:<ArrowDown size={14}/>}</button>)}
          </div>
        </div>
        {!agent && <form className="space-y-1.5" onSubmit={e=>{e.preventDefault();if(text && !busy) void send('type',{text});}}>
          <div className="flex gap-1.5">
            <input className={field} autoComplete="off" aria-label="页面输入" placeholder="先点页面输入框，再在这里输入" value={text} maxLength={2000} disabled={busy} onChange={e=>setText(e.target.value)}/>
            <button className={button} disabled={!text || busy}>输入</button>
          </div>
          <div className="flex flex-wrap gap-1">
            {['Tab','Backspace','Enter','Escape'].map(key=><button className={button} type="button" key={key} disabled={busy} onClick={()=>void send('key',{key})}>{key}</button>)}
          </div>
        </form>}
        {!agent && <label className="flex items-center gap-2 text-xs">
          <input type="checkbox" checked={shareImage} onChange={e=>{setShareImage(e.target.checked);setVisionId(frame.vision?.id);}}/>
          允许截图发给支持视觉的主模型{frame.vision ? '，纯文本模型使用 '+frame.vision.label+' 辅助读图（另计费）' : '，纯文本模型使用已启用的本地 OCR'}
        </label>}
        {agent && frame.shareImage && <p className="text-xs text-zinc-500">已授权截图共享</p>}
        <div className="flex flex-wrap items-center gap-3 border-t border-zinc-200 dark:border-zinc-800 pt-3">
          <button disabled={busy} className={primary} onClick={()=>void send(agent?'take':'grant',{shareImage,visionId:shareImage ? visionId : undefined})}>
            {agent ? <><Hand size={14}/>人工接管</> : <><Bot size={14}/>交给 Agent</>}
          </button>
          <span className="text-[11px] text-zinc-500">{agent ? '接管后停止新的 Agent 操作' : '交接后 Agent 可读取页面文字和错误'}</span>
        </div>
        {((frame.consoleErrors?.length ?? 0) > 0 || (frame.failedRequests?.length ?? 0) > 0 || (frame.errors?.length ?? 0) > 0) && (
          <details className="rounded-xl border border-amber-200/80 dark:border-amber-800/50 bg-amber-50/40 dark:bg-amber-950/20 p-2.5 text-xs text-amber-800 dark:text-amber-300 space-y-2">
            <summary className="cursor-pointer font-medium">
              页面诊断（控制台错误 {frame.consoleErrors?.length ?? 0} / 网络失败 {frame.failedRequests?.length ?? 0}）
            </summary>
            {!!frame.consoleErrors?.length && (
              <div className="space-y-1 pt-1">
                <div className="text-[11px] font-semibold">控制台与脚本错误</div>
                {frame.consoleErrors.slice(-8).map((line, i) => (
                  <p className="font-mono text-[11px] break-all" key={`ce-${i}`}>{line}</p>
                ))}
              </div>
            )}
            {!!frame.failedRequests?.length && (
              <div className="space-y-1 pt-1 border-t border-amber-200/60 dark:border-amber-800/40">
                <div className="text-[11px] font-semibold">失败请求</div>
                {frame.failedRequests.slice(-8).map((line, i) => (
                  <p className="font-mono text-[11px] break-all" key={`fr-${i}`}>{line}</p>
                ))}
              </div>
            )}
            {!frame.consoleErrors?.length && !frame.failedRequests?.length && !!frame.errors?.length && (
              <div className="space-y-1 pt-1">
                {frame.errors.map((line, i) => (
                  <p className="font-mono text-[11px] break-all" key={`er-${i}`}>{line}</p>
                ))}
              </div>
            )}
          </details>
        )}
      </>}
    </>}
  </section>;
}
