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
  MemoryCardKind,
  MemoryLifecycleStatus,
  MemoryRecord,
  MemoryScope,
  RecallMemoryRequest,
  RecallMemoryResult,
  SubagentRoleProfile,
  SubagentTaskView,
} from '@harness/api-contracts';
import { ApiError, apiFetch, fetchDomain, getAuthToken, getDomain, type DomainResult } from './httpClient';
import type { ChatSession, PlanStep } from '../api';

export interface CheckpointFileChange {
  path: string;
  kind: 'modified' | 'added_since_checkpoint' | 'deleted_since_checkpoint';
}

export interface CheckpointFilesPreview {
  ok: true;
  checkpointId: string;
  createdAt: string;
  workspaceTreeHash: string;
  snapshotFileCount: number;
  changes: CheckpointFileChange[];
}

export interface RollbackSelectedPathsResult {
  ok: boolean;
  status: 'restored' | 'conflict';
  checkpointId?: string;
  error?: string;
  conflicts: string[];
  restoredPaths: string[];
  removedPaths: string[];
  preservedCount: number;
  verifiedDigests: Record<string, string | null>;
}

const checkpointPath = (sessionId: string, checkpointId: string) =>
  `/api/v2/sessions/${encodeURIComponent(sessionId)}/checkpoints/${encodeURIComponent(checkpointId)}`;

export function previewCheckpointFiles(sessionId: string, checkpointId: string): Promise<CheckpointFilesPreview> {
  return apiFetch<CheckpointFilesPreview>(`${checkpointPath(sessionId, checkpointId)}/files`);
}

export async function rollbackCheckpointPaths(
  sessionId: string, checkpointId: string, paths: string[], force?: boolean,
): Promise<RollbackSelectedPathsResult> {
  // authFetch converts non-2xx bodies to a single message, losing the conflict paths.
  const token = getAuthToken();
  const headers = new Headers({ 'Content-Type': 'application/json' });
  if (token) headers.set('Authorization', `Bearer ${token}`);
  const response = await fetch(`${checkpointPath(sessionId, checkpointId)}/rollback-paths`, {
    method: 'POST', headers, body: JSON.stringify({ paths, force }),
  });
  const result: RollbackSelectedPathsResult = await response.json();
  if (response.status === 409 && result.ok === false && result.status === 'conflict' &&
      Array.isArray(result.conflicts) && result.conflicts.length) return result;
  if (!response.ok || !result.ok || result.status !== 'restored' || result.checkpointId !== checkpointId ||
      !paths.every(path => Object.hasOwn(result.verifiedDigests, path))) {
    throw new ApiError(response.status, result.error || '无法确认所选文件已撤回');
  }
  return result;
}

export interface SessionHandoff {
  goal: string;
  completedSteps: string[];
  completedPlanSteps: PlanStep[];
  remainingSteps: PlanStep[];
  constraints: string[];
  forbidWriteConstraint?: string;
  verifiedModifiedFiles: string[];
  unverifiedModifiedFiles: string[];
  deletedFiles: string[];
  activeAsyncTaskIds: string[];
  activeBackgroundTaskIds: string[];
  artifacts: string[];
  evidencePaths: string[];
  nextAction?: string;
}

export function getSessionHandoff(sessionId: string) {
  return apiFetch<{ handoff: SessionHandoff }>(`/api/v2/sessions/${encodeURIComponent(sessionId)}/handoff`);
}

export async function forkSessionWithHandoff(sessionId: string, title?: string) {
  const result = await apiFetch<{ ok: true; session: ChatSession; handoff: SessionHandoff }>(
    `/api/v2/sessions/${encodeURIComponent(sessionId)}/handoff-fork`,
    { method: 'POST', body: JSON.stringify({ title }) },
  );
  if (!result?.ok || !result.session?.id || result.session.id === sessionId ||
      !result.session.compactedSummary || !result.handoff) throw new Error('未收到有效的交接会话');
  return result;
}

export interface DagNodeView {
  id: string;
  title: string;
  goal?: string;
  dependsOn: string[];
  status: 'pending' | 'running' | 'done' | 'failed' | 'interrupted' | 'skipped' | 'invalidated';
  attemptCount: number;
  startedAt?: string;
  endedAt?: string;
  durationMs?: number;
  summary?: string;
  failureReason?: string;
  checkpointId?: string;
  artifacts: string[];
  updatedAt: string;
}

export interface DagGraph {
  sessionId: string;
  nodes: DagNodeView[];
  edges: { from: string; to: string }[];
  updatedAt: string;
}

const dagPath = (sessionId: string) => `/api/v2/sessions/${encodeURIComponent(sessionId)}/dag`;
async function changeNode(sessionId: string, nodeId: string, action: 'retry' | 'skip', reason?: string) {
  const graph = await apiFetch<DagGraph>(`${dagPath(sessionId)}/nodes/${encodeURIComponent(nodeId)}/${action}`, {
    method: 'POST', body: JSON.stringify({ reason }),
  });
  const expected = action === 'retry' ? 'pending' : 'skipped';
  if (graph.sessionId !== sessionId || graph.nodes.find(node => node.id === nodeId)?.status !== expected)
    throw new Error('未能确认节点状态，请刷新后重试');
  return graph;
}

export const dagApi = {
  get: (sessionId: string) => getDomain<DagGraph>(dagPath(sessionId)),
  retryNode: (sessionId: string, nodeId: string) => changeNode(sessionId, nodeId, 'retry'),
  skipNode: (sessionId: string, nodeId: string, reason?: string) => changeNode(sessionId, nodeId, 'skip', reason),
};

export interface WorkspaceProjectContextView {
  rulesFile?: string | null;
  rulesContent?: string;
  rulesTruncated?: boolean;
  rulesPath?: string;
  rulesBytes?: number;
  skills: Array<{
    name: string;
    description: string;
    relPath: string;
    scope: 'workspace' | 'global';
  }>;
}

export interface MemoryPrivacySettingsView {
  autoLearnPaused: boolean;
  isolatedProjectIds: string[];
  updatedAt: string;
}

export interface MemoryVersionSnapshot {
  version: number;
  title: string;
  content: string;
  tags: string[];
  enabled: boolean;
  updatedAt: string;
}

export const workspaceContextApi = {
  async getContext(sessionId: string): Promise<DomainResult<WorkspaceProjectContextView | null>> {
    return getDomain<WorkspaceProjectContextView>(`/api/v2/sessions/${encodeURIComponent(sessionId)}/workspace-context`);
  },
};

export const gitApi = {
  async getStatus(sessionId: string): Promise<DomainResult<GitStatusSummary | null>> {
    return getDomain<GitStatusSummary>(`/api/v2/sessions/${encodeURIComponent(sessionId)}/git/status`);
  },

  async getDiff(sessionId: string, relPath?: string): Promise<DomainResult<GitFileDiff[]>> {
    const query = relPath ? `?path=${encodeURIComponent(relPath)}` : '';
    return fetchDomain(
      async () => {
        const res = await apiFetch<{ diffs: GitFileDiff[] }>(
          `/api/v2/sessions/${encodeURIComponent(sessionId)}/git/diff${query}`,
        );
        return res.diffs ?? [];
      },
      [],
    );
  },

  async getDiagnostics(sessionId: string): Promise<DomainResult<LspDiagnosticItem[]>> {
    return fetchDomain(
      async () => {
        const res = await apiFetch<{ diagnostics: LspDiagnosticItem[] }>(
          `/api/v2/sessions/${encodeURIComponent(sessionId)}/lsp/diagnostics`,
        );
        return res.diagnostics ?? [];
      },
      [],
    );
  },

  async revertFile(sessionId: string, relPath: string): Promise<DomainResult<{ ok: boolean }>> {
    const res = await apiFetch<{ ok: boolean }>(
      `/api/v2/sessions/${encodeURIComponent(sessionId)}/git/revert`,
      { method: 'POST', body: JSON.stringify({ relPath }) },
    );
    if (!res.ok) throw new Error('文件修改未撤销');
    return { data: res, source: 'live' };
  },

  async commit(sessionId: string, req: GitCommitRequest): Promise<DomainResult<{ ok: boolean; commitSha?: string }>> {
    const res = await apiFetch<{ ok: boolean; commitSha?: string }>(
      `/api/v2/sessions/${encodeURIComponent(sessionId)}/git/commit`,
      { method: 'POST', body: JSON.stringify(req) },
    );
    if (!res.ok || !res.commitSha) throw new Error('未能确认提交结果');
    return { data: res, source: 'live' };
  },
};

export const agentsApi = {
  async listRoles(): Promise<DomainResult<SubagentRoleProfile[]>> {
    return fetchDomain(
      async () => {
        const res = await apiFetch<{ roles: SubagentRoleProfile[] }>('/api/v2/agents/roles');
        return res.roles ?? [];
      },
      [],
    );
  },

  async saveRole(
    role: Omit<SubagentRoleProfile, 'updatedAt'>,
    isUpdate = false,
  ): Promise<DomainResult<SubagentRoleProfile>> {
    const url = isUpdate ? `/api/v2/agents/roles/${encodeURIComponent(role.id)}` : '/api/v2/agents/roles';
    const res = await apiFetch<{ role: SubagentRoleProfile }>(url, {
      method: isUpdate ? 'PUT' : 'POST',
      body: JSON.stringify(role),
    });
    return { data: res.role, source: 'live' };
  },

  async deleteRole(id: string): Promise<void> {
    await apiFetch(`/api/v2/agents/roles/${encodeURIComponent(id)}`, { method: 'DELETE' });
  },

  async listSessionTasks(sessionId: string): Promise<DomainResult<SubagentTaskView[]>> {
    return fetchDomain(
      async () => {
        const res = await apiFetch<{ tasks: SubagentTaskView[] }>(
          `/api/v2/sessions/${encodeURIComponent(sessionId)}/subagents`,
        );
        return res.tasks ?? [];
      },
      [],
    );
  },

  async cancelTask(sessionId: string, taskId: string): Promise<{ ok: boolean; status: string }> {
    return apiFetch<{ ok: boolean; status: string }>(
      `/api/v2/sessions/${encodeURIComponent(sessionId)}/subagents/${encodeURIComponent(taskId)}/cancel`,
      { method: 'POST' },
    );
  },
};

export type MemorySlot = 'user' | 'project' | 'daily';

interface MarkdownFile {
  filePath: string;
  content: string;
  exists: boolean;
  bytes: number;
  updatedAt: string | null;
}

export type MemoryFile = MarkdownFile & { slot: MemorySlot };
export type MemoryFiles = Record<MemorySlot, MemoryFile> & {
  instructions: MarkdownFile[];
  dates: string[];
};

function getMemoryFile(slot: MemorySlot, { workspaceDir, date }: { workspaceDir?: string; date?: string } = {}) {
  const params = new URLSearchParams();
  if (workspaceDir) params.set('workspaceDir', workspaceDir);
  if (date) params.set('date', date);
  return apiFetch<MemoryFile>(`/api/v2/memory/files/${slot}${params.size ? '?' + params : ''}`);
}

export interface MemoryDreamReport {
  skipped: boolean;
  reason?: string;
  prunedStaleMemories: number;
  promotedBullets: number;
  crystallizedSkills: string[];
  reconciledArchived: number;
  memoryFilePath?: string;
}

export interface MemoryDreamUndo {
  id: string;
  targetId: string;
  revertedAt: string;
}

interface DreamDecision {
  id: string;
  action: string;
  automated: boolean;
  reversible: boolean;
  revertedAt: string | null;
}

export const memoryApi = {
  runMemoryDream(workspaceDir: string) {
    return apiFetch<MemoryDreamReport>('/api/v2/memory/dream', {
      method: 'POST', body: JSON.stringify({ workspaceDir }),
    });
  },

  undoMemoryDream(decisionId: string, workspaceDir: string) {
    return apiFetch<MemoryDreamUndo>(`/api/v2/memory/dream/${encodeURIComponent(decisionId)}/undo`, {
      method: 'POST', body: JSON.stringify({ workspaceDir }),
    });
  },

  async dreamDecisions() {
    const { decisions } = await apiFetch<{ decisions: DreamDecision[] }>('/api/v2/evolution/activity');
    return decisions.filter(d => d.automated && (d.action === 'pruned_stale' || d.action === 'crystallized_skill'));
  },

  getMemoryFiles(workspaceDir?: string, date?: string) {
    const params = new URLSearchParams();
    if (workspaceDir) params.set('workspaceDir', workspaceDir);
    if (date) params.set('date', date);
    return apiFetch<MemoryFiles>(`/api/v2/memory/files${params.size ? '?' + params : ''}`);
  },

  getMemoryFile,

  async saveMemoryFile(slot: MemorySlot, body: { content: string; workspaceDir?: string; date?: string }) {
    const saved = await apiFetch<MemoryFile & { ok: boolean }>(`/api/v2/memory/files/${slot}`, {
      method: 'PUT', body: JSON.stringify(body),
    });
    const file = await getMemoryFile(slot, body);
    if (!saved.ok || file.slot !== slot || !file.exists || file.filePath !== saved.filePath || file.content !== body.content)
      throw new Error('文件回读不一致，请核对磁盘内容后重试');
    return file;
  },

  async flushMemory(body: { summary: string; keyFacts?: string[]; workspaceDir?: string; sessionId?: string }) {
    const result = await apiFetch<{ ok: boolean; filePath: string; bytes: number; updatedAt: string }>('/api/v2/memory/flush', {
      method: 'POST', body: JSON.stringify(body),
    });
    const date = result.filePath.split(/[\\/]/).pop()?.replace(/\.md$/, '');
    const file = await getMemoryFile('daily', { date });
    if (!result.ok || !file.exists || file.filePath !== result.filePath ||
        file.bytes !== result.bytes || file.updatedAt !== result.updatedAt)
      throw new Error('未能确认每日日志已更新');
    return result;
  },

  async listMemories(
    scopeOrOpts?:
      | MemoryScope
      | {
          scope?: MemoryScope;
          status?: MemoryLifecycleStatus;
          pinned?: boolean;
          workspaceDir?: string;
          projectId?: string;
        },
    legacyWorkspaceDir?: string,
  ): Promise<DomainResult<MemoryRecord[]>> {
    const opts =
      typeof scopeOrOpts === 'string' || scopeOrOpts === undefined
        ? { scope: scopeOrOpts, workspaceDir: legacyWorkspaceDir }
        : scopeOrOpts;
    const params = new URLSearchParams();
    if (opts.scope) params.set('scope', opts.scope);
    if (opts.status) params.set('status', opts.status);
    if (opts.pinned !== undefined) params.set('pinned', opts.pinned ? '1' : '0');
    if (opts.workspaceDir) params.set('workspaceDir', opts.workspaceDir);
    if (opts.projectId) params.set('projectId', opts.projectId);
    const qs = params.toString() ? `?${params.toString()}` : '';
    return fetchDomain(
      async () => {
        const res = await apiFetch<{ memories: MemoryRecord[] }>(`/api/v2/memory${qs}`);
        return res.memories ?? [];
      },
      [],
    );
  },

  async saveMemory(input: {
    id?: string;
    scope: MemoryScope;
    kind?: MemoryCardKind;
    subject?: string;
    predicate?: string;
    title: string;
    content: string;
    tags: string[];
    enabled?: boolean;
    pinned?: boolean;
    status?: MemoryLifecycleStatus;
    validFrom?: string;
    validTo?: string | null;
    workspaceDir?: string;
    sessionId?: string;
  }): Promise<DomainResult<MemoryRecord> & { conflicts?: MemoryRecord[] }> {
    if (input.id) {
      const res = await apiFetch<{ memory: MemoryRecord }>(`/api/v2/memory/${encodeURIComponent(input.id)}`, {
        method: 'PATCH',
        body: JSON.stringify({
          title: input.title,
          content: input.content,
          tags: input.tags,
          enabled: input.enabled,
          pinned: input.pinned,
          kind: input.kind,
          subject: input.subject,
          predicate: input.predicate,
          status: input.status,
          validFrom: input.validFrom,
          validTo: input.validTo,
        }),
      });
      return { data: res.memory, source: 'live' };
    }
    const res = await apiFetch<{ memory: MemoryRecord; conflicts?: MemoryRecord[] }>('/api/v2/memory', {
      method: 'POST',
      body: JSON.stringify(input),
    });
    return { data: res.memory, conflicts: res.conflicts, source: 'live' };
  },

  async patchMemory(
    id: string,
    patch: Partial<{
      title: string;
      content: string;
      tags: string[];
      enabled: boolean;
      pinned: boolean;
      status: MemoryLifecycleStatus;
      kind: MemoryCardKind;
      subject: string;
      predicate: string;
    }>,
  ): Promise<MemoryRecord> {
    const res = await apiFetch<{ memory: MemoryRecord }>(`/api/v2/memory/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify(patch),
    });
    return res.memory;
  },

  async supersedeMemory(
    id: string,
    replacement: {
      title?: string;
      content: string;
      tags?: string[];
      kind?: MemoryCardKind;
      subject?: string;
      predicate?: string;
      pinned?: boolean;
      validFrom?: string;
    },
  ): Promise<MemoryRecord> {
    const res = await apiFetch<{ memory: MemoryRecord }>(`/api/v2/memory/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify({ supersede: replacement }),
    });
    return res.memory;
  },

  async getHistory(id: string): Promise<MemoryVersionSnapshot[]> {
    const res = await apiFetch<{ history: MemoryVersionSnapshot[] }>(
      `/api/v2/memory/${encodeURIComponent(id)}/history`,
    );
    return res.history ?? [];
  },

  async restoreVersion(id: string, version: number): Promise<MemoryRecord> {
    const res = await apiFetch<{ memory: MemoryRecord }>(
      `/api/v2/memory/${encodeURIComponent(id)}/restore/${version}`,
      { method: 'POST', body: JSON.stringify({}) },
    );
    return res.memory;
  },

  async reportCounterexample(id: string): Promise<MemoryRecord> {
    const res = await apiFetch<{ memory: MemoryRecord }>(`/api/v2/memory/${encodeURIComponent(id)}/feedback`, {
      method: 'POST',
      body: JSON.stringify({ outcome: 'counterexample' }),
    });
    return res.memory;
  },

  async recall(
    req: RecallMemoryRequest & { workspaceDir?: string; sessionId?: string },
  ): Promise<RecallMemoryResult> {
    return apiFetch<RecallMemoryResult>('/api/v2/memory/recall', {
      method: 'POST',
      body: JSON.stringify(req),
    });
  },

  async getPrivacy(): Promise<DomainResult<MemoryPrivacySettingsView | null>> {
    return fetchDomain(
      async () => {
        const res = await apiFetch<{ settings: MemoryPrivacySettingsView }>('/api/v2/memory/privacy');
        return res.settings;
      },
      null,
    );
  },

  async updatePrivacy(patch: Partial<Pick<MemoryPrivacySettingsView, 'autoLearnPaused' | 'isolatedProjectIds'>>): Promise<MemoryPrivacySettingsView> {
    const res = await apiFetch<{ settings: MemoryPrivacySettingsView }>('/api/v2/memory/privacy', {
      method: 'PUT',
      body: JSON.stringify(patch),
    });
    if (patch.autoLearnPaused !== undefined && res.settings.autoLearnPaused !== patch.autoLearnPaused) {
      throw new Error('自动学习设置回读不一致');
    }
    return res.settings;
  },

  async exportMarkdown(workspaceDir?: string): Promise<{ markdown: string; count: number; exportedAt: string }> {
    const qs = workspaceDir ? `?workspaceDir=${encodeURIComponent(workspaceDir)}` : '';
    return apiFetch<{ markdown: string; count: number; exportedAt: string }>(`/api/v2/memory/export${qs}`);
  },

  async migrateLegacyNotes(): Promise<{ ok: boolean; migrated: number; skipped: number }> {
    return apiFetch<{ ok: boolean; migrated: number; skipped: number }>('/api/v2/memory/migrate-legacy-notes', {
      method: 'POST',
      body: JSON.stringify({}),
    });
  },

  async deleteMemory(id: string, hard = false): Promise<void> {
    await apiFetch(`/api/v2/memory/${encodeURIComponent(id)}${hard ? '?hard=1' : ''}`, { method: 'DELETE' });
  },

  async listEvolutionInbox(workspaceDir?: string): Promise<DomainResult<EvolutionInboxItem[]>> {
    const qs = workspaceDir ? `?workspaceDir=${encodeURIComponent(workspaceDir)}` : '';
    return fetchDomain(
      async () => {
        const res = await apiFetch<{ items: EvolutionInboxItem[] }>(`/api/v2/evolution/inbox${qs}`);
        return res.items ?? [];
      },
      [],
    );
  },

  async decideInboxItem(id: string, decision: EvolutionInboxDecision): Promise<void> {
    const res = await apiFetch<{ item?: EvolutionInboxItem; ok?: boolean }>(
      `/api/v2/evolution/inbox/${encodeURIComponent(id)}/decision`,
      {
        method: 'POST',
        body: JSON.stringify(decision),
      },
    );
    const expected = decision.action === 'accept' ? 'accepted' : 'dismissed';
    if (res.item?.id !== id || res.item.status !== expected) throw new Error('未能确认审核结果');
  },
};

export const a2aApi = {
  async getOverview() {
    return fetchDomain<{ card: A2AAgentCard | null; peers: A2APeerRecord[]; tasks: A2ATaskSummary[] }>(
      async () => {
        const [card, peersRes, tasksRes] = await Promise.all([
          apiFetch<A2AAgentCard>('/.well-known/agent-card.json'),
          apiFetch<{ peers: A2APeerRecord[] }>('/api/v2/a2a/peers'),
          apiFetch<{ tasks: A2ATaskSummary[] }>('/api/v2/a2a/tasks'),
        ]);
        return { card, peers: peersRes.peers ?? [], tasks: tasksRes.tasks ?? [] };
      },
      { card: null, peers: [], tasks: [] },
    );
  },

  async addPeer(input: { name?: string; agentCardUrl: string; token?: string }): Promise<DomainResult<A2APeerRecord>> {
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
    await apiFetch(`/api/v2/a2a/peers/${encodeURIComponent(id)}`, { method: 'DELETE' });
  },
};

export const evalApi = {
  async getOverview() {
    return fetchDomain<{ suites: EvalSuiteSummary[]; health: DeploymentHealthSummary | null }>(
      async () => {
        const [suitesRes, health] = await Promise.all([
          apiFetch<{ suites: EvalSuiteSummary[] }>('/api/v2/eval/suites'),
          apiFetch<DeploymentHealthSummary>('/api/v2/eval/health'),
        ]);
        return { suites: suitesRes.suites ?? [], health };
      },
      { suites: [], health: null },
    );
  },

  async runSuite(suiteId: string): Promise<{ ok: boolean; report: NonNullable<EvalSuiteSummary['lastRun']> }> {
    return apiFetch<{ ok: boolean; report: NonNullable<EvalSuiteSummary['lastRun']> }>('/api/v2/eval/run', {
      method: 'POST',
      body: JSON.stringify({ suiteId }),
    });
  },
};
