import type { WorkspaceManifest } from '@harness/dag';
import type { ChatSession, MessageAttachment, ModelUsage, PlanStep, StoredMessage, ToolCallTrace } from '@harness/protocol';
import type { DatabaseSync } from 'node:sqlite';
import { normalizePermissionProfile, type PermissionProfile } from './approval.js';
import type { AsyncTaskStore } from './store-async.js';
import type { EvolutionStore } from './store-evolution.js';
import type { RuntimeStore } from './store-runtime.js';
export type { ChatSession, PlanStep, StoredMessage, ToolCallTrace } from '@harness/protocol';

export interface StoredCheckpoint {
  id: string;
  sessionId: string;
  workspaceTreeHash: string;
  snapshot: Record<string, string>;
  createdAt: string;
}

export class SessionsStore {
  constructor(
    private readonly db: DatabaseSync,
    private readonly runtime: RuntimeStore,
    private readonly evolution: EvolutionStore,
    private readonly async: AsyncTaskStore,
  ) {}

  saveCompaction(sessionId: string, summary: string, cutoffId: string): void {
    const result = this.db.prepare(`
      UPDATE sessions SET compacted_summary = ?, compacted_up_to_msg_id = ?, updated_at = ?
      WHERE id = ? AND EXISTS (SELECT 1 FROM messages WHERE session_id = ? AND id = ?)
    `).run(summary, cutoffId, new Date().toISOString(), sessionId, sessionId, cutoffId);
    if (!result.changes) throw new Error('压缩边界已失效');
  }

  getSessionCompressAt(id: string): number | null {
    const row = this.db.prepare('SELECT compress_at FROM sessions WHERE id = ?').get(id);
    return row?.compress_at == null ? null : Number(row.compress_at);
  }

  allowWorkspaceAuto(id: string): PermissionProfile {
    this.db.prepare(`UPDATE sessions SET permission_profile = 'workspace_auto'
      WHERE id = ? AND permission_profile IN ('ask_every_time', 'readonly')`).run(id);
    const profile = this.getSession(id)?.permissionProfile;
    if (!profile || profile === 'ask_every_time') throw new Error('工作区自动权限保存验证失败');
    return profile;
  }

  // A turn projects status only. Plans, snapshots and compaction have separate owners.
  saveRunSession(s: Pick<ChatSession, 'id' | 'status' | 'title'> & Partial<Pick<ChatSession, 'permissionProfile'>>, initializeTitle = false): void {
    const row = this.db.prepare(`UPDATE sessions SET
      title = CASE WHEN ? AND title_owner IS NULL AND (title = '新对话' OR trim(title) = '') THEN ? ELSE title END,
      title_owner = CASE WHEN ? AND title_owner IS NULL AND (title = '新对话' OR trim(title) = '') THEN 'turn' ELSE title_owner END,
      status = ?, updated_at = ? WHERE id = ? RETURNING title, permission_profile`).get(
      Number(initializeTitle), s.title, Number(initializeTitle), s.status, new Date().toISOString(), s.id);
    if (!row) throw new Error('会话不存在');
    s.title = String(row.title);
    s.permissionProfile = normalizePermissionProfile(row.permission_profile);
  }

  private updateFields(id: string, fields: Record<string, string | number | null>): void {
    const entries = Object.entries(fields);
    const result = this.db.prepare(`UPDATE sessions SET ${entries.map(([key]) => `${key} = ?`).join(', ')},
      updated_at = ? WHERE id = ?`).run(...entries.map(([,value]) => value), new Date().toISOString(), id);
    if (!result.changes) throw new Error('会话不存在');
  }

  updateSessionSettings(id: string, settings: Partial<Pick<ChatSession,
    'providerId' | 'model' | 'permissionProfile' | 'compressAt'>>): void {
    const fields: Record<string, string | number | null> = {};
    if (settings.providerId !== undefined) fields.provider_id = settings.providerId;
    if (settings.model !== undefined) fields.model = settings.model;
    if (settings.permissionProfile !== undefined) fields.permission_profile = normalizePermissionProfile(settings.permissionProfile);
    if (settings.compressAt !== undefined) fields.compress_at = settings.compressAt;
    if (Object.keys(fields).length) this.updateFields(id, fields);
    else if (!this.getSession(id)) throw new Error('会话不存在');
  }

  updateSessionTitle(id: string, title: string): void {
    this.updateFields(id, { title, title_owner: 'user' });
  }

  updateSessionStatus(id: string, status: ChatSession['status']): void {
    this.updateFields(id, { status });
  }

  updateSessionPlanSteps(id: string, steps: ChatSession['planSteps']): void {
    this.updateFields(id, { plan_steps_json: JSON.stringify(steps) });
  }

  updateSessionBranch(id: string, branchId: string | null): void {
    this.updateFields(id, { active_branch_id: branchId });
  }

  updateSessionWorkspace(id: string, workspace: Partial<Pick<ChatSession,
    'workspaceDir' | 'executionNodeId' | 'lastWorkspaceManifest'>>): void {
    const fields: Record<string, string | number | null> = {};
    if (workspace.workspaceDir !== undefined) fields.workspace_dir = workspace.workspaceDir;
    if (workspace.executionNodeId !== undefined) fields.execution_node_id = workspace.executionNodeId;
    if ('lastWorkspaceManifest' in workspace) fields.last_manifest_json = workspace.lastWorkspaceManifest
      ? JSON.stringify(workspace.lastWorkspaceManifest) : null;
    if (Object.keys(fields).length) this.updateFields(id, fields);
    else if (!this.getSession(id)) throw new Error('会话不存在');
  }

  clearCompaction(id: string): void {
    this.updateFields(id, { compacted_summary: null, compacted_up_to_msg_id: null });
  }

  createSession(s: ChatSession): void {
    const result = this.db
      .prepare(
        `INSERT INTO sessions (id, title, provider_id, model, execution_node_id, workspace_dir, permission_profile, compress_at, compacted_summary, compacted_up_to_msg_id, status, plan_steps_json, active_branch_id, last_manifest_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        s.id,
        s.title,
        s.providerId,
        s.model,
        s.executionNodeId,
        s.workspaceDir,
        normalizePermissionProfile(s.permissionProfile),
        s.compressAt ?? null,
        s.compactedSummary ?? null,
        s.compactedUpToMessageId ?? null,
        s.status,
        JSON.stringify(s.planSteps),
        s.activeBranchId ?? null,
        s.lastWorkspaceManifest ? JSON.stringify(s.lastWorkspaceManifest) : null,
        s.createdAt,
        s.updatedAt,
      );
    if (!result.changes) throw new Error('Session creation failed');
  }

  /** @deprecated Test fixtures only. Production must use createSession or field-specific mutations. */
  saveSession(s: ChatSession, updateCompressAt = s.compressAt !== undefined): void {
    if (!this.getSession(s.id)) return this.createSession(s);
    this.updateFields(s.id, { title: s.title });
    this.updateSessionSettings(s.id, { ...s, compressAt: updateCompressAt ? s.compressAt ?? null : undefined });
    this.updateSessionStatus(s.id, s.status);
    this.updateSessionPlanSteps(s.id, s.planSteps);
    this.updateSessionBranch(s.id, s.activeBranchId ?? null);
    this.updateSessionWorkspace(s.id, { workspaceDir: s.workspaceDir, executionNodeId: s.executionNodeId,
      lastWorkspaceManifest: s.lastWorkspaceManifest });
    this.updateFields(s.id, { compacted_summary: s.compactedSummary ?? null,
      compacted_up_to_msg_id: s.compactedUpToMessageId ?? null });
  }

  getSession(id: string): ChatSession | undefined {
    const row = this.db
      .prepare(
        `SELECT s.*, (SELECT COUNT(*) FROM messages m WHERE m.session_id = s.id) AS message_count
         FROM sessions s WHERE s.id = ?`,
      )
      .get(id) as Record<string, unknown> | undefined;
    return row ? this.mapSession(row) : undefined;
  }

  listSessions(): ChatSession[] {
    const rows = this.db
      .prepare(
        `SELECT s.*, (SELECT COUNT(*) FROM messages m WHERE m.session_id = s.id) AS message_count
         FROM sessions s ORDER BY s.updated_at DESC LIMIT 100`,
      )
      .all() as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapSession(r));
  }

  deleteSession(id: string): void {
    this.async.deleteSessionData(id);
    this.evolution.deleteSessionData(id);
    this.runtime.deleteSessionData(id);
    this.db.prepare('DELETE FROM messages WHERE session_id = ?').run(id);
    this.db.prepare('DELETE FROM checkpoints WHERE session_id = ?').run(id);
    this.db.prepare('DELETE FROM sessions WHERE id = ?').run(id);
  }

  private mapSession(r: Record<string, unknown>): ChatSession {
    return {
      id: String(r.id),
      title: String(r.title),
      providerId: r.provider_id ? String(r.provider_id) : null,
      model: r.model ? String(r.model) : null,
      executionNodeId: String(r.execution_node_id),
      workspaceDir: String(r.workspace_dir),
      permissionProfile: normalizePermissionProfile(r.permission_profile),
      compressAt: r.compress_at == null ? null : Number(r.compress_at),
      compactedSummary: r.compacted_summary ? String(r.compacted_summary) : undefined,
      compactedUpToMessageId: r.compacted_up_to_msg_id ? String(r.compacted_up_to_msg_id) : undefined,
      status: String(r.status) as ChatSession['status'],
      planSteps: JSON.parse(String(r.plan_steps_json || '[]')) as PlanStep[],
      activeBranchId: r.active_branch_id ? String(r.active_branch_id) : null,
      lastWorkspaceManifest: r.last_manifest_json
        ? (JSON.parse(String(r.last_manifest_json)) as WorkspaceManifest)
        : undefined,
      messageCount: r.message_count !== undefined ? Number(r.message_count) : undefined,
      createdAt: String(r.created_at),
      updatedAt: String(r.updated_at),
    };
  }

  saveMessage(m: StoredMessage): void {
    this.db
      .prepare(
        `INSERT INTO messages (id, session_id, role, content, attachments_json, reasoning, tool_calls_json, checkpoint_id, usage_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           content = excluded.content,
           attachments_json = excluded.attachments_json,
           reasoning = excluded.reasoning,
           tool_calls_json = excluded.tool_calls_json,
           checkpoint_id = excluded.checkpoint_id,
           usage_json = excluded.usage_json`,
      )
      .run(
        m.id,
        m.sessionId,
        m.role,
        m.content,
        JSON.stringify(m.attachments ?? []),
        m.reasoning ?? null,
        JSON.stringify(m.toolCalls),
        m.checkpointId ?? null,
        m.usage ? JSON.stringify(m.usage) : null,
        m.createdAt,
      );
  }

  listMessages(sessionId: string): StoredMessage[] {
    const rows = this.db
      .prepare('SELECT * FROM messages WHERE session_id = ? ORDER BY rowid ASC')
      .all(sessionId) as Array<Record<string, unknown>>;
    return rows.map((r) => {
      let attachments: MessageAttachment[] = [];
      try {
        attachments = JSON.parse(String(r.attachments_json || '[]')) as MessageAttachment[];
      } catch {
        attachments = [];
      }
      return {
        id: String(r.id),
        sessionId: String(r.session_id),
        role: String(r.role) as 'user' | 'assistant',
        content: String(r.content),
        attachments: attachments.length > 0 ? attachments : undefined,
        reasoning: r.reasoning ? String(r.reasoning) : undefined,
        toolCalls: JSON.parse(String(r.tool_calls_json || '[]')) as ToolCallTrace[],
        checkpointId: r.checkpoint_id ? String(r.checkpoint_id) : undefined,
        usage: r.usage_json ? (JSON.parse(String(r.usage_json)) as ModelUsage) : undefined,
        createdAt: String(r.created_at),
      };
    });
  }

  deleteMessagesFrom(sessionId: string, fromMessageId: string): void {
    const row = this.db
      .prepare('SELECT rowid, created_at FROM messages WHERE session_id = ? AND id = ?')
      .get(sessionId, fromMessageId) as { rowid: number; created_at: string } | undefined;
    if (!row) return;
    this.runtime.truncateTurnsFromTimestamp(sessionId, String(row.created_at));
    this.db.prepare('DELETE FROM messages WHERE session_id = ? AND rowid >= ?').run(sessionId, row.rowid);
  }

  saveCheckpoint(ckpt: StoredCheckpoint): void {
    this.db
      .prepare(
        `INSERT OR REPLACE INTO checkpoints (id, session_id, workspace_tree_hash, snapshot_json, created_at)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(ckpt.id, ckpt.sessionId, ckpt.workspaceTreeHash, JSON.stringify(ckpt.snapshot), ckpt.createdAt);
  }

  getCheckpoint(id: string): StoredCheckpoint | undefined {
    const row = this.db.prepare('SELECT * FROM checkpoints WHERE id = ?').get(id) as
      | Record<string, unknown>
      | undefined;
    if (!row) return undefined;
    return {
      id: String(row.id),
      sessionId: String(row.session_id),
      workspaceTreeHash: String(row.workspace_tree_hash),
      snapshot: JSON.parse(String(row.snapshot_json)) as Record<string, string>,
      createdAt: String(row.created_at),
    };
  }

  resetRunningSessionsOnBoot(currentRuntimeId = 'default'): number {
    const summary = this.runtime.recoverOrphanedRunsOnBoot(currentRuntimeId);
    return summary.interruptedSessionIds.length;
  }
}
