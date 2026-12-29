import type {
  A2AAgentCard,
  A2APeerRecord,
  A2ATaskSummary,
  DeploymentHealthSummary,
  EvalSuiteSummary,
  EvolutionInboxDecision,
  EvolutionInboxItem,
  GitCommitRequest,
  GitFileDiff,
  GitStatusSummary,
  LspDiagnosticItem,
  MemoryRecord,
  MemoryScope,
  SubagentRoleProfile,
  SubagentTaskView,
} from '@harness/api-contracts';
import { apiFetch } from '../api';
import { contractPreviewStore, isContractMockEnabled } from './contractMock';

export type DataSourceKind = 'live' | 'contract_preview' | 'unavailable' | 'auth_required';

export interface DomainResult<T> {
  data: T;
  source: DataSourceKind;
}

async function fetchWithContractFallback<T>(
  fetcher: () => Promise<T>,
  previewFactory: () => T,
  emptyFallback: T,
): Promise<DomainResult<T>> {
  if (isContractMockEnabled()) {
    return { data: previewFactory(), source: 'contract_preview' };
  }
  try {
    const data = await fetcher();
    return { data, source: 'live' };
  } catch (err) {
    const msg = err instanceof Error ? err.message : '';
    if (msg.includes('Bearer required') || msg.includes('401') || msg.includes('Unauthorized')) {
      return { data: emptyFallback, source: 'auth_required' };
    }
    if (
      msg.includes('404') ||
      msg.includes('Not Found') ||
      msg.includes('插件未启用') ||
      msg.includes('请在工作区所在节点执行')
    ) {
      return { data: emptyFallback, source: 'unavailable' };
    }
    throw err;
  }
}

export interface WorkspaceProjectContextView {
  rulesFile?: string | null;
  rulesContent?: string;
  skills: Array<{
    name: string;
    description: string;
    relPath: string;
    scope: 'workspace' | 'global';
  }>;
}

export const workspaceContextApi = {
  async getContext(sessionId: string): Promise<WorkspaceProjectContextView> {
    try {
      return await apiFetch<WorkspaceProjectContextView>(
        `/api/v2/sessions/${encodeURIComponent(sessionId)}/workspace-context`,
      );
    } catch {
      return { rulesFile: null, skills: [] };
    }
  },
};

export const gitApi = {
  async getStatus(sessionId: string): Promise<DomainResult<GitStatusSummary>> {
    return fetchWithContractFallback(
      () => apiFetch<GitStatusSummary>(`/api/v2/sessions/${encodeURIComponent(sessionId)}/git/status`),
      () => ({ ...contractPreviewStore.gitStatus, files: [...contractPreviewStore.gitStatus.files] }),
      { isGitRepo: false, branch: '', ahead: 0, behind: 0, clean: true, files: [] },
    );
  },

  async getDiff(sessionId: string, relPath?: string): Promise<DomainResult<GitFileDiff[]>> {
    const query = relPath ? `?path=${encodeURIComponent(relPath)}` : '';
    return fetchWithContractFallback(
      async () => {
        const res = await apiFetch<{ diffs: GitFileDiff[] }>(
          `/api/v2/sessions/${encodeURIComponent(sessionId)}/git/diff${query}`,
        );
        return res.diffs ?? [];
      },
      () => {
        if (relPath) {
          const hit = contractPreviewStore.gitDiffs[relPath];
          return hit ? [hit] : [];
        }
        return Object.values(contractPreviewStore.gitDiffs);
      },
      [],
    );
  },

  async getDiagnostics(sessionId: string): Promise<DomainResult<LspDiagnosticItem[]>> {
    return fetchWithContractFallback(
      async () => {
        const res = await apiFetch<{ diagnostics: LspDiagnosticItem[] }>(
          `/api/v2/sessions/${encodeURIComponent(sessionId)}/lsp/diagnostics`,
        );
        return res.diagnostics ?? [];
      },
      () => [...contractPreviewStore.diagnostics],
      [],
    );
  },

  async revertFile(sessionId: string, relPath: string): Promise<DomainResult<{ ok: boolean }>> {
    if (isContractMockEnabled()) {
      contractPreviewStore.gitStatus.files = contractPreviewStore.gitStatus.files.filter(
        (f) => f.relPath !== relPath,
      );
      delete contractPreviewStore.gitDiffs[relPath];
      contractPreviewStore.gitStatus.clean = contractPreviewStore.gitStatus.files.length === 0;
      return { data: { ok: true }, source: 'contract_preview' };
    }
    const res = await apiFetch<{ ok: boolean }>(
      `/api/v2/sessions/${encodeURIComponent(sessionId)}/git/revert`,
      { method: 'POST', body: JSON.stringify({ relPath }) },
    );
    return { data: res, source: 'live' };
  },

  async commit(sessionId: string, req: GitCommitRequest): Promise<DomainResult<{ ok: boolean; commitSha?: string }>> {
    if (isContractMockEnabled()) {
      contractPreviewStore.gitStatus.files = [];
      contractPreviewStore.gitDiffs = {};
      contractPreviewStore.gitStatus.clean = true;
      contractPreviewStore.gitStatus.ahead += 1;
      return { data: { ok: true, commitSha: 'preview7a' }, source: 'contract_preview' };
    }
    const res = await apiFetch<{ ok: boolean; commitSha?: string }>(
      `/api/v2/sessions/${encodeURIComponent(sessionId)}/git/commit`,
      { method: 'POST', body: JSON.stringify(req) },
    );
    return { data: res, source: 'live' };
  },
};

export const agentsApi = {
  async listRoles(): Promise<DomainResult<SubagentRoleProfile[]>> {
    return fetchWithContractFallback(
      async () => {
        const res = await apiFetch<{ roles: SubagentRoleProfile[] }>('/api/v2/agents/roles');
        return res.roles ?? [];
      },
      () => [...contractPreviewStore.roles],
      [],
    );
  },

  async saveRole(
    role: Omit<SubagentRoleProfile, 'updatedAt'>,
    isUpdate = false,
  ): Promise<DomainResult<SubagentRoleProfile>> {
    if (isContractMockEnabled()) {
      const next: SubagentRoleProfile = { ...role, updatedAt: new Date().toISOString() };
      const idx = contractPreviewStore.roles.findIndex((r) => r.id === next.id);
      if (idx >= 0) contractPreviewStore.roles[idx] = next;
      else contractPreviewStore.roles.unshift(next);
      return { data: next, source: 'contract_preview' };
    }
    const url = isUpdate ? `/api/v2/agents/roles/${encodeURIComponent(role.id)}` : '/api/v2/agents/roles';
    const res = await apiFetch<{ role: SubagentRoleProfile }>(url, {
      method: isUpdate ? 'PUT' : 'POST',
      body: JSON.stringify(role),
    });
    return { data: res.role, source: 'live' };
  },

  async deleteRole(id: string): Promise<void> {
    if (isContractMockEnabled()) {
      contractPreviewStore.roles = contractPreviewStore.roles.filter((r) => r.id !== id);
      return;
    }
    await apiFetch(`/api/v2/agents/roles/${encodeURIComponent(id)}`, { method: 'DELETE' });
  },

  async listSessionTasks(sessionId: string): Promise<DomainResult<SubagentTaskView[]>> {
    return fetchWithContractFallback(
      async () => {
        const res = await apiFetch<{ tasks: SubagentTaskView[] }>(
          `/api/v2/sessions/${encodeURIComponent(sessionId)}/subagents`,
        );
        return res.tasks ?? [];
      },
      () => contractPreviewStore.subagentTasks.map((t) => ({ ...t, sessionId })),
      [],
    );
  },
};

export const memoryApi = {
  async listMemories(scope?: MemoryScope, workspaceDir?: string): Promise<DomainResult<MemoryRecord[]>> {
    const params = new URLSearchParams();
    if (scope) params.set('scope', scope);
    if (workspaceDir) params.set('workspaceDir', workspaceDir);
    const qs = params.toString() ? `?${params.toString()}` : '';
    return fetchWithContractFallback(
      async () => {
        const res = await apiFetch<{ memories: MemoryRecord[] }>(`/api/v2/memory${qs}`);
        return res.memories ?? [];
      },
      () =>
        contractPreviewStore.memories.filter((m) => (!scope || m.scope === scope)),
      [],
    );
  },

  async saveMemory(input: {
    id?: string;
    scope: MemoryScope;
    title: string;
    content: string;
    tags: string[];
    enabled?: boolean;
    workspaceDir?: string;
  }): Promise<DomainResult<MemoryRecord>> {
    if (isContractMockEnabled()) {
      const now = new Date().toISOString();
      const record: MemoryRecord = {
        id: input.id ?? `mem_${Date.now().toString(36)}`,
        scope: input.scope,
        title: input.title,
        content: input.content,
        tags: input.tags,
        enabled: input.enabled ?? true,
        source: 'manual',
        confidence: 1,
        hits: 0,
        createdAt: now,
        updatedAt: now,
      };
      const idx = contractPreviewStore.memories.findIndex((m) => m.id === record.id);
      if (idx >= 0) contractPreviewStore.memories[idx] = { ...contractPreviewStore.memories[idx], ...record };
      else contractPreviewStore.memories.unshift(record);
      return { data: record, source: 'contract_preview' };
    }
    if (input.id) {
      const res = await apiFetch<{ memory: MemoryRecord }>(`/api/v2/memory/${encodeURIComponent(input.id)}`, {
        method: 'PATCH',
        body: JSON.stringify({
          title: input.title,
          content: input.content,
          tags: input.tags,
          enabled: input.enabled,
        }),
      });
      return { data: res.memory, source: 'live' };
    }
    const res = await apiFetch<{ memory: MemoryRecord }>('/api/v2/memory', {
      method: 'POST',
      body: JSON.stringify(input),
    });
    return { data: res.memory, source: 'live' };
  },

  async deleteMemory(id: string): Promise<void> {
    if (isContractMockEnabled()) {
      contractPreviewStore.memories = contractPreviewStore.memories.filter((m) => m.id !== id);
      return;
    }
    await apiFetch(`/api/v2/memory/${encodeURIComponent(id)}`, { method: 'DELETE' });
  },

  async listEvolutionInbox(workspaceDir?: string): Promise<DomainResult<EvolutionInboxItem[]>> {
    const qs = workspaceDir ? `?workspaceDir=${encodeURIComponent(workspaceDir)}` : '';
    return fetchWithContractFallback(
      async () => {
        const res = await apiFetch<{ items: EvolutionInboxItem[] }>(`/api/v2/evolution/inbox${qs}`);
        return res.items ?? [];
      },
      () => [...contractPreviewStore.evolutionInbox],
      [],
    );
  },

  async decideInboxItem(id: string, decision: EvolutionInboxDecision): Promise<DomainResult<{ ok: boolean }>> {
    if (isContractMockEnabled()) {
      contractPreviewStore.evolutionInbox = contractPreviewStore.evolutionInbox.map((item) =>
        item.id === id
          ? {
              ...item,
              status: decision.action === 'accept' ? 'accepted' : 'dismissed',
              resolvedAt: new Date().toISOString(),
            }
          : item,
      );
      return { data: { ok: true }, source: 'contract_preview' };
    }
    const res = await apiFetch<{ item?: EvolutionInboxItem; ok?: boolean }>(
      `/api/v2/evolution/inbox/${encodeURIComponent(id)}/decision`,
      {
        method: 'POST',
        body: JSON.stringify(decision),
      },
    );
    return { data: { ok: Boolean(res.item ?? res.ok) }, source: 'live' };
  },
};

export const a2aApi = {
  async getOverview(): Promise<
    DomainResult<{ card: A2AAgentCard | null; peers: A2APeerRecord[]; tasks: A2ATaskSummary[] }>
  > {
    return fetchWithContractFallback(
      async () => {
        const [card, peersRes, tasksRes] = await Promise.all([
          apiFetch<A2AAgentCard>('/.well-known/agent-card.json').catch(() => null),
          apiFetch<{ peers: A2APeerRecord[] }>('/api/v2/a2a/peers'),
          apiFetch<{ tasks: A2ATaskSummary[] }>('/api/v2/a2a/tasks').catch(() => ({ tasks: [] })),
        ]);
        return { card, peers: peersRes.peers ?? [], tasks: tasksRes.tasks ?? [] };
      },
      () => ({
        card: contractPreviewStore.localAgentCard,
        peers: [...contractPreviewStore.a2aPeers],
        tasks: [...contractPreviewStore.a2aTasks],
      }),
      { card: null, peers: [], tasks: [] },
    );
  },

  async addPeer(input: { name?: string; agentCardUrl: string; token?: string }): Promise<DomainResult<A2APeerRecord>> {
    if (isContractMockEnabled()) {
      const peer: A2APeerRecord = {
        id: `peer_${Date.now().toString(36)}`,
        name: input.name || 'Remote Agent',
        agentCardUrl: input.agentCardUrl,
        enabled: true,
        hasAuthToken: Boolean(input.token),
        status: 'connected',
        updatedAt: new Date().toISOString(),
      };
      contractPreviewStore.a2aPeers.unshift(peer);
      return { data: peer, source: 'contract_preview' };
    }
    const res = await apiFetch<{ peer: A2APeerRecord }>('/api/v2/a2a/peers', {
      method: 'POST',
      body: JSON.stringify({
        agentCardUrl: input.agentCardUrl,
        authToken: input.token,
        enabled: true,
      }),
    });
    return { data: res.peer, source: 'live' };
  },

  async deletePeer(id: string): Promise<void> {
    if (isContractMockEnabled()) {
      contractPreviewStore.a2aPeers = contractPreviewStore.a2aPeers.filter((p) => p.id !== id);
      return;
    }
    await apiFetch(`/api/v2/a2a/peers/${encodeURIComponent(id)}`, { method: 'DELETE' });
  },
};

export const evalApi = {
  async getOverview(
    runtimeKind: 'cloud' | 'local',
  ): Promise<DomainResult<{ suites: EvalSuiteSummary[]; health: DeploymentHealthSummary | null }>> {
    return fetchWithContractFallback(
      async () => {
        const [suitesRes, health] = await Promise.all([
          apiFetch<{ suites: EvalSuiteSummary[] }>('/api/v2/eval/suites'),
          apiFetch<DeploymentHealthSummary>('/api/v2/eval/health').catch(() => null),
        ]);
        return { suites: suitesRes.suites ?? [], health };
      },
      () => ({
        suites: [...contractPreviewStore.evalSuites],
        health: contractPreviewStore.deploymentHealth(runtimeKind),
      }),
      { suites: [], health: null },
    );
  },
};
