import { useCallback, useEffect, useRef, useState } from 'react';
import {
  apiFetch, permissionLabels, type ChatMessageItem, type ChatSession, type PermissionProfile,
} from '../api';
import { type SessionState, type SessionParams } from './sessionState';
import { type SessionStream } from './sessionStream';
import { type SessionTurns } from './sessionTurns';

export function useSessionActions(params: SessionParams, state: SessionState, { loadSessionDetail }: SessionStream, { handleStop }: SessionTurns) {
  const {
    health, nodes, cloudLink, setSessions, refreshGlobal, forceOpenDrawerTab, showToast,
  } = params;
  const {
    activeSessionId, setActiveSessionId, setMessages, setContextStats, compacting, setCompacting,
    selectedProviderId, selectedModel, setSelectedProviderId, setSelectedModel, setTurnEffort,
    composerDefaultsRef, persistComposerDefaults, resolveEffortForModel,
    setDefaultPermission, streaming, setLastCompactSavings,
    activeSessionIdRef, activeSession,
  } = state;

  const handleFork = useCallback(
    async (messageId: string) => {
      if (!activeSessionId || streaming) return;
      try {
        const res = await apiFetch<{
          session: ChatSession;
          messageCount: number;
          restoredFromCheckpoint: boolean;
        }>(`/api/v2/sessions/${activeSessionId}/fork`, {
          method: 'POST',
          body: JSON.stringify({ messageId }),
        });
        await refreshGlobal();
        setActiveSessionId(res.session.id);
        showToast(
          `已创建独立分支会话（保留 ${res.messageCount} 条消息${
            res.restoredFromCheckpoint ? '与该步工作区快照' : ''
          }，原会话不受影响）`,
        );
      } catch (err) {
        showToast(err instanceof Error ? err.message : String(err), true);
      }
    },
    [activeSessionId, streaming, refreshGlobal, showToast],
  );

  const handleRewind = useCallback(
    async (messageId: string) => {
      if (!activeSessionId || streaming) return;
      try {
        const res = await apiFetch<{ messages: ChatMessageItem[]; restoredFiles: boolean }>(
          `/api/v2/sessions/${activeSessionId}/rewind`,
          { method: 'POST', body: JSON.stringify({ messageId }) },
        );
        setMessages(res.messages);
        void loadSessionDetail(activeSessionId);
        showToast(res.restoredFiles ? '已撤回该轮对话并还原工作区文件快照' : '已撤回该轮对话');
      } catch (err) {
        showToast(err instanceof Error ? err.message : String(err), true);
      }
    },
    [activeSessionId, streaming, loadSessionDetail, showToast],
  );

  const [savingCompressAt, setSavingCompressAt] = useState(false);
  const handleCompressAt = useCallback(async (compressAt: number | null) => {
    if (!activeSessionId || savingCompressAt) return;
    setSavingCompressAt(true);
    try {
      const { session } = await apiFetch<{ session: ChatSession }>(`/api/v2/sessions/${activeSessionId}`, {
        method: 'PATCH', body: JSON.stringify({ compressAt }),
      });
      if (session.compressAt !== compressAt) throw new Error('压缩阈值未生效');
      setSessions(prev => prev.map(s => s.id === session.id ? { ...s, compressAt: session.compressAt } : s));
      if (activeSessionIdRef.current === session.id) {
        if (session.compressAt != null) {
          setContextStats(prev => prev ? { ...prev, compressAt: session.compressAt! } : prev);
        } else {
          void loadSessionDetail(session.id);
        }
        showToast(compressAt === null ? '已恢复跟随模型' : `当前会话将在 ${compressAt}% 时自动压缩`);
      }
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), true);
    } finally {
      setSavingCompressAt(false);
    }
  }, [activeSessionId, savingCompressAt, setSessions, showToast]);

  const pendingCompactions = useRef(new Map<string, string | undefined>());
  const compactNow = useCallback(async (activeSessionId: string, focus?: string) => {
    if (compacting) return;
    if (!activeSessionId) {
      showToast('请先打开有历史消息的会话');
      return;
    }
    setCompacting(true);
    try {
      const res = await apiFetch<{
        compacted: boolean;
        beforeTokens: number;
        afterTokens: number;
        savedTokens?: number;
        savedPercent?: number;
        method?: string;
      }>(
        `/api/v2/sessions/${activeSessionId}/compact`,
        { method: 'POST', body: JSON.stringify({ focus, keepRecentCount: 0 }) },
      );
      if (activeSessionIdRef.current !== activeSessionId) return;
      await loadSessionDetail(activeSessionId);
      if (res.compacted) {
        const savedTokens = res.savedTokens ?? Math.max(0, res.beforeTokens - res.afterTokens);
        const savedPercent =
          res.savedPercent ?? (res.beforeTokens > 0 ? Math.round((savedTokens / res.beforeTokens) * 100) : 0);
        setLastCompactSavings({
          beforeTokens: res.beforeTokens,
          afterTokens: res.afterTokens,
          savedTokens,
          savedPercent,
        });
        const label = res.method === 'observation_masking'
          ? '已批量折叠旧工具输出'
          : res.method === 'model'
            ? '已压缩早期对话'
            : '已完成上下文整理';
        showToast(`${label}（${res.beforeTokens} -> ${res.afterTokens} tokens，节省 ${savedPercent}%）`);
      } else {
        showToast('没有新的完整对话可压缩，已有摘要和原始记录已保留');
      }
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), true);
    } finally {
      setCompacting(false);
    }
  }, [compacting, loadSessionDetail, showToast]);

  const handleCompact = useCallback(async (focus?: string) => {
    if (!activeSessionId) return showToast('请先打开有历史消息的会话');
    if (streaming || activeSession?.status === 'running') {
      pendingCompactions.current.set(activeSessionId, focus);
      showToast('已安排压缩，本轮结束后自动执行');
      return;
    }
    await compactNow(activeSessionId, focus);
  }, [activeSessionId, activeSession?.status, streaming, compactNow, showToast]);

  useEffect(() => {
    if (compacting) return;
    for (const [id, focus] of pendingCompactions.current) {
      const session = params.sessions.find(s => s.id === id);
      if (!session || (id === activeSessionId && streaming) ||
          !['idle', 'interrupted', 'budget_exhausted', 'error'].includes(session.status)) continue;
      pendingCompactions.current.delete(id);
      void compactNow(id, focus);
      break;
    }
  }, [params.sessions, activeSessionId, streaming, compacting, compactNow]);

  const handleChangePermission = useCallback(
    async (profile: PermissionProfile) => {
      if (!activeSession) {
        setDefaultPermission(profile);
        return;
      }
      try {
        const res = await apiFetch<{ session: ChatSession }>(`/api/v2/sessions/${activeSession.id}`, {
          method: 'PATCH',
          body: JSON.stringify({ permissionProfile: profile }),
        });
        setSessions((prev) => prev.map((s) => (s.id === res.session.id ? res.session : s)));
        if (res.session.permissionProfile !== profile) throw new Error('权限更新未生效');
        setDefaultPermission(res.session.permissionProfile);
        showToast(`已切换至${permissionLabels[res.session.permissionProfile]}`);
      } catch (err) {
        showToast(err instanceof Error ? err.message : String(err), true);
      }
    },
    [activeSession, setSessions, showToast],
  );

  const handleSummarizeNote = useCallback(async () => {
    if (!activeSessionId) return;
    try {
      await apiFetch(`/api/v2/sessions/${activeSessionId}/summarize-note`, { method: 'POST' });
      await refreshGlobal();
      showToast('已保存候选笔记，请在「记忆与知识」中核对后启用');
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), true);
    }
  }, [activeSessionId, refreshGlobal, showToast]);

  const handleSwitchNode = useCallback(
    async (targetNodeId: string) => {
      if (!activeSession || targetNodeId === activeSession.executionNodeId) return;
      try {
        const res = await apiFetch<{ session: ChatSession }>(`/api/v2/sessions/${activeSession.id}`, {
          method: 'PATCH',
          body: JSON.stringify({ executionNodeId: targetNodeId }),
        });
        setSessions((prev) => prev.map((s) => (s.id === res.session.id ? res.session : s)));
        const targetName = nodes.find((n) => n.nodeId === targetNodeId)?.name ?? targetNodeId;
        showToast(`已切换执行设备为：${targetName}`);
      } catch (err) {
        showToast(err instanceof Error ? err.message : String(err), true);
      }
    },
    [activeSession, nodes, setSessions, showToast],
  );

  const handleHandoff = useCallback(async () => {
    if (!activeSession) return;
    try {
      const pushCloud = health?.runtime.kind === 'local' && cloudLink?.state === 'connected';
      const target = nodes.find((n) => n.nodeId !== activeSession.executionNodeId) ?? nodes[0];
      const res = await apiFetch<{
        mode?: 'push_to_cloud' | 'local_clone';
        session: ChatSession;
        remoteUrl?: string;
        fileCount: number;
        importedToolCount?: number;
      }>(`/api/v2/sessions/${activeSession.id}/handoff`, {
        method: 'POST',
        body: JSON.stringify(
          pushCloud ? { mode: 'push_to_cloud' } : { mode: 'local_clone', targetNodeId: target?.nodeId },
        ),
      });
      if (res.mode === 'push_to_cloud') {
        showToast(
          `已将对话、${res.fileCount} 个工作区文件${
            res.importedToolCount ? `与 ${res.importedToolCount} 个自定义工具` : ''
          }同步到云端，打开 ${res.remoteUrl} 即可继续！`,
        );
      } else {
        await refreshGlobal();
        setActiveSessionId(res.session.id);
        showToast(`已将对话与 ${res.fileCount} 个工作区文件复制到新会话，历史检查点不随迁移复制`);
      }
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), true);
    }
  }, [activeSession, health?.runtime.kind, cloudLink?.state, nodes, refreshGlobal, showToast]);

  const handleSaveWorkspace = useCallback(
    async (dir: string) => {
      const clean = dir.trim();
      if (!activeSession || !clean) return;
      try {
        const res = await apiFetch<{ session: ChatSession }>(`/api/v2/sessions/${activeSession.id}`, {
          method: 'PATCH',
          body: JSON.stringify({ workspaceDir: clean }),
        });
        setSessions((prev) => prev.map((s) => (s.id === res.session.id ? res.session : s)));
        const confirmed = await apiFetch<{ session: ChatSession }>(`/api/v2/sessions/${activeSession.id}`);
        if (confirmed.session.workspaceDir !== res.session.workspaceDir) throw Error('未能确认工作区目录');
        if (activeSessionIdRef.current === activeSession.id) await loadSessionDetail(activeSession.id);
        showToast(`工作区已切换至 ${res.session.workspaceDir}`);
      } catch (err) {
        showToast(err instanceof Error ? err.message : String(err), true);
      }
    },
    [activeSession, setSessions, loadSessionDetail, showToast],
  );

  const handleSelectModel = useCallback(
    (provId: string, modelId: string) => {
      setSelectedProviderId(provId);
      setSelectedModel(modelId);
      const nextEffort = resolveEffortForModel(provId, modelId);
      setTurnEffort(nextEffort);
      const key = `${provId}::${modelId}`;
      const nextByModel = { ...composerDefaultsRef.current.effortByModel };
      if (nextEffort) nextByModel[key] = nextEffort;
      persistComposerDefaults({
        providerId: provId,
        model: modelId,
        effort: nextEffort,
        effortByModel: nextByModel,
      });
      if (activeSession) {
        const targetId = activeSession.id;
        void apiFetch<{ session: ChatSession }>(`/api/v2/sessions/${targetId}`, {
          method: 'PATCH',
          body: JSON.stringify({ providerId: provId, model: modelId }),
        })
          .then((res) => {
            setSessions((prev) => prev.map((s) => (s.id === res.session.id ? res.session : s)));
            if (activeSessionIdRef.current === targetId) void loadSessionDetail(targetId);
          })
          .catch((error) => {
            showToast(String(error), true);
            if (activeSessionIdRef.current === targetId) void loadSessionDetail(targetId);
          });
      }
    },
    [
      activeSession,
      setSessions,
      loadSessionDetail,
      showToast,
      resolveEffortForModel,
      persistComposerDefaults,
      composerDefaultsRef,
      setSelectedProviderId,
      setSelectedModel,
      setTurnEffort,
      activeSessionIdRef,
    ],
  );

  const handleSelectEffort = useCallback(
    (effortVal: string) => {
      const clean = effortVal === 'auto' ? '' : effortVal;
      setTurnEffort(clean);
      if (selectedProviderId && selectedModel) {
        const key = `${selectedProviderId}::${selectedModel}`;
        const nextByModel = { ...composerDefaultsRef.current.effortByModel };
        if (clean) nextByModel[key] = clean;
        else delete nextByModel[key];
        persistComposerDefaults({
          providerId: selectedProviderId,
          model: selectedModel,
          effort: clean,
          effortByModel: nextByModel,
        });
      }
    },
    [selectedProviderId, selectedModel, setTurnEffort, persistComposerDefaults, composerDefaultsRef],
  );

  const handleRenameSession = useCallback(
    async (id: string, title: string) => {
      const clean = title.trim();
      if (!clean) return;
      try {
        const res = await apiFetch<{ session: ChatSession }>(`/api/v2/sessions/${id}`, {
          method: 'PATCH',
          body: JSON.stringify({ title: clean }),
        });
        if (res.session.title !== clean) throw new Error('会话标题未生效');
        setSessions((prev) => prev.map((s) => (s.id === res.session.id ? res.session : s)));
      } catch (err) {
        showToast(err instanceof Error ? err.message : String(err), true);
      }
    },
    [setSessions, showToast],
  );

  const handleDeleteSession = useCallback(
    async (id: string) => {
      try {
        if (activeSessionId === id && streaming) {
          await handleStop();
        }
        await apiFetch(`/api/v2/sessions/${id}`, { method: 'DELETE' });
        setSessions((prev) => prev.filter((s) => s.id !== id));
        state.updateDraft(id, () => ({ input: '', attachments: [], uploads: 0 }));
        if (activeSessionId === id) {
          setActiveSessionId(null);
          setMessages([]);
        }
      } catch (err) {
        showToast(err instanceof Error ? err.message : String(err), true);
      }
    },
    [activeSessionId, streaming, handleStop, setSessions, showToast],
  );

  const handleOpenBranchDrawer = useCallback(() => {
    forceOpenDrawerTab('insights');
  }, [forceOpenDrawerTab]);


  return {
    handleFork, handleRewind, handleCompressAt, handleCompact, handleChangePermission,
    handleSummarizeNote, handleSwitchNode, handleHandoff, handleSaveWorkspace, handleSelectModel,
    handleSelectEffort, handleRenameSession, handleDeleteSession, handleOpenBranchDrawer, savingCompressAt,
  };
}
