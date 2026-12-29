import { useEffect, useState } from 'react';
import { apiFetch } from '../api';

type Choice = { providerId:string; model:string; label:string; endpoint:string };
type Settings = { choices:Choice[]; selected:Choice|null; unavailable:boolean };
const endpoint = '/api/v2/plugins/vision-model/settings';

export function VisionModelSettings({ enabled, refresh }: {enabled:boolean;refresh:()=>Promise<void>}) {
  const [settings,setSettings] = useState<Settings>();
  const [choice,setChoice] = useState('');
  const [busy,setBusy] = useState(false);
  const [notice,setNotice] = useState('');
  useEffect(()=>{
    const controller = new AbortController();
    apiFetch<Settings>(endpoint,{signal:controller.signal}).then(s=>{
      if (controller.signal.aborted) return;
      setSettings(s);
      setChoice(s.selected?.endpoint ?? '');
      setNotice('');
    }).catch(e=>{ if (!controller.signal.aborted) setNotice(String(e)); });
    return ()=>controller.abort();
  },[enabled]);

  async function save() {
    setBusy(true);
    try {
      const selected = settings?.choices.find(c=>c.endpoint===choice);
      const next = await apiFetch<Settings>(endpoint,{method:'PUT',body:JSON.stringify(selected ?
        {providerId:selected.providerId,model:selected.model} : null)});
      if ((next.selected?.endpoint ?? '') !== choice) throw new Error('模型配置已改变，请刷新后重试');
      setSettings(next);
      await refresh();
      setNotice(choice ? '已保存。启用插件后对新图片生效。' : '已清除独立视觉模型。');
    } catch (error) { setNotice(error instanceof Error ? error.message : '保存失败'); }
    finally { setBusy(false); }
  }

  return <section className="space-y-3 text-sm">
    <label className="block font-medium" htmlFor="vision-model">辅助读图模型</label>
    <div className="flex gap-2">
      <select id="vision-model" disabled={!settings || enabled || busy} value={choice}
        onChange={e=>{setChoice(e.target.value);setNotice('');}}
        className="flex-1 min-w-0 border rounded-lg bg-white dark:bg-zinc-900 dark:border-zinc-700 px-3 py-2">
        <option value="">不使用独立模型</option>
        {settings?.choices.map(c=><option key={c.endpoint} value={c.endpoint}>{c.label}</option>)}
      </select>
      <button type="button" disabled={enabled || busy || !settings}
        className="rounded-lg px-3 bg-indigo-600 text-white disabled:opacity-40" onClick={()=>void save()}>保存</button>
    </div>
    <div className="text-xs leading-5 text-zinc-500 space-y-1">
      {settings?.unavailable && <p className="text-amber-600">已选模型不可用或服务地址已改变，请重新选择。</p>}
      {!settings?.choices.length && settings && <p>请先在模型设置中启用支持图片输入的模型。</p>}
      {enabled && <p>如需更换读图模型，请先停用此插件。</p>}
      <p>启用后，纯文本主模型的新图片将发给所选服务。浏览器截图还需单独勾选授权。读图服务只接收图片和固定提示，主模型接收文字描述。</p>
      <p>每轮最多 4 次，每次最多输出 1024 Token。辅助请求可能单独计费，未计入主模型费用预算。</p>
    </div>
    {notice && <p role="status" className="text-xs">{notice}</p>}
  </section>;
}
