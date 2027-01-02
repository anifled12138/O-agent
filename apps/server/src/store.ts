import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { workspaceCAS } from '@harness/dag';
import type { EventEnvelope } from '@harness/protocol';
import type { ModelOption, ModelLimits, ProviderConfig } from '@harness/provider';
import { RuntimeStore } from './store-runtime.js';
import { DagStore } from './store-dag.js';
import { WorkspaceStore } from './store-workspace.js';
import { EvolutionStore } from './store-evolution.js';
import { AsyncTaskStore } from './store-async.js';
import { GitStore } from './store-git.js';
import { AgentsStore } from './store-agents.js';
import { MemoryStore } from './store-memory.js';
import { A2AStore } from './store-a2a.js';
import { PluginsStore } from './store-plugins.js';
import { OpsStore } from './store-ops.js';
import { applyMigrations } from './store-migrations.js';
import { SessionsStore, type ChatSession, type StoredMessage, type StoredCheckpoint } from './store-sessions.js';
import { RecordsStore, type ExperienceNote, type ScheduledJob, type StoredCustomTool } from './store-records.js';
import { ProvidersStore, type ProviderInput } from './store-providers.js';
import { EventsStore } from './store-events.js';

export type { StoredProvider } from './store-providers.js';
export type { ExperienceNote, ScheduledJob, StoredCustomTool, ToolVersionSnapshot } from './store-records.js';
export type { ChatSession, PlanStep, StoredCheckpoint, StoredMessage, ToolCallTrace } from './store-sessions.js';

export class HarnessStore {
  private readonly db: DatabaseSync;
  private readonly sessions: SessionsStore;
  private readonly providers: ProvidersStore;
  private readonly records: RecordsStore;
  private readonly events: EventsStore;
  public readonly runtime: RuntimeStore;
  public readonly dag: DagStore;
  public readonly workspace: WorkspaceStore;
  public readonly evolution: EvolutionStore;
  public readonly async: AsyncTaskStore;
  public readonly git: GitStore;
  public readonly agents: AgentsStore;
  public readonly memory: MemoryStore;
  public readonly a2a: A2AStore;
  public readonly plugins: PluginsStore;
  public readonly ops: OpsStore;

  constructor(dbPath: string) {
    if (dbPath !== ':memory:') {
      mkdirSync(path.dirname(dbPath), { recursive: true });
    }
    this.db = new DatabaseSync(dbPath);
    try {
      this.db.exec('PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;');
      applyMigrations(this.db);
      this.dag = new DagStore(this.db, this);
      this.runtime = new RuntimeStore(this.db, this.dag);
      this.workspace = new WorkspaceStore(this.db, workspaceCAS(), intent => {
        const session = this.getSession(intent.session);
        if (!session) throw new Error('Missing rewrite session');
        const original = new Map(session.planSteps.map(step => [step.id, step.dependsOn]));
        session.planSteps = intent.steps.map(step => ({ ...step, dependsOn: original.get(step.id) }));
        session.lastWorkspaceManifest = intent.target;
        session.updatedAt = new Date().toISOString();
        this.runtime.markStepsSuperseded(session.id, intent.invalid, intent.invocation);
        this.updateSessionPlanSteps(session.id, session.planSteps);
        this.updateSessionWorkspace(session.id, { lastWorkspaceManifest: intent.target });
      });
      this.evolution = new EvolutionStore(this.db);
      this.async = new AsyncTaskStore(this.db);
      this.git = new GitStore(this.db);
      this.agents = new AgentsStore(this.db);
      this.memory = new MemoryStore(this.db);
      this.evolution.bindMemory(this.memory);
      this.a2a = new A2AStore(this.db);
      this.plugins = new PluginsStore(this.db);
      this.ops = new OpsStore(this.db);
      this.sessions = new SessionsStore(this.db, this.runtime, this.evolution, this.async);
      this.providers = new ProvidersStore(this.db);
      this.records = new RecordsStore(this.db);
      this.events = new EventsStore(this.db);
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  getRawDb(): DatabaseSync {
    return this.db;
  }

  close(): void {
    this.db.close();
  }

  /** Group related writes, including calls inside a larger transaction. */
  withSessionWrite<T>(write: () => T): T {
    this.db.exec('SAVEPOINT session_write');
    try {
      const value = write();
      this.db.exec('RELEASE session_write');
      return value;
    } catch (error) {
      this.db.exec('ROLLBACK TO session_write; RELEASE session_write');
      throw error;
    }
  }

  saveCompaction(sessionId: string, summary: string, cutoffId: string) {
    this.sessions.saveCompaction(sessionId, summary, cutoffId);
  }

  getSessionCompressAt(id: string) {
    return this.sessions.getSessionCompressAt(id);
  }

  allowWorkspaceAuto(id: string) {
    return this.sessions.allowWorkspaceAuto(id);
  }

  createSession(s: ChatSession) { this.sessions.createSession(s); }

  saveRunSession(...args: Parameters<SessionsStore['saveRunSession']>) {
    this.sessions.saveRunSession(...args);
  }

  updateSessionSettings(...args: Parameters<SessionsStore['updateSessionSettings']>) { this.sessions.updateSessionSettings(...args); }
  updateSessionTitle(...args: Parameters<SessionsStore['updateSessionTitle']>) { this.sessions.updateSessionTitle(...args); }
  updateSessionStatus(...args: Parameters<SessionsStore['updateSessionStatus']>) { this.sessions.updateSessionStatus(...args); }
  updateSessionBranch(...args: Parameters<SessionsStore['updateSessionBranch']>) { this.sessions.updateSessionBranch(...args); }
  updateSessionWorkspace(...args: Parameters<SessionsStore['updateSessionWorkspace']>) { this.sessions.updateSessionWorkspace(...args); }
  clearCompaction(id: string) { this.sessions.clearCompaction(id); }

  updateSessionPlanSteps(id: string, steps: ChatSession['planSteps'], fromTurn = false) {
    const session = this.getSession(id);
    if (!session) throw new Error('Session does not exist');
    session.planSteps = steps;
    this.writeSession(session, fromTurn, () => this.sessions.updateSessionPlanSteps(id, session.planSteps));
  }

  /** @deprecated Test fixtures only; production uses focused mutations. */
  saveSession(s: ChatSession, updateCompressAt?: boolean) {
    this.writeSession(s, false, () => this.sessions.saveSession(s, updateCompressAt));
  }

  private writeSession(session: ChatSession, fromTurn: boolean, save: () => void) {
    this.withSessionWrite(() => {
      const existing = this.db.prepare(`SELECT plan_steps_json FROM sessions WHERE id = ?
        AND EXISTS (SELECT 1 FROM dag_node_runs WHERE session_id = sessions.id)`).get(session.id);
      if (existing && existing.plan_steps_json !== JSON.stringify(session.planSteps)) {
        // Outside the lease the turn may still hold the plan from before a restart
        // or a manual edit. Only a non-DAG strategy can own update_plan.
        const lease = fromTurn && this.runtime.getActiveLease(session.id);
        if (fromTurn && (!lease || this.runtime.getRun(lease.runId)?.generation?.runtimeStrategyId === 'react-dag')) {
          session.planSteps = JSON.parse(String(existing.plan_steps_json));
        } else {
          // A plan replacement, rollback or branch switch retires the previous graph.
          this.db.prepare('DELETE FROM dag_node_runs WHERE session_id = ?').run(session.id);
        }
      }
      save();
    });
  }

  getSession(id: string) {
    return this.sessions.getSession(id);
  }

  listSessions() {
    return this.sessions.listSessions();
  }

  deleteSession(id: string) {
    this.withSessionWrite(() => this.sessions.deleteSession(id));
  }

  saveMessage(m: StoredMessage) {
    this.sessions.saveMessage(m);
  }

  listMessages(sessionId: string) {
    return this.sessions.listMessages(sessionId);
  }

  deleteMessagesFrom(sessionId: string, fromMessageId: string) {
    this.withSessionWrite(() => this.sessions.deleteMessagesFrom(sessionId, fromMessageId));
  }

  saveCheckpoint(ckpt: StoredCheckpoint) {
    this.sessions.saveCheckpoint(ckpt);
  }

  getCheckpoint(id: string) {
    return this.sessions.getCheckpoint(id);
  }

  resetRunningSessionsOnBoot(currentRuntimeId?: string) {
    return this.sessions.resetRunningSessionsOnBoot(currentRuntimeId);
  }

  modelPolicy(kind: ProviderConfig['kind'], base: string, model: ModelOption, observed?: ModelLimits, prior?: ModelLimits) {
    return this.providers.modelPolicy(kind, base, model, observed, prior);
  }

  saveProvider(cfg: ProviderInput, encryptedApiKey: string | null, isDefault = false): void {
    this.withSessionWrite(() => this.providers.saveProvider(cfg, encryptedApiKey, isDefault));
  }

  renameSessionModel(providerId: string, oldModelId: string, newModelId: string): void {
    this.providers.renameSessionModel(providerId, oldModelId, newModelId);
  }

  getProvider(id: string) {
    return this.providers.getProvider(id);
  }

  deleteProvider(id: string) {
    this.withSessionWrite(() => this.providers.deleteProvider(id));
  }

  listProviders() {
    return this.providers.listProviders();
  }

  saveNote(note: ExperienceNote) {
    this.records.saveNote(note);
  }

  listNotes() {
    return this.records.listNotes();
  }

  noteHistory(id: string) {
    return this.records.noteHistory(id);
  }

  deleteNote(id: string) {
    this.records.deleteNote(id);
  }

  saveCustomTool(tool: StoredCustomTool) {
    this.records.saveCustomTool(tool);
  }

  getCustomTool(idOrName: string) {
    return this.records.getCustomTool(idOrName);
  }

  listCustomTools() {
    return this.records.listCustomTools();
  }

  deleteCustomTool(id: string) {
    this.records.deleteCustomTool(id);
  }

  saveScheduledJob(job: ScheduledJob) {
    this.records.saveScheduledJob(job);
  }

  getScheduledJob(id: string) {
    return this.records.getScheduledJob(id);
  }

  listScheduledJobs() {
    return this.records.listScheduledJobs();
  }

  deleteScheduledJob(id: string) {
    this.records.deleteScheduledJob(id);
  }

  getSetting<T>(key: string, fallback: T): T {
    return this.records.getSetting(key, fallback);
  }

  setSetting(key: string, value: unknown) {
    this.records.setSetting(key, value);
  }

  createEventJournal() {
    return this.events.createEventJournal();
  }

  saveEvent(evt: EventEnvelope) {
    this.events.saveEvent(evt);
  }

  replayEvents(afterId: string, taskId?: string, kind?: string, limit?: number) {
    return this.events.replayEvents(afterId, taskId, kind, limit);
  }

  listEvents(filters?: { taskId?: string; kind?: string; limit?: number }) {
    return this.events.listEvents(filters);
  }

  verifyEventChain() {
    return this.events.verifyEventChain();
  }

  getUsageStats() {
    return this.events.getUsageStats();
  }
}
