'use client';

import { useState } from 'react';
import { createPortal } from 'react-dom';
import { X } from 'lucide-react';
import type { Provider } from './OApp';
import { useDialogA11y } from './useDialogA11y';

export default function ShareConversationDialog({ title, providers, onClose, onPublish }: {
 title: string; providers: Provider[]; onClose: () => void; onPublish: (providerId: string) => Promise<void>;
}) {
 const ref = useDialogA11y(onClose);
 const [providerId, setProviderId] = useState('');
 const [busy, setBusy] = useState(false), [error, setError] = useState('');
 async function publish() {
  if (!providerId) { setError('请选择云端实际配置的模型'); return; }
  setBusy(true); setError('');
  try { await onPublish(providerId); onClose(); }
  catch (cause) { setError(cause instanceof Error ? cause.message : '会话同步失败'); }
  finally { setBusy(false); }
 }
 return createPortal(<div className="modal-backdrop" onClick={() => { if (!busy) onClose(); }}>
  <section ref={ref} role="dialog" aria-modal="true" aria-labelledby="share-conversation-title" tabIndex={-1} className="device-account-dialog" onClick={event => event.stopPropagation()}>
   <div className="device-account-heading"><h2 id="share-conversation-title">在云端继续</h2><button type="button" className="icon-button" aria-label="关闭" disabled={busy} onClick={onClose}><X size={18} /></button></div>
   <p>{title}</p>
   <p>同步聊天记录和当前工作区后，此会话一直由云端执行。本地和手机自动查看同一份结果，产物会同步到本地缓存。</p>
   <label>云端模型<select value={providerId} disabled={busy} onChange={event => setProviderId(event.target.value)}><option value="">请选择云端模型</option>{providers.map(provider => <option key={provider.id} value={provider.id}>{provider.name} · {provider.model}</option>)}</select></label>
   {error && <p role="alert" className="device-account-error">{error}</p>}
   <button type="button" className="auth-primary" disabled={busy || !providers.length} onClick={() => void publish()}>{busy ? '正在同步并确认云端…' : '同步并在云端继续'}</button>
  </section>
 </div>, document.body);
}
