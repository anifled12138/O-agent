import { recordPlan } from './plan-continuation.js';
import { recordExternalWrite } from '../consumer-verifier.js';
import {
  computeDigest, newId, type CapabilityContract, type EffectClass, type KnowledgeUse, type RuntimeFailureClass,
  type ToolCallRequest, type ToolInvocationRecord,
} from '@harness/protocol';
import { formatCommandLogStatus, type TurnLease } from '@harness/kernel';
import type { CompletionResponse } from '@harness/provider';
import { estimateTextTokens, spillToolOutputIfNeeded, toolInlineChars } from '../context-manager.js';
import { classifyToolFailure, getFailureGuidance } from '../failure-verifier.js';
import { writeBlock, WriteForbidden } from '../steering-intent.js';
import { HookTimeoutError } from '../hooks.js';
import { evaluateApproval, withUserQuestion } from './approval-gate.js';
import type { ToolSelection } from './prompt-assembler.js';
import type { RunAgentParams, RuntimeToolExecResult, StepContext, ToolJournal } from './types.js';

export class ReconciliationRequired extends Error {}

function toolOutputStream(tc: ToolCallRequest, emit: RunAgentParams['emit']) {
  if (!emit) return undefined;
  return (stream: 'stdout' | 'stderr', chunk: string) =>
    emit({ type: 'tool_output_delta', toolCallId: tc.id, toolName: tc.name, stream, chunk });
}

const COMMAND_TOOLS = new Set(['run_command','run_async_command','run_preset']);
const MUTATING_TOOL_NAMES = new Set(['write_file', 'edit_file', 'fs_write', 'run_command']);
// Local workspace/process/browser tools return deterministic execution feedback to the model
// and must never abort a run into manual ledger reconciliation on routine errors or timeouts.
const LOCAL_RECOVERABLE_TOOLS = new Set([
  'run_command', 'manage_process', 'start_background_command', 'browser_control',
]);

function inferMutatedPath(toolName: string, args: Record<string, unknown>): string | undefined {
  if (toolName === 'write_file' || toolName === 'edit_file' || toolName === 'fs_write' || toolName === 'delete_file' || toolName === 'apply_patch') {
    const p = String(args.path ?? '').trim();
    return p || undefined;
  }
  return undefined;
}

export interface ToolBatch {
  lease: TurnLease;
  selection: ToolSelection;
  knowledge: KnowledgeUse[];
  response: Pick<CompletionResponse, 'usage' | 'toolCalls'>;
  turnId: string;
  completedTools: Set<string>;
  tokenRatio?: number;
}

/** Bind a single approved call to its lease, including access observation and live output. */
function executeWithHooks(
  ctx: StepContext, batch: ToolBatch, invocation: ToolInvocationRecord, toolCall: ToolCallRequest,
  contract: CapabilityContract | undefined, maxInlineChars: number, markDispatched: () => void,
) {
  const { params, runRecord: { id: runId }, stepIndex, branchId, monitor } = ctx;
  const { sessionId, workspaceDir, signal, kernel } = params;
  const { lease, selection } = batch;
  const access: { onAccess?: (kind: 'read' | 'write', path: string) => void } = {};
  const onOutput = toolOutputStream(toolCall, params.emit);
  const invokeKernel = async (name: string, args: Record<string, unknown>): Promise<RuntimeToolExecResult> => {
    const allowOutsideWorkspace = typeof params.allowOutsideWorkspace === 'function'
      ? params.allowOutsideWorkspace() : params.allowOutsideWorkspace;
    const invoke = () => lease.invoke(name, args, {
      onAccess: access.onAccess, onOutput, maxInlineChars, allowOutsideWorkspace,
      runId, taskId: sessionId, sessionId, nodeId: kernel.runtimeId, toolCallId: toolCall.id,
      workspaceDir, runtimeId: kernel.runtimeId, signal,
    });
    const { output, summary, llmOverrideOutput, artifactOutput } =
      name === 'tool_search' ? await selection.discover(invoke) : await invoke();
    if (allowOutsideWorkspace && params.isWorkspaceLocal !== false &&
        (name === 'write_file' || name === 'edit_file') && contract?.id === 'core.' + name) {
      const result = output as { path?: string; digest?: string };
      if (result.path && result.path === args.path && typeof result.digest === 'string') {
        const receipt = await recordExternalWrite(workspaceDir, result.path, result.digest, {
          nodeId: kernel.runtimeId, sessionId, invocationId: invocation.id,
        });
        const writes = ctx.taskState.externalWrites?.filter(w => w.target !== result.path) ?? [];
        if (receipt) writes.push(receipt);
        if (receipt || ctx.taskState.externalWrites) ctx.taskState.externalWrites = writes;
      }
    }
    return { output, summary, llmOverrideOutput, artifactOutput };
  };
  const execute = () => {
    const blocked = writeBlock(params, ctx.taskState, toolCall.name, contract?.effectClass);
    if (blocked) throw blocked;
    markDispatched();
    return params.toolExecutor
      ? params.toolExecutor(toolCall, { runId, sessionId, workspaceDir, stepIndex, signal, contract, invokeKernel })
      : invokeKernel(toolCall.name, toolCall.arguments);
  };
  const next = () => toolCall.name === 'ask_user' ? withUserQuestion(ctx, execute) : execute();
  if (!params.hooks) return next();
  return params.hooks.runAroundToolExecution({
    invocationId: invocation.id, access, recordChanges: changes => monitor.recordChanges(changes),
    runId, sessionId, workspaceDir, stepIndex, stepId: invocation.stepId, branchId,
    toolCall: { ...toolCall }, lease, isWorkspaceLocal: params.isWorkspaceLocal !== false, signal,
  }, next);
}

export async function dispatchTools(ctx: StepContext, journal: ToolJournal, batch: ToolBatch) {
  const { params, runRecord: { id: runId }, branchId, stepIndex, getActiveStepId, taskState } = ctx;
  const { artifacts, invocations, mutatedPaths, expectedDigests, commandFailures, executedCommands } = journal;
  const { lease, selection, knowledge, response, turnId, completedTools } = batch;
  const { deferred, exposedTools, activate } = selection;
  const remaining = params.modelClient.config.contextWindow - response.usage.promptTokens - response.usage.completionTokens;
  // Physical tokenizer bound: BPE cannot pack arbitrarily many chars per token if a mock/proxy reports tiny promptTokens.
  const maxInlineChars = toolInlineChars(remaining, 3.8 / Math.max(0.75, batch.tokenRatio ?? 1), response.toolCalls.length);
  let stepSuccessCount = 0;
  let stepFailureCount = 0;
  const recordToolEvent = (inv: ToolInvocationRecord) => {
    params.kernel.events.append({
      taskId: params.sessionId,
      kind: inv.status === 'running' ? 'turn.tool.called' : 'turn.tool.result',
      payload: {
        runId, branchId, stepIndex, stepId: inv.stepId, invocationId: inv.id,
        toolCallId: inv.toolCallId, toolName: inv.toolName, status: inv.status,
        durationMs: inv.durationMs, failureClass: inv.failureClass,
      },
    });
  };
  const fingerprints = new Map<ToolCallRequest, string>();

  const executeSingleTool = async (tc: ToolCallRequest) => {
    // Exposure only controls the model schema. Direct calls still pass all normal gates.
    params.signal?.throwIfAborted();
    if (deferred && !exposedTools.some(tool => tool.name === tc.name)) activate([tc.name]);
    const startedMs = performance.now();
    const startedIso = new Date().toISOString();
    const toolStepId = getActiveStepId();
    const cap = lease.getCapability(tc.name)?.contract ?? params.extraTools?.find(tool => tool.name === tc.name);
    // An undeclared effect must never be treated as safe to repeat.
    const effectClass: EffectClass = cap?.effectClass ?? 'irreversible';

    const blocked = writeBlock(params, taskState, tc.name, effectClass);
    const gate = blocked
      ? { allowed: false as const, args: tc.arguments, failureClass: 'permission_denied' as const,
          summary: blocked.message, reason: blocked.message }
      : await evaluateApproval(ctx, tc, toolStepId);
    const effectiveArgs = gate.args;
    const intent = {
      id: newId('inv'), runId, sessionId: params.sessionId, turnId, stepId: toolStepId, branchId,
      toolCallId: tc.id, toolName: tc.name, argsDigest: computeDigest(effectiveArgs),
      argsJson: JSON.stringify(effectiveArgs), effectClass, startedAt: startedIso,
    };
    if (!gate.allowed) {
      const { failureClass, summary, reason } = gate;
      const invocation: ToolInvocationRecord = {
        ...intent, failureClass, summary, error: reason,
        status: failureClass === 'invalid_args' ? 'error' : 'denied',
        durationMs: Math.round(performance.now() - startedMs), finishedAt: new Date().toISOString(),
      };
      invocations.push(invocation);
      params.persistence?.saveToolInvocation(invocation);
      recordToolEvent(invocation);
      params.emit?.({ type: 'tool_result', invocation, output: blocked?.result() });
      stepFailureCount++;
      return {
        tc, stepId: toolStepId,
        content: JSON.stringify(blocked?.result() ?? {
          error: reason ?? 'Blocked by runtime hook', failureClass, guidance: getFailureGuidance(failureClass),
        }),
      };
    }
    params.signal?.throwIfAborted();

    // Persist intent before handing control to the tool.
    const invocation: ToolInvocationRecord = {
      ...intent,
      status: 'running',
      evidence: {
        epoch: lease.epoch, knowledge, outcome: 'unknown',
        modelTokensShare: Math.round((response.usage?.totalTokens ?? 0) / response.toolCalls.length),
        capability: cap && { id: cap.id, version: cap.version, digest: cap.digest },
      },
    };
    invocations.push(invocation);
    params.persistence?.saveToolInvocation(invocation);
    recordToolEvent(invocation);
    params.emit?.({ type: 'tool_start', invocation });

    const commandKey = JSON.stringify([tc.name, effectiveArgs.command ?? effectiveArgs.name, effectiveArgs.cwd]);
    let failedCommandOutput: string | undefined;
    let failedCommandResult: unknown;
    let commandFailure: RuntimeFailureClass | undefined;
    let dispatched = false;
    try {
      if (params.conversationScope) {
        await params.conversationScope.beforeTool(cap);
        params.signal?.throwIfAborted();
      }
      const execRes = await executeWithHooks(ctx, batch, invocation, { ...tc, arguments: effectiveArgs },
        cap, maxInlineChars, () => { dispatched = true; });

      if (tc.name === 'update_plan' || tc.name === 'session.update_plan') {
        recordPlan(taskState, effectiveArgs.steps, execRes.output);
      }
      if (deferred && tc.name === 'tool_search') {
        const names = (execRes.output as { activated?: unknown } | null)?.activated;
        if (Array.isArray(names)) activate(names);
      }
      const rawForModel = JSON.stringify(
        execRes.llmOverrideOutput !== undefined ? execRes.llmOverrideOutput : execRes.output,
      );
      const spilled = await spillToolOutputIfNeeded({
        rawOutput: rawForModel,
        artifactOutput: execRes.artifactOutput,
        // Actual text density matters for CJK and mixed-language output.
        maxInlineChars: rawForModel ? toolInlineChars(remaining,
          rawForModel.length / estimateTextTokens(rawForModel) / Math.max(0.75, batch.tokenRatio ?? 1), response.toolCalls.length)
          : maxInlineChars,
        runId,
        sessionId: params.sessionId,
        toolCallId: tc.id,
        toolName: tc.name,
        workspaceDir: params.isWorkspaceLocal !== false ? params.workspaceDir : undefined,
      });

      if (spilled.artifact) {
        artifacts.push(spilled.artifact);
        params.persistence?.saveArtifact(spilled.artifact);
        params.emit?.({ type: 'artifact_created', artifact: spilled.artifact });
        invocation.resultArtifactPath = spilled.artifact.relPath;
        invocation.evidence!.producedArtifactId = spilled.artifact.id;
      }

      if (tc.name === 'run_command' && execRes.artifactOutput) {
        const output = execRes.output as { stdout?: string; stderr?: string; captureError?: string };
        const finalize = (s: string) => formatCommandLogStatus(s, !!spilled.artifact, !!output.captureError);
        spilled.inlineContent = finalize(spilled.inlineContent);
        if (typeof output.stdout === 'string' && typeof output.stderr === 'string') {
          execRes.output = { ...output, stdout: finalize(output.stdout), stderr: finalize(output.stderr) };
        }
      }
      let acceptedInBackground = false;
      if (COMMAND_TOOLS.has(tc.name)) {
        const result = execRes.output as { exitCode?: number; backgrounded?: boolean; status?: string; timedOut?: boolean;
          taskId?: string; processId?: string; stderr?: string; stdout?: string; output?: string; captureError?: string } | null;
        acceptedInBackground = result?.backgrounded === true &&
          Boolean(result.taskId || result.processId) && result.status !== 'failed';
        if (!acceptedInBackground && (result?.timedOut || result?.exitCode !== 0 || result?.status === 'failed')) {
          if (typeof result?.exitCode === 'number') invocation.evidence!.outcome = 'confirmed_failure';
          failedCommandOutput = spilled.inlineContent;
          failedCommandResult = execRes.output;
          // Artifact names vary per attempt. Compare captured output, including hidden middle sections.
          fingerprints.set(tc, computeDigest([tc.name, effectiveArgs, 'error', execRes.artifactOutput ?? rawForModel]));
          const detail = [result?.stdout, result?.output, result?.stderr, result?.captureError].filter(Boolean).join('\n');
          commandFailure = result?.timedOut ? 'timeout' : 'execution_error';
          if (result?.timedOut) throw new Error(execRes.summary ?? 'Command timed out');
          throw new Error(`Command failed (exitCode=${result?.exitCode ?? 'unknown'}): ${detail}`);
        }
        if (!acceptedInBackground) {
          commandFailures.clear();
          // Shell commands (formatters, linters, builds) can legitimately rewrite previously edited files.
          expectedDigests.clear();
        }
      }
      if (tc.name === 'read_file' && typeof effectiveArgs.path === 'string') {
        const digest = (execRes.output as { digest?: string } | null)?.digest;
        const rel = effectiveArgs.path.replaceAll('\\', '/').replace(/^\.\//, '');
        if (digest && rel.startsWith('.o-artifacts/')) {
          invocation.evidence!.consumedArtifactId = artifacts.find(a => a.relPath === rel && a.digest === digest)?.id
            ?? params.persistence?.findArtifactId?.(params.sessionId, rel, digest);
        }
      }
      const mutatedPath = execRes.mutatedPath ?? inferMutatedPath(tc.name, effectiveArgs);
      const files = tc.name === 'apply_patch' ? (execRes.output as { files?: unknown } | null)?.files : undefined;
      const paths = new Map<string, boolean>();
      if (mutatedPath) paths.set(mutatedPath, tc.name === 'delete_file');
      if (Array.isArray(files)) {
        for (const file of files) if (typeof file?.relPath === 'string') paths.set(file.relPath, file.status === 'deleted');
      }
      for (const [mutatedPath, deleted] of paths) {
        const removed = taskState.deletedFiles ??= [];
        const index = removed.indexOf(mutatedPath);
        if (deleted && index < 0) removed.push(mutatedPath);
        if (!deleted && index >= 0) removed.splice(index, 1);
        // Pre-edit diagnostics describe an older workspace revision.
        commandFailures.clear();
        journal.hasMutations = true;
        const digest = (execRes.output as { digest?: unknown } | null)?.digest;
        if (typeof digest === 'string') expectedDigests.set(mutatedPath, digest);
        else expectedDigests.delete(mutatedPath);
        if (!mutatedPaths.includes(mutatedPath)) mutatedPaths.push(mutatedPath);
        if (taskState.verifiedModifiedFiles)
          taskState.verifiedModifiedFiles = taskState.verifiedModifiedFiles.filter(path => path !== mutatedPath);
        const unverified = taskState.unverifiedModifiedFiles ??= [];
        if (!unverified.includes(mutatedPath)) unverified.push(mutatedPath);
        if (!taskState.artifacts.includes(mutatedPath)) taskState.artifacts.push(mutatedPath);
      }
      if (MUTATING_TOOL_NAMES.has(tc.name) || effectClass !== 'read_only') {
        journal.hasMutations = true;
      }
      const background = execRes.output as { taskId?: string; processId?: string; status?: string } | null;
      for (const id of [background?.taskId, background?.processId]) {
        if (typeof id !== 'string' || !id) continue;
        if (background?.status && ['completed', 'failed', 'killed', 'cancelled'].includes(background.status)) {
          taskState.activeAsyncTaskIds = taskState.activeAsyncTaskIds?.filter(active => active !== id);
        } else if (acceptedInBackground || background?.status === 'running' || background?.status === 'queued') {
          const active = taskState.activeAsyncTaskIds ??= [];
          if (!active.includes(id)) active.push(id);
        }
      }
      if (tc.name === 'run_command' && typeof effectiveArgs.command === 'string') {
        executedCommands.push(effectiveArgs.command);
      }

      if (cap?.tier === 'L2_CAPSULE') invocation.evidence!.outputDigest = computeDigest(execRes.output);
      invocation.evidence!.outcome = acceptedInBackground ? 'accepted' : 'confirmed_success';
      invocation.status = 'done';
      invocation.summary = execRes.summary ?? `完成 ${tc.name}`;
      invocation.durationMs = Math.round(performance.now() - startedMs);
      invocation.finishedAt = new Date().toISOString();
      params.persistence?.saveToolInvocation(invocation);
      stepSuccessCount++;
      recordToolEvent(invocation);
      params.emit?.({ type: 'tool_result', invocation, output: execRes.output });

      fingerprints.set(tc, computeDigest([tc.name, effectiveArgs, 'done', execRes.artifactOutput ?? execRes.output]));

      await params.hooks?.emit('afterToolCall', {
        runId,
        sessionId: params.sessionId,
        workspaceDir: params.workspaceDir,
        stepIndex, stepId: toolStepId, branchId,
        toolCall: { ...tc, arguments: effectiveArgs },
        ok: true,
        output: execRes.output,
        durationMs: invocation.durationMs,
      });

      completedTools.add(tc.name);
      return { tc, stepId: toolStepId, content: spilled.inlineContent };
    } catch (err) {
      // Post-execution observer failures must not reclassify an already committed side effect.
      if (invocation.status === 'done') throw err;
      if (err instanceof WriteForbidden) {
        invocation.evidence!.outcome = 'not_started';
        invocation.status = 'denied';
        invocation.failureClass = 'permission_denied';
        invocation.summary = invocation.error = err.message;
        invocation.finishedAt = new Date().toISOString();
        invocation.durationMs = Math.round(performance.now() - startedMs);
        params.persistence?.saveToolInvocation(invocation);
        recordToolEvent(invocation);
        params.emit?.({ type: 'tool_result', invocation, output: err.result() });
        stepFailureCount++;
        return { tc, stepId: toolStepId, content: JSON.stringify(err.result()) };
      }
      const errMsg = err instanceof Error ? err.message : String(err);
      const noMatches = (failedCommandResult as { exitCode?: number })?.exitCode === 1 &&
        /^\s*(?:(?:git\s+)?grep|rg|findstr)(?:\s|$)/i.test(String(effectiveArgs.command));
      // Optional directory discovery is not an acceptance check. Do not relax
      // verification for compound commands, writes or test/build invocations.
      const discovery = tc.name === 'run_command' && effectiveArgs.purpose === 'explore' &&
        /^\s*(?:ls|dir|pwd|Get-ChildItem|Get-Location)(?:\s+[-\w./\\: *?]+)?\s*$/i.test(String(effectiveArgs.command));
      if (COMMAND_TOOLS.has(tc.name) && !noMatches && !discovery) commandFailures.set(commandKey,
        invocation.resultArtifactPath ? '验证命令失败，日志：' + invocation.resultArtifactPath : errMsg);
      // Cancellation belongs to the run status. It must not be reported as a command timeout.
      const failureClass = params.signal?.aborted ? 'execution_error'
        : commandFailure ?? classifyToolFailure(errMsg, tc.name);
      if (!fingerprints.has(tc)) fingerprints.set(tc, computeDigest([tc.name, effectiveArgs, 'error', errMsg]));

      if (!dispatched) invocation.evidence!.outcome = 'not_started';
      if ((params.interactive || LOCAL_RECOVERABLE_TOOLS.has(tc.name)) && invocation.evidence!.outcome === 'unknown') {
        invocation.evidence!.outcome = 'confirmed_failure';
      }
      invocation.status = 'error';
      invocation.failureClass = failureClass;
      invocation.error = errMsg;
      invocation.summary = '失败 [' + failureClass + ']：' + (invocation.resultArtifactPath ?? errMsg);
      invocation.durationMs = Math.round(performance.now() - startedMs);
      invocation.finishedAt = new Date().toISOString();
      params.persistence?.saveToolInvocation(invocation);
      recordToolEvent(invocation);
      params.emit?.({ type: 'tool_result', invocation, output: failedCommandResult });

      if (effectClass === 'irreversible' && invocation.evidence!.outcome === 'unknown') {
        throw new ReconciliationRequired('工具 ' + tc.name + ' 的外部操作结果未知，请核实后再继续。');
      }
      if (err instanceof HookTimeoutError) throw err;

      stepFailureCount++;

      await params.hooks?.emit('afterToolCall', {
        runId,
        sessionId: params.sessionId,
        workspaceDir: params.workspaceDir,
        stepIndex, stepId: toolStepId, branchId,
        toolCall: { ...tc, arguments: effectiveArgs },
        ok: false,
        error: errMsg,
        failureClass,
        durationMs: invocation.durationMs,
      });

      const content = failedCommandOutput
        ? JSON.stringify({ error: errMsg.split(': ', 1)[0], failureClass, guidance: getFailureGuidance(failureClass) })
          + '\n' + failedCommandOutput
        : JSON.stringify({ error: errMsg, failureClass, guidance: getFailureGuidance(failureClass) });
      const evidence = tc.name + '(' + failureClass + '): ' + (invocation.resultArtifactPath ?? failureClass);
      if (!taskState.failedApproaches.includes(evidence)) taskState.failedApproaches.push(evidence);
      return { tc, stepId: toolStepId, content };
    }
  };

  const canParallel =
    response.toolCalls.length > 1 &&
    params.parallelReadOnlyTools &&
    response.toolCalls.every(
      (tc) =>
        tc.name !== 'tool_search' && tc.name !== 'ask_user' && params.parallelReadOnlyTools!.has(tc.name) &&
        (lease.getCapability(tc.name)?.contract ?? params.extraTools?.find(t => t.name === tc.name))?.effectClass === 'read_only' &&
        (params.canRunToolWithoutApproval ? params.canRunToolWithoutApproval(tc) : true),
    );

  const toolResults: Awaited<ReturnType<typeof executeSingleTool>>[] = [];
  if (canParallel) {
    // Settle every reader before releasing the lease, and publish in model call order.
    const results = await Promise.allSettled(response.toolCalls.map(executeSingleTool));
    for (const result of results) {
      if (result.status === 'rejected') throw result.reason;
      toolResults.push(result.value);
    }
  } else {
    for (const tc of response.toolCalls) toolResults.push(await executeSingleTool(tc));
  }

  return {
    toolResults, maxInlineChars, fingerprints, canParallel: Boolean(canParallel),
    allToolsFailed: stepFailureCount > 0 && stepSuccessCount === 0,
  };
}
