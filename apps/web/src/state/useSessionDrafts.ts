import { useCallback, useLayoutEffect, useRef, useState, type SetStateAction } from 'react';
import type { MessageAttachment } from '../api';
import type { SessionParams } from './sessionState';

type Draft = { input: string; attachments: MessageAttachment[]; uploads: number };
const empty: Draft = { input: '', attachments: [], uploads: 0 };
const restoreKey = 'o-agent:chat-tab';

export function useSessionDrafts({ sessions, sessionsLoaded }: SessionParams) {
  const [activeSessionId, select] = useState<string | null>(null);
  const [drafts, setDrafts] = useState(new Map<string | null, Draft>());
  const initialized = useRef(false);
  const setActiveSessionId = useCallback((id: string | null) => {
    initialized.current = true;
    select(id);
  }, []);

  // Restore only after the server has confirmed which sessions are accessible.
  useLayoutEffect(() => {
    if (!sessionsLoaded || initialized.current) return;
    initialized.current = true;
    try {
      const raw = sessionStorage.getItem(restoreKey);
      sessionStorage.removeItem(restoreKey);
      if (!raw) return;
      const snapshot = JSON.parse(raw);
      const available = new Set(sessions.map(s => s.id));
      const restored = new Map<string, Draft>();
      for (const [id, draft] of snapshot.drafts) {
        if (available.has(id) && typeof draft.input === 'string' && Array.isArray(draft.attachments))
          restored.set(id, { input: draft.input, attachments: draft.attachments, uploads: 0 });
      }
      setDrafts(restored);
      if (available.has(snapshot.id)) select(snapshot.id);
    } catch (error) { console.warn('无法恢复当前标签页', error); }
  }, [sessions, sessionsLoaded]);

  useLayoutEffect(() => {
    function snapshot() {
      if (!initialized.current) return;
      try {
        // Only this tab, only on navigation. Image bytes stay on the server.
        const saved = Array.from(drafts).filter(([id, d]) => id && (d.input || d.attachments.length));
        sessionStorage.setItem(restoreKey, JSON.stringify({ id: activeSessionId, drafts: saved },
          (key, value) => key === 'dataUrl' ? undefined : value));
      } catch (error) {
        console.warn('无法暂存会话草稿', error);
        try { sessionStorage.setItem(restoreKey, JSON.stringify({ id: activeSessionId, drafts: [] })); }
        catch (failure) { console.warn('无法暂存会话位置', failure); }
      }
    }
    window.addEventListener('pagehide', snapshot);
    return () => window.removeEventListener('pagehide', snapshot);
  }, [activeSessionId, drafts]);

  const updateDraft = useCallback((id: string | null, fn: (draft: Draft) => Draft) => {
    setDrafts(prev => {
      const next = new Map(prev);
      const value = fn(prev.get(id) ?? empty);
      if (value.input || value.attachments.length || value.uploads) next.set(id, value);
      else next.delete(id);
      return next;
    });
  }, []);
  const adoptDraft = useCallback((id: string) => {
    setDrafts(prev => {
      const draft = prev.get(null);
      if (!draft) return prev;
      const next = new Map(prev);
      next.delete(null);
      next.set(id, draft);
      return next;
    });
  }, []);
  const setInput = useCallback((input: string) => updateDraft(activeSessionId, d => ({ ...d, input })),
    [activeSessionId, updateDraft]);
  const setAttachments = useCallback((value: SetStateAction<MessageAttachment[]>) =>
    updateDraft(activeSessionId, d => ({ ...d, attachments: typeof value === 'function' ? value(d.attachments) : value })),
    [activeSessionId, updateDraft]);
  const draft = drafts.get(activeSessionId) ?? empty;
  return { activeSessionId, setActiveSessionId, input: draft.input, setInput, attachments: draft.attachments,
    setAttachments, uploadingFiles: draft.uploads > 0, updateDraft, adoptDraft, drafts };
}
