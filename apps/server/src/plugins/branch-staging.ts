import { manifestHash } from '@harness/dag';
import {
  computeDigest,
  newId,
  type CapabilityContract,
  type PermissionManifest,
} from '@harness/protocol';
import type { KernelPlugin, Microkernel, Scope } from '@harness/kernel';
import {
  auditCapabilitySource,
  HostResourceBroker,
  runBrokeredCapability,
  runPureFragment,
} from '@harness/sandbox';
import type { HarnessStore } from '../store.js';
import type {
  ExplorationBranch,
  StagedBranchAutomation,
  StagedBranchNote,
  StagedBranchTool,
} from '../store-evolution.js';
import { DEFAULT_L1_PERMS, DEFAULT_L3_PERMS, type ToolWorkshopManager } from '../tool-manager.js';
import { parseCronExpression, type CronScheduler } from '../scheduler.js';

export interface BranchDetailView extends ExplorationBranch {
  recoveryIssue?: string;
  stagedTools: StagedBranchTool[];
  stagedAutomations: StagedBranchAutomation[];
  stagedNotes: StagedBranchNote[];
}

/**
 * Single-layer branch transaction manager (`core:branch-staging`).
 * Isolates branch-created tools (via Microkernel BranchOverlay), candidate notes,
 * workspace mutations (via WorkspaceCAS), and Cron automations (via pending_commit Outbox).
 * - Commit: promotes staged assets into global registries and Squash-merges summary into main.
 * - Abort: atomically disposes branch Scope, rolls back workspace files, and preserves audit logs.
 */
export class BranchStagingManager {
  private readonly branchScopes = new Map<string, Scope>();

  constructor(
    private readonly kernel: Microkernel,
    private readonly store: HarnessStore,
    private readonly toolManager: ToolWorkshopManager,
    private readonly scheduler: CronScheduler,
  ) {}

  async hydrateActiveBranches(readOnly = false): Promise<void> {
    for (const sess of this.store.listSessions()) {
      if (!sess.activeBranchId) continue;
      const branch = this.store.evolution.getBranch(sess.activeBranchId);
      if (!branch || branch.status !== 'active') continue;
      if (this.store.evolution.abortIntent(branch.id)) {
        if (!readOnly && !this.store.runtime.getActiveLease(sess.id)) {
          try { await this.abortBranch(sess.id, branch.id); }
          catch (error) { this.store.evolution.abortIssue(branch.id, String(error)); }
        }
        continue;
      }
      const scope = this.ensureBranchScope(branch.id);
      for (const tool of this.store.evolution.listStagedTools(branch.id)) {
        if (tool.status === 'staged') {
          this.mountStagedToolOverlay(branch.id, scope, tool);
        }
      }
    }
  }

  private ensureBranchScope(branchId: string): Scope {
    let scope = this.branchScopes.get(branchId);
    if (!scope || scope.isDisposed) {
      scope = this.kernel.rootScope.fork(`branch:${branchId}`);
      this.branchScopes.set(branchId, scope);
    }
    return scope;
  }

  private mountStagedToolOverlay(branchId: string, scope: Scope, tool: StagedBranchTool): void {
    const contract: CapabilityContract = {
      id: tool.id,
      name: tool.name,
      version: tool.tier === 'L3_RELEASE' ? '2.0.0-branch' : '0.1.0-branch',
      tier: tool.tier,
      digest: computeDigest({ branchId, name: tool.name, sourceCode: tool.sourceCode, perms: tool.permissions }),
      runtimeScope: 'portable',
      effectClass:
        tool.tier === 'L3_RELEASE' && tool.permissions.netHttpsHosts.length > 0
          ? 'irreversible'
          : tool.tier === 'L3_RELEASE' && tool.permissions.fsWritePaths.length > 0
            ? 'compensatable'
            : 'read_only',
      description: `[分支暂存:${branchId}] ${tool.description}`,
      tags: ['bootstrapped', 'branch-staged', tool.tier.toLowerCase()],
      inputSchema: { type: 'object' },
      outputSchema: { type: 'object' },
      permissions: tool.permissions,
      status: 'active',
      sourceCode: tool.sourceCode,
      evidenceCount: 1,
      createdAt: tool.createdAt,
      updatedAt: tool.updatedAt,
    };

    this.kernel.registerBranchCapability(branchId, scope, contract, async (args, ctx) => {
      if (tool.tier === 'L3_RELEASE') {
        const broker = new HostResourceBroker(tool.id, ctx.workspaceDir, tool.permissions, new Map());
        const res = await runBrokeredCapability({
          sourceCode: tool.sourceCode,
          input: args,
          broker,
          timeoutMs: tool.permissions.timeoutMs,
        });
        return { output: res.output, summary: `调用分支暂存工具 ${tool.name} (${res.durationMs}ms)` };
      }
      const res = await runPureFragment({
        sourceCode: tool.sourceCode,
        input: args,
        timeoutMs: tool.permissions.timeoutMs,
        maxMemoryMb: tool.permissions.maxMemoryMb,
      });
      return { output: res.output, summary: `调用分支暂存工具 ${tool.name} (${res.durationMs}ms)` };
    });
  }

  listBranches(sessionId: string): BranchDetailView[] {
    return this.store.evolution.listBranchesBySession(sessionId).map((b) => ({
      ...b,
      recoveryIssue: this.store.evolution.abortIntent(b.id)?.issue,
      stagedTools: this.store.evolution.listStagedTools(b.id),
      stagedAutomations: this.store.evolution.listStagedAutomations(b.id),
      stagedNotes: this.store.evolution.listStagedNotes(b.id),
    }));
  }

  async openBranch(sessionId: string, title?: string): Promise<BranchDetailView> {
    const session = this.store.getSession(sessionId);
    if (!session) throw new Error('会话不存在');
    if (session.activeBranchId) {
      const existing = this.store.evolution.getBranch(session.activeBranchId);
      if (existing && existing.status === 'active') {
        throw new Error(`当前会话已有活跃探索分支「${existing.title}」，请先合并或放弃后再开启新分支`);
      }
    }

    const baseManifest = await this.store.workspace.cas.capture(session.workspaceDir, true);
    if (baseManifest.captureStatus !== 'complete') {
      throw new Error('当前工作区未能完整捕获基线快照，无法开启隔离分支');
    }

    const now = new Date().toISOString();
    const branch: ExplorationBranch = {
      id: newId('br'),
      sessionId,
      parentBranchId: 'main',
      title: title?.trim() || `探索分支 ${new Date().toLocaleTimeString('zh-CN', { hour12: false })}`,
      baseManifest,
      status: 'active',
      createdAt: now,
    };

    this.store.evolution.publishBranch(() => {
      const head = this.store.workspace.history(sessionId).at(-1);
      this.store.workspace.begin(sessionId, `open:${branch.id}`, 'user_external_sync',
        head?.after ?? baseManifest, session.workspaceDir);
      this.store.workspace.finish(sessionId, `open:${branch.id}`, baseManifest, []);
      this.store.evolution.saveBranch(branch);
      session.activeBranchId = branch.id;
      session.lastWorkspaceManifest = baseManifest;
      session.updatedAt = now;
      this.store.saveSession(session);
    });
    this.ensureBranchScope(branch.id);

    return {
      ...branch,
      stagedTools: [],
      stagedAutomations: [],
      stagedNotes: [],
    };
  }

  async stageTool(params: {
    sessionId: string;
    branchId: string;
    workspaceDir: string;
    name: string;
    description: string;
    tier?: 'L1_FRAGMENT' | 'L3_RELEASE';
    sourceCode: string;
    sampleInput?: Record<string, unknown>;
    permissions?: Partial<PermissionManifest>;
  }): Promise<{ tool: StagedBranchTool; sampleOutput: Record<string, unknown>; durationMs: number }> {
    const branch = this.store.evolution.getBranch(params.branchId);
    if (!branch || branch.status !== 'active' || branch.sessionId !== params.sessionId) {
      throw new Error(`探索分支 ${params.branchId} 不存在或已关闭`);
    }
    const name = params.name.trim();
    if (!/^[a-zA-Z_][a-zA-Z0-9_-]{1,48}$/.test(name)) {
      throw new Error('工具名仅支持字母、数字、下划线或连字符（2~49 字符）');
    }

    const tier: 'L1_FRAGMENT' | 'L3_RELEASE' = params.tier === 'L3_RELEASE' ? 'L3_RELEASE' : 'L1_FRAGMENT';
    const audit = auditCapabilitySource(params.sourceCode, tier);
    if (!audit.passed) {
      throw new Error(`分支工具安全审计未通过：${audit.issues.map((i) => i.message).join('；')}`);
    }

    const basePerms = tier === 'L3_RELEASE' ? DEFAULT_L3_PERMS : DEFAULT_L1_PERMS;
    const permissions: PermissionManifest = {
      fsReadPaths: tier === 'L3_RELEASE' ? (params.permissions?.fsReadPaths ?? basePerms.fsReadPaths) : [],
      fsWritePaths: tier === 'L3_RELEASE' ? (params.permissions?.fsWritePaths ?? basePerms.fsWritePaths) : [],
      netHttpsHosts: tier === 'L3_RELEASE' ? (params.permissions?.netHttpsHosts ?? basePerms.netHttpsHosts) : [],
      secretNames: tier === 'L3_RELEASE' ? (params.permissions?.secretNames ?? basePerms.secretNames) : [],
      trustedCommands: [],
      maxMemoryMb: params.permissions?.maxMemoryMb ?? basePerms.maxMemoryMb,
      timeoutMs: params.permissions?.timeoutMs ?? basePerms.timeoutMs,
    };
    const sampleInput = params.sampleInput ?? {};

    const testRes =
      tier === 'L3_RELEASE'
        ? await runBrokeredCapability({
            sourceCode: params.sourceCode,
            input: sampleInput,
            broker: new HostResourceBroker(`staged_${name}`, params.workspaceDir, permissions, new Map()),
            timeoutMs: permissions.timeoutMs,
          })
        : await runPureFragment({
            sourceCode: params.sourceCode,
            input: sampleInput,
            timeoutMs: permissions.timeoutMs,
            maxMemoryMb: permissions.maxMemoryMb,
          });

    const now = new Date().toISOString();
    const staged: StagedBranchTool = {
      id: newId('btl'),
      branchId: params.branchId,
      sessionId: params.sessionId,
      name,
      description: params.description.trim() || name,
      tier,
      sourceCode: params.sourceCode,
      sampleInput,
      permissions,
      status: 'staged',
      createdAt: now,
      updatedAt: now,
    };

    const scope = this.ensureBranchScope(params.branchId);
    this.mountStagedToolOverlay(params.branchId, scope, staged);
    this.store.evolution.saveStagedTool(staged);

    return { tool: staged, sampleOutput: testRes.output, durationMs: testRes.durationMs };
  }

  stageAutomation(params: {
    sessionId: string;
    branchId: string;
    name: string;
    cronExpression: string;
    prompt: string;
    workspaceDir?: string;
    providerId?: string;
    model?: string;
  }): StagedBranchAutomation {
    const branch = this.store.evolution.getBranch(params.branchId);
    if (!branch || branch.status !== 'active' || branch.sessionId !== params.sessionId) {
      throw new Error(`探索分支 ${params.branchId} 不存在或已关闭`);
    }
    parseCronExpression(params.cronExpression);
    const now = new Date().toISOString();
    const staged: StagedBranchAutomation = {
      id: newId('bauto'),
      branchId: params.branchId,
      sessionId: params.sessionId,
      name: params.name.trim(),
      cronExpression: params.cronExpression.trim(),
      prompt: params.prompt.trim(),
      workspaceDir: params.workspaceDir,
      providerId: params.providerId,
      model: params.model,
      status: 'pending_commit',
      createdAt: now,
      updatedAt: now,
    };
    this.store.evolution.saveStagedAutomation(staged);
    return staged;
  }

  stageNote(params: {
    sessionId: string;
    branchId: string;
    title: string;
    tags?: string[];
    content: string;
  }): StagedBranchNote {
    const branch = this.store.evolution.getBranch(params.branchId);
    if (!branch || branch.status !== 'active' || branch.sessionId !== params.sessionId) {
      throw new Error(`探索分支 ${params.branchId} 不存在或已关闭`);
    }
    const now = new Date().toISOString();
    const note: StagedBranchNote = {
      id: newId('bnote'),
      branchId: params.branchId,
      sessionId: params.sessionId,
      title: params.title.trim(),
      tags: params.tags ?? [],
      content: params.content.trim(),
      status: 'staged',
      createdAt: now,
      updatedAt: now,
    };
    this.store.evolution.saveStagedNote(note);
    return note;
  }

  async commitBranch(
    sessionId: string,
    branchId: string,
    summary?: string,
  ): Promise<{
    branch: ExplorationBranch;
    promotedTools: string[];
    activatedAutomations: string[];
    promotedNotes: string[];
    changedFiles: string[];
    squashedTurns: number;
  }> {
    const session = this.store.getSession(sessionId);
    if (!session) throw new Error('会话不存在');
    const branch = this.store.evolution.getBranch(branchId);
    if (!branch || branch.sessionId !== sessionId || branch.status !== 'active') {
      throw new Error(`探索分支 ${branchId} 不存在或已关闭`);
    }

    if (this.store.evolution.abortIntent(branchId)) throw new Error('分支撤销未完成，请先处理工作区冲突');
    this.store.runtime.assertReconciled(sessionId);
    const postManifest = await this.store.workspace.cas.capture(session.workspaceDir, true);
    const latest = this.store.runtime.getLatestRun(sessionId);
    if (!latest || latest.status !== 'completed' ||
        !this.store.runtime.listTurnsByRun(latest.id).some((t) => t.branchId === branchId) ||
        this.store.runtime.listVerificationsByRun(latest.id).at(-1)?.status !== 'passed') {
      throw new Error('Branch requires a completed run with passing verification');
    }
    const head = this.store.workspace.history(sessionId).at(-1)?.after;
    if (postManifest.captureStatus !== 'complete' || postManifest.workspaceTreeHash !== head?.workspaceTreeHash) {
      throw new Error('Workspace changed since verification');
    }
    for (const staged of this.store.evolution.listStagedTools(branchId)) {
      if (staged.status === 'staged' && this.store.getCustomTool(staged.name)) {
        throw new Error(`Tool already exists: ${staged.name}`);
      }
    }
    const baseFiles = branch.baseManifest?.files ?? {};
    const changedFiles = Array.from(
      new Set([...Object.keys(baseFiles), ...Object.keys(postManifest.files)]),
    )
      .filter((p) => baseFiles[p] !== postManifest.files[p])
      .sort();

    const scopes: Scope[] = [];
    let published;
    try {
      published = this.store.evolution.publishBranch(() => {
        const now = new Date().toISOString();
        const promotedTools: string[] = [];
        for (const st of this.store.evolution.listStagedTools(branchId)) {
          if (st.status !== 'staged') continue;
          const scope = this.kernel.rootScope.fork(`published:${st.name}`);
          scopes.push(scope);
          this.toolManager.publishStagedTool({
            name: st.name,
            description: st.description,
            sourceCode: st.sourceCode,
            sampleInput: st.sampleInput,
            tier: st.tier,
            permissions: st.permissions,
          }, scope);
          st.status = 'committed';
          st.updatedAt = now;
          this.store.evolution.saveStagedTool(st);
          promotedTools.push(st.name);
        }

        const activatedAutomations: string[] = [];
        for (const sa of this.store.evolution.listStagedAutomations(branchId)) {
          if (sa.status !== 'pending_commit') continue;
          this.scheduler.createJob({
            name: sa.name,
            cronExpression: sa.cronExpression,
            prompt: sa.prompt,
            workspaceDir: sa.workspaceDir ?? session.workspaceDir,
            providerId: sa.providerId ?? session.providerId ?? undefined,
            model: sa.model ?? session.model ?? undefined,
            enabled: true,
          });
          sa.status = 'committed';
          sa.updatedAt = now;
          this.store.evolution.saveStagedAutomation(sa);
          activatedAutomations.push(sa.name);
        }

        const promotedNotes: string[] = [];
        for (const sn of this.store.evolution.listStagedNotes(branchId)) {
          if (sn.status !== 'staged') continue;
          this.store.saveNote({
            id: newId('note'),
            title: sn.title,
            tags: sn.tags,
            content: sn.content,
            sourceSessionId: sessionId,
            enabled: true,
            createdAt: now,
            updatedAt: now,
          });
          sn.status = 'committed';
          sn.updatedAt = now;
          this.store.evolution.saveStagedNote(sn);
          promotedNotes.push(sn.title);
        }

        // Squash Merge: mark verbose exploration turns superseded (keep audit!), append 1 clean summary turn to main
        const squashedTurns = this.store.runtime.markBranchTurnsSuperseded(
          sessionId,
          branchId,
          `squash:${branchId}`,
        );
        const squashText = [
          `[探索分支已验证并 Squash 合并：${branch.title}]`,
          summary?.trim() ? `结论摘要：${summary.trim()}` : '',
          changedFiles.length > 0 ? `合入文件变更：${changedFiles.join(', ')}` : '无文件变更',
          promotedTools.length > 0 ? `晋级工具：${promotedTools.join(', ')}` : '',
          activatedAutomations.length > 0 ? `激活定时任务：${activatedAutomations.join(', ')}` : '',
        ]
          .filter(Boolean)
          .join('\n');

        this.store.runtime.appendTurn({
          id: newId('turn'),
          runId: `squash_${branchId}`,
          sessionId,
          stepIndex: 0,
          stepId: `branch_squash_${branchId}`,
          branchId: 'main',
          role: 'assistant',
          content: squashText,
          createdAt: now,
        });

        branch.status = 'committed';
        branch.summary = summary?.trim() || squashText;
        branch.closedAt = now;
        this.store.evolution.saveBranch(branch);

        session.activeBranchId = null;
        if (postManifest.captureStatus === 'complete') {
          session.lastWorkspaceManifest = postManifest;
        }
        session.updatedAt = now;
        this.store.saveSession(session);

        return {
          branch,
          promotedTools,
          activatedAutomations,
          promotedNotes,
          changedFiles,
          squashedTurns,
        };
      });
    } catch (error) {
      await Promise.all(scopes.map((scope) => scope.dispose()));
      throw error;
    }
    const overlay = this.branchScopes.get(branchId);
    this.branchScopes.delete(branchId);
    await overlay?.dispose();
    return published;
  }

  async abortBranch(
    sessionId: string,
    branchId: string,
    reason?: string,
  ): Promise<{
    branch: ExplorationBranch;
    restoredWorkspace: boolean;
    abortedTools: number;
    abortedAutomations: number;
    preservedAuditTurns: number;
  }> {
    const session = this.store.getSession(sessionId);
    if (!session) throw new Error('会话不存在');
    const branch = this.store.evolution.getBranch(branchId);
    if (!branch || branch.sessionId !== sessionId || branch.status !== 'active') {
      throw new Error(`探索分支 ${branchId} 不存在或已关闭`);
    }

    if (session.activeBranchId !== branchId || this.store.runtime.getActiveLease(sessionId)) {
      throw new Error('Branch busy or no longer current');
    }
    const live = await this.store.workspace.cas.capture(session.workspaceDir, true);
    if (live.captureStatus !== 'complete') throw new Error('Incomplete workspace');
    let intent = this.store.evolution.abortIntent(branchId);
    if (!intent) {
      const current = live;
      const history = this.store.workspace.history(sessionId);
      const start = history.findIndex((row) => row.invocation === `open:${branchId}`);
      if (start < 0) throw new Error('Missing branch journal boundary');
      const files: Record<string, string> = Object.assign(Object.create(null), current.files);
      const protectedPaths = new Set<string>();
      for (const row of history.slice(start + 1).reverse()) {
        if (!row.after || !row.evidence) throw new Error('Uncertain workspace operation');
        for (const file of row.evidence.writes) {
          if (row.stepId === 'user_external_sync') protectedPaths.add(file);
          if (protectedPaths.has(file)) continue;
          if (files[file] !== row.after.files[file]) throw new Error(`Workspace conflict: ${file}`);
          if (row.before.files[file]) files[file] = row.before.files[file];
          else delete files[file];
        }
      }
      const target = { ...current, files, workspaceTreeHash: manifestHash(files) };
      const prepared = { undo: newId('undo'), root: session.workspaceDir, before: current, target, reason };
      this.store.evolution.publishBranch(() => {
        const head = history.at(-1)!.after!;
        if (current.workspaceTreeHash !== head.workspaceTreeHash) {
          const sync = newId('usersync');
          this.store.workspace.begin(sessionId, sync, 'user_external_sync', head, session.workspaceDir);
          this.store.workspace.finish(sessionId, sync, current, []);
        }
        this.store.workspace.begin(sessionId, prepared.undo, 'abort:' + branchId, current, session.workspaceDir);
        this.store.evolution.saveAbortIntent(branchId, prepared);
      });
      intent = prepared;
    }
    const { before, target, root, undo } = intent;
    const restoredWorkspace = before.workspaceTreeHash !== target.workspaceTreeHash;
    reason = intent.reason;
    if (root !== session.workspaceDir || manifestHash(target.files) !== target.workspaceTreeHash ||
        manifestHash(before.files) !== before.workspaceTreeHash) throw new Error('Branch manifest mismatch');
    try {
      if (live.workspaceTreeHash !== target.workspaceTreeHash) {
        if (live.workspaceTreeHash !== before.workspaceTreeHash) throw new Error('Workspace conflict: 撤销期间文件已变更，需先核实');
        await this.store.workspace.cas.apply(root, before, target);
      }
      const verified = await this.store.workspace.cas.capture(root, true);
      if (verified.captureStatus !== 'complete' || verified.workspaceTreeHash !== target.workspaceTreeHash)
        throw new Error('Workspace conflict after abort');
    } catch (error) {
      this.store.evolution.abortIssue(branchId, String(error));
      throw error;
    }

    // 2. Atomically dispose branch Scope -> unloads all overlay capabilities from Microkernel!
    const scope = this.branchScopes.get(branchId);
    if (scope) {
      this.branchScopes.delete(branchId);
      const result = await scope.dispose();
      if (result.errors.length) throw new Error(result.errors.join(', '));
    }

    return this.store.evolution.publishBranch(() => {
      this.store.workspace.finish(sessionId, undo, target, []);
      this.store.evolution.clearAbortIntent(branchId);
      // 3. Mark staged tools, notes, and pending_commit automations aborted (ZERO global pollution!)
      const now = new Date().toISOString();
      let abortedTools = 0;
      for (const st of this.store.evolution.listStagedTools(branchId)) {
        if (st.status === 'staged') {
          st.status = 'aborted';
          st.updatedAt = now;
          this.store.evolution.saveStagedTool(st);
          abortedTools++;
        }
      }
      let abortedAutomations = 0;
      for (const sa of this.store.evolution.listStagedAutomations(branchId)) {
        if (sa.status === 'pending_commit') {
          sa.status = 'aborted';
          sa.updatedAt = now;
          this.store.evolution.saveStagedAutomation(sa);
          abortedAutomations++;
        }
      }
      for (const sn of this.store.evolution.listStagedNotes(branchId)) {
        if (sn.status === 'staged') {
          sn.status = 'aborted';
          sn.updatedAt = now;
          this.store.evolution.saveStagedNote(sn);
        }
      }

      // 4. Mark branch turns superseded for main context while PRESERVING every audit/token record!
      const preservedAuditTurns = this.store.runtime.markBranchTurnsSuperseded(
        sessionId,
        branchId,
        `abort:${branchId}`,
      );

      branch.status = 'aborted';
      branch.summary = reason?.trim() || '分支已放弃，工作区与暂存能力已原子回收';
      branch.closedAt = now;
      this.store.evolution.saveBranch(branch);

      session.activeBranchId = null;
      if (branch.baseManifest) {
        session.lastWorkspaceManifest = target;
      }
      session.updatedAt = now;
      this.store.saveSession(session);

      return {
        branch,
        restoredWorkspace,
        abortedTools,
        abortedAutomations,
        preservedAuditTurns,
      };
    });
  }

  async disposeAll(): Promise<void> {
    for (const [, scope] of this.branchScopes.entries()) {
      await scope.dispose().catch(() => {});
    }
    this.branchScopes.clear();
  }
}

export function createBranchStagingPlugin(manager: BranchStagingManager): KernelPlugin {
  return {
    id: 'core:branch-staging',
    name: '分支级 MVCC 资产隔离事务',
    setup(_kernel, scope) {
      scope.effect('dispose-branch-staging-scopes', () => manager.disposeAll());
    },
  };
}
