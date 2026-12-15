'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { APIError, request, type UserArtifact, type ConversationPermissionProfile } from './api';
import type { Provider } from './OApp';

export type SharedRecord = {
 conversationId: string; role: 'owner' | 'mirror'; state: string; revision: string; serverUrl?: string;
 conversation: { id: string; title: string; providerId: string; permissionProfile: ConversationPermissionProfile; executionPaused: boolean; updatedAt: string };
};
export type SharedFile = { path: string; artifactId: string; sha256: string; byteSize: number; localArtifactId?: string };
// History types are derived from the existing renderer contract at its boundary.
export type SharedSnapshot<C, T, E> = { conversation: C; turns: T[]; trace: E[]; files: SharedFile[]; state: string; revision: string; error?: string };
export const sharedStateLabel = (state: string): string => ({
 ready: '云端执行 · 已同步', running: '云端正在执行', syncing: '正在同步会话与产物…',
 preparing: '正在上传会话与工作区…', publishing: '正在确认云端会话…', awaiting_activation: '正在确认执行位置…',
 sync_error: '同步失败，正在重试', needs_reconciliation: '发送或执行结果需要核查',
}[state] ?? '正在读取同步状态…');
export const sharedStateShortLabel = (state: string): string => ({ready:'已同步',running:'执行中',syncing:'同步中',preparing:'上传中',publishing:'确认中',awaiting_activation:'确认中',sync_error:'同步失败',needs_reconciliation:'待核查'}[state] ?? '读取中');
export function useSharedConversations<C extends { id: string }, T, E>() {
 const [directoryError,setDirectoryError]=useState('');
 const [records, setRecords] = useState<Record<string, SharedRecord>>({});
 const [snapshots, setSnapshots] = useState<Record<string, SharedSnapshot<C, T, E>>>({});
 const epochs = useRef(new Map<string, number>());
 const pending = useRef(new Set<string>());
 const currentRecords = useRef(records);
 useEffect(() => { currentRecords.current = records; }, [records]);
 const refreshIndex = useCallback(async () => {
  const list = await request<SharedRecord[]>('/shared/conversations');
  if (!Array.isArray(list) || list.some(item => !item?.conversationId || item.conversation?.id !== item.conversationId)) throw new Error('云端会话目录格式无效，请更新服务器');
  setDirectoryError('');
  setRecords(Object.fromEntries(list.map(item => [item.conversationId, item])));
  return list;
 }, []);
 const markSyncing = useCallback((id: string) => {
  epochs.current.set(id, (epochs.current.get(id) ?? 0) + 1);
  setSnapshots(old => old[id] ? { ...old, [id]: { ...old[id], state: 'syncing', error: '' } } : old);
 }, []);
 const accept = useCallback((snapshot: SharedSnapshot<C, T, E>) => {
  const id = snapshot.conversation?.id;
  if (!id || !snapshot.revision || !Array.isArray(snapshot.files) || !Array.isArray(snapshot.turns) || !Array.isArray(snapshot.trace)) throw new Error('同步记录未能正确读回');
  setSnapshots(old => ({ ...old, [id]: snapshot }));
  return snapshot;
 }, []);
 const synchronize = useCallback(async (id: string) => {
  const epoch = epochs.current.get(id) ?? 0;
  const data = await request<SharedSnapshot<C, T, E>>(`/shared/conversations/${encodeURIComponent(id)}/sync`);
  if (epoch !== (epochs.current.get(id) ?? 0)) return null;
  // A failed sync may contain no snapshot yet. It still keeps dispatch blocked.
  if (!data.conversation?.id) throw new Error(data.error || '会话还未完成首次同步');
  return accept(data);
 }, [accept]);
 useEffect(() => {
  let stopped = false, supported = true, reading = false;
  const refresh = async () => {
   if (!supported || reading) return; reading = true;
   try { await refreshIndex(); }
   catch (error) { if (error instanceof APIError && error.status === 404) supported = false; else if (!stopped) setDirectoryError(error instanceof Error ? error.message : '云端会话目录读取失败'); }
   finally { reading = false; }
  };
  const sync = async () => {
   for (const id of Object.keys(currentRecords.current)) {
    if (stopped || pending.current.has(id)) continue;
    pending.current.add(id);
    void synchronize(id).catch(error => {
     if (!stopped) setSnapshots(old => old[id] ? { ...old, [id]: { ...old[id], state: 'sync_error', error: error instanceof Error ? error.message : '同步失败' } } : old);
    }).finally(() => pending.current.delete(id));
   }
  };
  const initial = setTimeout(() => void refresh().then(sync), 0);
  const directoryTimer = setInterval(() => void refresh(), 5000);
  const syncTimer = setInterval(() => void sync(), 2500);
  return () => { stopped = true; clearTimeout(initial); clearInterval(directoryTimer); clearInterval(syncTimer); };
 }, [refreshIndex, synchronize]);
 const publish = useCallback(async (id: string, providerId: string) => {
  markSyncing(id);
  try {
   const snapshot = await request<SharedSnapshot<C, T, E>>(`/shared/conversations/${encodeURIComponent(id)}/publish`, { method: 'POST', body: JSON.stringify({ providerId }) });
   accept(snapshot); await refreshIndex(); return snapshot;
  } catch (error) {
   try { await refreshIndex(); }
   catch (readbackError) { throw new Error(`${error instanceof Error ? error.message : '上传失败'}；无法读回当前同步状态：${readbackError instanceof Error ? readbackError.message : '连接失败'}`); }
   throw error;
  }
 }, [accept, markSyncing, refreshIndex]);
 const create = useCallback(async (providerId: string, permissionProfile: ConversationPermissionProfile, key: string) => {
  const snapshot = await request<SharedSnapshot<C, T, E>>('/shared/conversations', { method: 'POST', headers: { 'Idempotency-Key': key }, body: JSON.stringify({ providerId, permissionProfile, title: '新对话' }) });
  accept(snapshot); await refreshIndex(); return snapshot;
 }, [accept, refreshIndex]);
 const send = useCallback(async (snapshot: SharedSnapshot<C, T, E>, content: string, artifacts: UserArtifact[], key: string) => {
  if (snapshot.state !== 'ready') throw new Error('会话与产物尚未同步完成，消息未发送');
  markSyncing(snapshot.conversation.id);
  const receipt = await request<{ conversationId: string; turnId: string; status: string }>(`/shared/conversations/${encodeURIComponent(snapshot.conversation.id)}/messages`, {
   method: 'POST', headers: { 'Idempotency-Key': key }, body: JSON.stringify({ content, revision: snapshot.revision, artifactIds: artifacts.map(item => item.id) }),
  });
  if (receipt.conversationId !== snapshot.conversation.id || !['running', 'queued'].includes(receipt.status)) throw new Error('云端未确认此会话的发送状态');
  return receipt;
 }, [markSyncing]);
 const settings = useCallback(async (snapshot: SharedSnapshot<C, T, E>, change: { providerId?: string; profile?: ConversationPermissionProfile }) => {
  if (snapshot.state !== 'ready') throw new Error('请等会话与产物同步完成后修改设置');
  markSyncing(snapshot.conversation.id);
  const result = await request<SharedSnapshot<C, T, E>>(`/shared/conversations/${encodeURIComponent(snapshot.conversation.id)}/settings`, { method: 'PUT', body: JSON.stringify({ revision: snapshot.revision, ...change }) });
  return accept(result);
 }, [accept, markSyncing]);
 const operation = useCallback(async <R,>(id: string, input: Record<string, unknown>, key: string): Promise<R> => {
  markSyncing(id);
  const result = await request<R>(`/shared/conversations/${encodeURIComponent(id)}/operations`, { method: 'POST', headers: { 'Idempotency-Key': key }, body: JSON.stringify(input) });
  await refreshIndex(); await synchronize(id); return result;
 }, [markSyncing, refreshIndex, synchronize]);
 const catalog = useCallback(() => request<Provider[]>('/shared/catalog'), []);
 return { directoryError, records, snapshots, refreshIndex, synchronize, publish, create, send, settings, operation, catalog };
}
