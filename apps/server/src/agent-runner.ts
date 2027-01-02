import { computeDigest, newId, type ChatMessage, type MessageAttachment, type ModelUsage,
  type RunBudget, type ToolCallRequest, type TurnRecord } from '@harness/protocol';
import type { Microkernel } from '@harness/kernel';
import type { ModelClient } from '@harness/provider';
import type { BootstrapEngine } from '@harness/bootstrap';
import { captureWorkspaceSnapshot, manifestHash } from '@harness/dag';
import { lstat, mkdir } from 'node:fs/promises';
import { basename, dirname, isAbsolute } from 'node:path';
import { rememberProject } from './project-references.js';
import { traceForReflection, ConversationScope, linearRuntimeStrategy, type RuntimeHookRegistry, type RuntimeStrategyRegistryPort,
  type SteeringQueue, type VerificationSpec } from '@harness/runtime';
import { evaluateToolApproval, type ApprovalBroker } from './approval.js';
import type { InteractionBroker } from './interaction.js';
import type { ChatSession, HarnessStore, StoredMessage } from './store.js';
import { prepareTurnPrompt } from './agent-runner-prompt.js';
import { mapRunStatusToSessionStatus, projectRuntimeEvents, saveAssistantMessage,
  type StreamEvent, type AgentTurnOutput } from './agent-runner-events.js';
import { excludedRunTools, PARALLEL_SAFE_TOOLS, runContexts, type RunExecutionContext } from './plugins/meta-tools.js';
import {
  resolveActivePlanStepId,
  syncExternalUserEditsBeforeTurn,
} from './plugins/workspace-attribution.js';
import { bindPresetForApproval } from './plugins/trace-crystallizer.js';
import type { CronScheduler } from './scheduler.js';
import type { ToolWorkshopManager } from './tool-manager.js';
import type { BranchStagingManager } from './plugins/branch-staging.js';
import type { AsyncTaskCoordinator } from './plugins/async-tasks.js';
import type { BrowserSessions } from './plugins/browser.js';
import { browserCheckId } from './plugins/acceptance-contract.js';

export type { AgentTurnOutput, StreamEvent } from './agent-runner-events.js';
export { hydrateMessageForModel, registerPromptContributor, type PromptContributor } from './agent-runner-prompt.js';
export { runIsolatedSubagentTurn, type CustomSubagentDispatcher } from './plugins/meta-tools.js';

export interface AgentTurnParams {
  runId?: string;
  session: ChatSession;
  runtimeStrategyId?: string;
  userContent: string;
  attachments?: MessageAttachment[];
  modelClient: ModelClient;
  kernel: Microkernel;
  bootstrap: BootstrapEngine;
  toolManager?: ToolWorkshopManager;
  branchManager?: BranchStagingManager;
  asyncCoordinator?: AsyncTaskCoordinator;
  scheduler?: CronScheduler;
  remoteToolExecutor?: ((toolName: string, args: Record<string, unknown>) =>
    Promise<{ output: unknown; summary?: string }>) & {
      verifyFiles?: typeof import('@harness/runtime').runConsumerAcceptanceChecks;
    };
  approvalBroker: ApprovalBroker;
  interactionBroker?: InteractionBroker;
  interactionEnabled?: boolean;
  subagentEnabled?: boolean;
  bootstrapEnabled?: boolean;
  uiArtifactsEnabled?: boolean;
  globalDataDir?: string;
  inboxIds?: string[];
  initialGuidance?: string;
  steeringQueue?: SteeringQueue;
  hooks?: RuntimeHookRegistry;
  interactive?: boolean;
  /** Set by the direct chat route only. Replays and delegated prompts are not personal evidence. */
  directChat?: boolean;
  adaptive?: boolean;
  budget?: Partial<RunBudget>;
  verifiers?: VerificationSpec[];
  maxVerificationAttempts?: number;
  parentRunId?: string | null;
  taskMode?: 'continue' | 'new';
  branchId?: string;
  priorMessagesOverride?: ChatMessage[];
  store: HarnessStore;
  signal: AbortSignal;
  emit: (event: StreamEvent) => void;
}

/**
 * Thin Control-Plane Adapter over `@harness/runtime`:
 * Persists user/assistant chat messages, captures pre-turn checkpoints, restores lossless
 * cross-turn tool history, binds run-scoped services,
 * and reflects honest durable run state into SQLite and SSE events.
 */
export async function runRealAgentTurn(params: AgentTurnParams): Promise<AgentTurnOutput> {
  const asyncCoordinator = params.asyncCoordinator ?? params.kernel.getService<AsyncTaskCoordinator>('async.coordinator');
  const { session, userContent, attachments, modelClient, kernel, toolManager,
    remoteToolExecutor, approvalBroker, steeringQueue, hooks, budget, verifiers, maxVerificationAttempts,
    parentRunId, branchId, store, signal, emit } = params;
  const now = new Date().toISOString();

  store.workspace.assertNoRewrite(session.id);
  store.runtime.assertReconciled(session.id);
  if (session.activeBranchId && store.evolution.abortIntent(session.activeBranchId)) {
    throw new Error('分支撤销未完成，请先核实工作区并重试放弃分支');
  }
  // Resolve before writing a user message. A bare kernel only provides the linear fallback.
  const registry = kernel.getService<RuntimeStrategyRegistryPort>('runtime.registry');
  const strategy = registry ? registry.resolve(params.runtimeStrategyId) : linearRuntimeStrategy;
  const runtimeStrategyId = strategy.descriptor.id;
  if (params.runtimeStrategyId !== undefined && params.runtimeStrategyId !== runtimeStrategyId) {
    throw new Error(`Runtime strategy not registered: ${params.runtimeStrategyId}`);
  }
  const runId = params.runId ?? newId('run');
  const effectiveBranchId = branchId ?? session.activeBranchId ?? undefined;
  const excluded = excludedRunTools(params);
  const persisted = store.getSession(session.id);
  if (persisted) {
    session.compactedSummary = persisted.compactedSummary;
    session.compactedUpToMessageId = persisted.compactedUpToMessageId;
  }
  const priorMessages = store.listMessages(session.id);
  const { onEvent, onError, finalTraces } = projectRuntimeEvents(params);
  const subagentExtraUsage: ModelUsage = {
    promptTokens: 0,
    completionTokens: 0,
    cachedPromptTokens: 0,
    totalTokens: 0,
  };
  const run: RunExecutionContext = { ...params, priorMessages, excluded, subagentExtraUsage };
  const degraded: string[] = [];
  const reportDegraded = (stage: string, error: unknown) => {
    const message = stage + ' ' + String(error);
    degraded.push(message);
    emit({ type: 'run_guidance', runId, stepIndex: 0, reason: 'workspace_degraded', message });
  };
  let checkpointId: string | undefined;
  const unbind = runContexts(kernel).bind(runId, run);
  let releaseClaim: (() => void) | undefined;
  try {
    if (!params.initialGuidance && params.inboxIds?.length)
      releaseClaim = steeringQueue?.claimFollowUp(session.id, params.inboxIds[0], userContent);
    // 1. Save user message (strip large dataUrl from DB when relPath exists on disk)
    const storedAttachments = (attachments ?? []).map((a) => ({
      ...a,
      dataUrl: a.kind === 'image' && a.size <= 350_000 ? a.dataUrl : undefined,
    }));
    const userMsg: StoredMessage = {
      id: params.inboxIds?.[0] ?? newId(params.taskMode === 'continue' && !storedAttachments.length &&
        userContent === '请基于已有执行轨迹、工作区现状和检查点，从中断处继续完成剩余任务。' ? 'resume' : 'msg'),
      sessionId: session.id,
      role: 'user',
      content: userContent,
      attachments: storedAttachments.length > 0 ? storedAttachments : undefined,
      toolCalls: [],
      createdAt: now,
    };
    const bubbles = new Map<string, StoredMessage>();
    const persistUser = (message: StoredMessage) => {
      store.saveMessage(message);
      const saved = store.listMessages(session.id).at(-1);
      if (saved?.id !== message.id || saved.role !== 'user' || saved.content !== message.content ||
          saved.createdAt !== message.createdAt || saved.toolCalls.length) throw new Error('User message readback failed');
      return saved;
    };
    if (!params.inboxIds?.length) {
      store.saveMessage(userMsg);
      emit({ type: 'user_message', message: userMsg });
    }

    const initializeTitle = !params.initialGuidance && priorMessages.length === 0 && (session.title === '新对话' || !session.title.trim());
    if (initializeTitle) {
      session.title = userContent.replace(/\s+/g, ' ').trim() || '新对话';
    }
    session.status = 'running';
    session.updatedAt = new Date().toISOString();
    store.saveRunSession(session, initializeTitle);

    let personalFeedback: string | undefined;
    const personalTurn = params.directChat && !parentRunId && !params.initialGuidance && !params.inboxIds?.length &&
      (!effectiveBranchId || effectiveBranchId === 'main');
    if (personalTurn && !signal.aborted) {
      const learn = kernel.getService<import('./plugins/personal-memory.js').LearnPreference>('memory.learnPreference');
      try {
        personalFeedback = learn?.(session, runId, userContent);
      } catch (error) {
        personalFeedback = '个人偏好更新失败，不得声称记忆已更新。';
        kernel.events.append({ taskId: session.id, kind: 'run.guidance', payload: {
          reason: 'preference_update_failed', level: 'warning', message: personalFeedback, runId,
        } });
      }
    }

    // A reserved directory has an empty preimage. Never recreate a missing user project here.
    const reserved = !remoteToolExecutor && basename(session.workspaceDir) === session.id &&
      !session.lastWorkspaceManifest && await lstat(session.workspaceDir).then(() => false,
        (e: NodeJS.ErrnoException) => e.code === 'ENOENT');
    // 2. Sync any legitimate between-turn user edits into WorkspaceStore & capture pre-turn checkpoint
    const prepareWorkspace = async () => {
      if (remoteToolExecutor) return;
      await syncExternalUserEditsBeforeTurn(store, session.id, session.workspaceDir).catch(error => {
        reportDegraded('工作区同步失败', error);
      });
      const snap = await captureWorkspaceSnapshot(session.workspaceDir, false, reserved ? {
        files: {}, skipped: [], workspaceTreeHash: manifestHash({}), captureStatus: 'complete',
      } : undefined).catch(error => {
        reportDegraded('工作区快照失败', error);
      });
      if (snap && snap.captureStatus !== 'complete') reportDegraded('工作区快照不完整', snap.captureStatus);
      if (snap?.captureStatus === 'complete') {
        checkpointId = newId('ckpt');
        store.saveCheckpoint({
          id: checkpointId,
          sessionId: session.id,
          workspaceTreeHash: snap.workspaceTreeHash,
          snapshot: snap.workspaceSnapshot,
          createdAt: new Date().toISOString(),
        });
        emit({ type: 'checkpoint', checkpointId });
      }
    };
    const contract = store.evolution.getAcceptanceContract(session.id);
    const conversationScope = personalTurn && runtimeStrategyId === linearRuntimeStrategy.descriptor.id &&
      !verifiers?.length && (!contract || contract.status === 'satisfied')
      ? new ConversationScope(prepareWorkspace) : undefined;
    if (!conversationScope) await prepareWorkspace();

    const { latestRun, previousState, supportsVision, vision, hydratedCurrentUser, durableUserContent, priorChatMessages,
      contractMgr, notes, systemPrompt, userPrompt, knowledge } = await prepareTurnPrompt(
        params, priorMessages, userMsg, excluded, effectiveBranchId, personalFeedback, conversationScope);
    if (previousState) await conversationScope?.requireDelivery();
    const browser = () => kernel.getService<BrowserSessions>('browser.sessions');
    const releases = new Map<string, { version: string; revision: string }>();
    const lastGate = previousState && latestRun && latestRun.status !== 'completed'
      ? store.runtime.listVerificationsByRun(latestRun.id).at(-1) : undefined;
    let failedGate = lastGate?.status === 'failed';
    for (const check of lastGate?.checks ?? []) {
      const [kind, id, version, revision] = check.id.split('|');
      if (kind === 'extension_release' && id && version && revision)
        releases.set(id, { version, revision });
    }
    const additionalChecks = (paths: readonly string[]): VerificationSpec[] => {
      const published: VerificationSpec[] = [...releases].map(([id, { version, revision }]) => ({
        id: ['extension_release', id, version, revision].join('|'), kind: 'custom',
        pauseOnUnchangedFailure: true, name: '客户端发布验收 ' + id,
        run: async () => {
          const verify = kernel.getService<(id: string, version: string, revision: string) =>
            Promise<{ passed: boolean; summary: string }>>('ops.verifyRelease');
          return verify ? verify(id, version, revision) : { passed: false, summary: '扩展验收服务不可用' };
        },
      }));
      if (!remoteToolExecutor && paths.length) {
        const inspect = kernel.getService<(paths: readonly string[]) => VerificationSpec[]>('ops.extensionChecks');
        if (inspect) published.push(...inspect(paths));
      }
      const current = store.evolution.getAcceptanceContract(session.id);
      if (conversationScope && conversationScope.stage !== 'delivery' && current?.status === 'satisfied') return published;
      if (conversationScope && current && contractMgr) published.push(...contractMgr.buildVerificationSpecs(session.id));
      const check = current?.browserCheck;
      if (!check) return published;
      return [...published, {
        id:browserCheckId(check), kind:'custom', name:'浏览器页面验收',
        run:async ({ signal }) => {
          const service = browser();
          if (!service) return {passed:false,summary:'浏览器插件未启用，无法验收页面'};
          if (!kernel.getService('acceptance.contract')) return {passed:false,summary:'请启用任务验收契约插件'};
          const result = await service.verify(session.id,check.url,check.expected,signal,{
            noConsoleErrors:check.noConsoleErrors, noFailedRequests:check.noFailedRequests,
          });
          const latest = store.evolution.getAcceptanceContract(session.id)?.browserCheck;
          if (!latest || browserCheckId(latest) !== browserCheckId(check))
            return {passed:false,summary:'验收条件已变更，需要重新检查'};
          return result;
        },
      }];
    };
    const contractVerifiers = contractMgr && !conversationScope ? contractMgr.buildVerificationSpecs(session.id) : [];
    const effectiveVerifiers = [...(verifiers ?? []), ...contractVerifiers];

    const turnFallbackStepId = `turn_${userMsg.id}`;
    // A plugin may have been unloaded while assembling the context.
    if (registry && registry.get(runtimeStrategyId) !== strategy) {
      throw new Error(`Runtime strategy changed before dispatch: ${runtimeStrategyId}`);
    }
    const evaluateSessionToolCall = (tc: ToolCallRequest) => {
      if (failedGate && tc.name === 'set_acceptance_contract')
        return { decision: 'deny' as const, reason: '本轮验收已失败，保留原验收条件。请修复交付物或报告阻塞原因。' };
      const existingTargetTool =
        (tc.name === 'update_tool' || tc.name === 'promote_tool') && tc.arguments.nameOrId
          ? toolManager?.getTool(String(tc.arguments.nameOrId))
          : undefined;
      const mountedCap = kernel.listActiveCapabilities(effectiveBranchId).find((c) => c.name === tc.name);
      const policy = conversationScope?.plan;
      if (policy?.authority === 'read' && mountedCap?.effectClass !== 'read_only') {
        // Browser consent and action approval remain mandatory. The router cannot grant access.
        const inspect = mountedCap?.id === 'core.browser.control' &&
          ['request_open', 'open', 'inspect', 'wait_for_text', 'assert_visible'].includes(String(tc.arguments.action));
        if (!inspect) return { decision: 'deny' as const, reason: '当前请求仅限查证，禁止修改，请使用只读工具。' };
      }
      const sessionAllowed = approvalBroker.listSessionAllowedTools(session.id);
      const baseRules = mountedCap?.id === 'core.compact_context' && mountedCap.tier === 'BUILTIN'
        ? [{ tool: 'compact_context', effect: 'read_only', decision: 'allow' as const }] : [];
      const sessionRules = sessionAllowed.map((tool) => ({
        source: 'agent' as const,
        tool,
        decision: 'allow' as const,
      }));
      const combinedRules = [...baseRules, ...sessionRules];
      return evaluateToolApproval(
        session.permissionProfile,
        tc.name,
        tc.arguments,
        existingTargetTool?.tier ?? (mountedCap?.tags.includes('bootstrap') ? undefined : mountedCap?.tier),
        {
          vaultDir: params.globalDataDir,
          workspaceDir: remoteToolExecutor ? undefined : session.workspaceDir,
          effect: mountedCap?.effectClass,
          rules: combinedRules.length ? combinedRules : undefined,
          external: Boolean(
            mountedCap && (mountedCap.tags.includes('mcp') || mountedCap.tier === 'L3_RELEASE'),
          ),
        },
      );
    };
    // Keep task goals free of injected context while persisting user turns without cloning compactedSummary.
    const persistence = Object.create(store.runtime) as HarnessStore['runtime'];
    persistence.appendTurn = (turn: TurnRecord) => store.runtime.appendTurn(
      turn.id === userMsg.id && turn.role === 'user' ? { ...turn, content: durableUserContent } : turn,
    );
    const result = await strategy.run({
      runId,
      runtimeStrategyId,
      resolveSessionCompressAt: () => store.getSessionCompressAt(session.id),
      onContextReady: compact => { run.compactLive = compact; },
      parentRunId: parentRunId ?? latestRun?.id ?? null,
      branchId: effectiveBranchId,
      resolveStepId: () => resolveActivePlanStepId(session.planSteps, turnFallbackStepId),
      sessionId: session.id,
      workspaceDir: session.workspaceDir,
      userPrompt,
      userMessage: hydratedCurrentUser,
      userMessageId: userMsg.id,
      inboxIds: params.inboxIds,
      initialGuidance: params.initialGuidance,
      persistInboxMessage: params.initialGuidance ? undefined : () => persistUser(userMsg),
      onSteeringConsumed(item) {
        const saved = persistUser({ id: item.id, sessionId: session.id, role: 'user', content: item.content,
          toolCalls: [], createdAt: item.consumedAt ?? new Date().toISOString() });
        bubbles.set(item.id, saved);
        return saved;
      },
      onInboxAccepted: params.initialGuidance ? undefined : () => {
        releaseClaim?.();
        releaseClaim = undefined;
        emit({ type: 'user_message', message: userMsg });
        if (steeringQueue) emit({ type: 'steering_queue_updated', pending: steeringQueue.listUserPending(session.id) });
      },
      systemPrompt,
      knowledge: [...knowledge, ...notes.map(n => ({
        kind: 'wiki' as const, id: n.id, version: String(n.version ?? 1), digest: computeDigest([n.title, n.content]),
      }))],
      priorMessages: priorChatMessages,
      initialTaskState: previousState,
      modelClient,
      kernel,
      interactive: params.interactive,
      budget,
      persistence,
      steeringQueue,
      hooks,
      verifiers: effectiveVerifiers.length > 0 ? effectiveVerifiers : undefined,
      additionalChecks, conversationScope,
      observeTools: async names => {
        if (!names.has('browser_control')) return;
        const recognize = kernel.getService<(bytes:Buffer, signal?:AbortSignal)=>Promise<string>>('vision.bytes');
        return browser()?.observation(session.id, supportsVision, recognize, signal, vision);
      },
      maxVerificationAttempts,
      excludeKernelTools: excluded,
      parallelReadOnlyTools: PARALLEL_SAFE_TOOLS,
      isWorkspaceLocal: !remoteToolExecutor,
      verifyRemoteFiles: remoteToolExecutor?.verifyFiles,
      allowOutsideWorkspace: () => !remoteToolExecutor,
      canRunToolWithoutApproval: tc => tc.name !== 'run_preset' && evaluateSessionToolCall(tc).decision === 'allow',
      approvalGate: async (tc) => {
        if (tc.name === 'run_preset' && (remoteToolExecutor || !await bindPresetForApproval(session.workspaceDir, tc.arguments, kernel)))
          return { allowed: false, reason: '无法核实预设命令' };
        const check = evaluateSessionToolCall(tc);
        if (check.decision === 'allow') {
          return { allowed: true };
        }
        if (check.decision === 'deny') {
          return { allowed: false, reason: `策略拒绝执行 ${tc.name}（${check.reason}）` };
        }
        const { approval, promise } = approvalBroker.request(
          {
            sessionId: session.id,
            toolCallId: tc.id,
            toolName: tc.name,
            args: tc.arguments,
            reason: check.reason ?? '该操作需要你的确认',
          },
          signal,
        );
        emit({ type: 'approval_required', approval });
        const decision = await promise;
        if (decision === 'allow_auto') session.permissionProfile = store.allowWorkspaceAuto(session.id);
        emit({ type: 'approval_resolved', approvalId: approval.id, decision, permissionProfile: session.permissionProfile });
        if (decision === 'allow' || decision === 'allow_auto' || decision === 'allow_tool') {
          return { allowed: true };
        }
        return { allowed: false, reason: '用户拒绝了此操作，请尊重决定并调整方案。' };
      },
      toolExecutor: remoteToolExecutor ? async (tc, ctx) => {
        if (ctx.contract?.tags.includes('run-bound')) return ctx.invokeKernel(tc.name, tc.arguments);
        const result = await remoteToolExecutor(tc.name, tc.arguments);
        return { output: result.output, summary: result.summary ?? `远程执行 ${tc.name}` };
      } : reserved ? async (tc, ctx) => {
        if (tc.name === 'list_files' || tc.name === 'run_command' || tc.name === 'run_async_command')
          await mkdir(session.workspaceDir, { recursive: true });
        return ctx.invokeKernel(tc.name, tc.arguments);
      } : undefined,
      signal,
      emit(event) {
        if (event.type === 'verification_completed' && event.report.status === 'failed') failedGate = true;
        if (!remoteToolExecutor && event.type === 'tool_result' && event.invocation.status === 'done' &&
            event.invocation.toolName === 'manage_client_extension') {
          const result = event.output as { version?: string; extension?: { id: string; revision: string } };
          if (result?.version && result.extension?.revision)
            releases.set(result.extension.id, { version: result.version, revision: result.extension.revision });
        }
        // The runtime emits this event only after releasing inbox_accept.
        if (event.type === 'steering_injected') {
          for (const item of event.messages) {
            const message = bubbles.get(item.id);
            if (message) emit({ type: 'user_message', message, steering: true });
            bubbles.delete(item.id);
          }
          if (steeringQueue) emit({ type: 'steering_queue_updated', pending: steeringQueue.listUserPending(session.id) });
        }
        onEvent(event);
      },
    });

    const combinedUsage: ModelUsage = {
      promptTokens: result.usage.promptTokens + subagentExtraUsage.promptTokens,
      completionTokens: result.usage.completionTokens + subagentExtraUsage.completionTokens,
      cachedPromptTokens: result.usage.cachedPromptTokens + subagentExtraUsage.cachedPromptTokens,
      totalTokens: result.usage.totalTokens + subagentExtraUsage.totalTokens,
    };

    if (toolManager && !effectiveBranchId && !remoteToolExecutor && result.invocations.length) {
      try {
        const suspended = await toolManager.reviewToolHealth(result.run.id);
        if (suspended.length) result.finalText += '\n\n连续三个任务执行失败，已暂时停用：' + suspended.join('、') + '。请在工具工坊核对后重新启用。';
      } catch (error) {
        result.finalText += '\n\n工具健康检查未完成：' + String(error);
      }
    }
    const assistantMsg: AgentTurnOutput = {
      id: newId('msg'),
      runtimeStrategyId,
      sessionId: session.id,
      role: 'assistant',
      content: result.finalText,
      reasoning: result.reasoning,
      toolCalls: finalTraces(result.finalText, result.reasoning),
      checkpointId,
      usage: combinedUsage.totalTokens > 0 ? combinedUsage : undefined,
      createdAt: new Date().toISOString(),
      run: result.run,
      verification: result.verification,
    };

    if ((!conversationScope || conversationScope.stage === 'delivery') && !remoteToolExecutor && (!reserved || await lstat(session.workspaceDir).then(() => true,
      (e: NodeJS.ErrnoException) => e.code !== 'ENOENT'))) {
      try {
        const postSnap = await captureWorkspaceSnapshot(session.workspaceDir);
        if (postSnap.captureStatus === 'complete') {
          store.updateSessionWorkspace(session.id, { lastWorkspaceManifest: postSnap.manifest });
          session.lastWorkspaceManifest = postSnap.manifest;
        } else reportDegraded('工作区结束快照不完整', postSnap.captureStatus);
      } catch (error) {
        reportDegraded('工作区结束快照失败', error);
      }
    }

    if (personalTurn && !remoteToolExecutor && result.run.status === 'completed' &&
        result.verification?.status === 'passed') {
      const directories = new Set<string>();
      for (const assertion of result.verification.deliveryEvidence?.verifiedAssertions ?? []) {
        if (assertion.kind === 'file_exists' && assertion.ok)
          directories.add(isAbsolute(assertion.target) ? dirname(assertion.target) : session.workspaceDir);
      }
      try {
        for (const directory of directories) rememberProject(store, session, directory);
      } catch (error) { reportDegraded('交付目录索引失败', error); }
    }
    if (degraded.length) assistantMsg.content += '\n\n工作区恢复能力降级\n' + degraded.join('\n');
    saveAssistantMessage(store, assistantMsg, result.run);
    const mappedStatus = mapRunStatusToSessionStatus(result.run.status);
    session.status =
      mappedStatus === 'idle' && asyncCoordinator?.hasPendingFiniteTasks(session.id)
        ? 'waiting_async'
        : mappedStatus;
    session.updatedAt = new Date().toISOString();
    store.saveRunSession(session);

    const proposal = conversationScope?.reflection;
    const baseline = conversationScope?.router?.prior?.[0];
    try {
      const router = conversationScope?.router;
      if (!signal.aborted && (conversationScope?.review?.action === 'drop' ||
          (result.run.status === 'completed' && result.verification?.status === 'passed' &&
          result.verification.checks.some(c => c.passed))) && router?.eligible?.() && conversationScope?.plan?.tools &&
          conversationScope.plan.tools !== 'none') {
        const decision = router.observe?.(runId, combinedUsage.totalTokens, conversationScope.review, conversationScope.plan.skill);
        if (decision) kernel.events.append({ taskId: session.id, kind: 'run.guidance',
          payload: { reason: 'method_review', runId, decision, tokens: combinedUsage.totalTokens } });
      }
      if (proposal && baseline && conversationScope?.router?.permit?.(proposal)) {
        // Different tasks are observational only. Never infer causality or promote a rule from this event.
        const evidence = new Set(proposal.evidence);
        const observed = traceForReflection(result.run.status, store.runtime.reflectionCalls(runId), evidence);
        kernel.events.append({ taskId: session.id, kind: 'run.guidance', payload: {
          reason: 'reflection_observed', runId, verification: result.verification?.status,
          before: baseline.tools.filter(t => evidence.has(t.tool)),
          after: observed.tools.filter(t => evidence.has(t.tool)), outcome: observed.outcome,
        } });
      }
    } catch (error) { reportDegraded('反思观测失败', error); }

    if (personalTurn && run.interactionSignal && !remoteToolExecutor && !signal.aborted && result.run.status === 'completed' &&
        result.verification?.status !== 'failed' && !budget?.maxTotalTokens && !budget?.maxModelRequests && !budget?.maxWallClockMs) {
      try {
        kernel.getService<import('./plugins/interaction-learning.js').ObserveInteraction>('memory.observeInteraction')
          ?.(session, userMsg, runId, modelClient, run.interactionSignal, latestRun?.id);
      } catch {
        kernel.events.append({ taskId: session.id, kind: 'run.guidance',
          payload: { reason: 'personal_review_failed', runId, level: 'warning', message: '已跳过本次偏好学习' } });
      }
    }
    emit({
      type: 'done',
      message: assistantMsg,
      runStatus: result.run.status,
      runId: result.run.id,
      runtimeStrategyId,
    });
    return assistantMsg;
  } catch (err) {
    return onError(err, runId, runtimeStrategyId, checkpointId);
  } finally {
    releaseClaim?.();
    unbind();
  }
}
